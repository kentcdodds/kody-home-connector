import type { resultStore } from './results.ts'
import { createHash, createHmac } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
	maxBytes,
	maxPixels,
	region,
	type Crop,
	type Format,
	type Decoder,
} from './crop.ts'
import { clean } from './jpeg.ts'
import { captionPlace } from './caption-place.ts'
import { everyAlbum, dsmCode, isStill } from './album-api.ts'
import type { Geography } from './place.ts'
import type { Movie } from './gateway.ts'

// The connector runs in the NAS host network. Never follow DSM redirects or
// accept a destination from a client. Keep credentials on loopback.
const endpoint = 'http://127.0.0.1:5000/webapi/entry.cgi'
export class MissingShare extends Error {}
// The pairing itself is gone, so no album on this listener may be served.
export class MissingPairing extends MissingShare {}
// The share still exists, but became shorter than the position in a lease.
export class PastEnd extends Error {}
export type Binding = { sid: string; album: number; share: string }
type Share = {
	owner_user_id?: number
	shared?: boolean
	type?: string
	additional?: {
		sharing_info?: {
			privacy_type: string
			permission?: { type: string; db_id: number }[]
		}
	}
	id: number
	name: string
	item_count: number
	passphrase: string
}
type Item = {
	filename?: string
	filesize?: number
	indexed_time?: number
	time?: number
	type: string
	id: number
	additional?: Geography & {
		resolution?: { width: number; height: number }
		thumbnail?: {
			unit_id: number
			cache_key: string
			m: string
			sm: string
			xl?: string
		}
		video_convert?: { quality: string }[]
	}
}
export function opaque(domain: string, id: number, value: string) {
	return createHash('sha256')
		.update(JSON.stringify([domain, id, value]))
		.digest('hex')
}
export function library(
	binding: Binding,
	transport = fetch,
	now = Date.now,
	signal?: AbortSignal,
	snapshot?: ReturnType<typeof resultStore>['get'],
	decoder: Decoder = {
		ffmpeg: 'ffmpeg',
		formats: new Set(['jpeg_pipe', 'png_pipe']),
	},
) {
	const { resolve, probe, photo, thumbnails } = reader(
		binding,
		transport,
		now,
		signal,
		snapshot,
		decoder,
	)
	async function crop(album: string, offset: number, request: Crop) {
		const stop = signal
			? AbortSignal.any([signal, request.signal])
			: request.signal
		return reader(binding, transport, now, stop, snapshot, decoder).readRegion(
			album,
			offset,
			{ ...request, signal: stop },
		)
	}
	return { resolve, probe, photo, thumbnails, crop }
}
function reader(
	binding: Binding,
	transport: typeof fetch,
	now: typeof Date.now,
	signal: AbortSignal | undefined,
	snapshot: ReturnType<typeof resultStore>['get'] | undefined,
	decoder: Decoder,
) {
	const Cookie = 'id=' + binding.sid
	async function query(
		api: string,
		version: string,
		method: string,
		fields: Record<string, string>,
	): Promise<Record<string, unknown>> {
		const r = await transport(endpoint, {
			method: 'POST',
			redirect: 'error',
			signal: signal
				? AbortSignal.any([signal, AbortSignal.timeout(4500)])
				: AbortSignal.timeout(4500),
			headers: { Cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				api,
				version,
				method,
				...fields,
			}).toString(),
		})
		if (r.status !== 200 || !r.body || r.redirected) throw Error()
		const chunks: Buffer[] = []
		let length = 0
		for await (const chunk of chunksOf(r.body)) {
			length += chunk.length
			if (length > 2000000) throw Error()
			chunks.push(Buffer.from(chunk))
		}
		const data = JSON.parse(Buffer.concat(chunks).toString())
		if (data.success !== true || !data.data) throw Error()
		return data.data
	}
	async function list<T>(
		api: string,
		version: string,
		fields: Record<string, string>,
	) {
		const { list: rows } = await query(api, version, 'list', fields)
		if (!Array.isArray(rows) || rows.length > Number(fields.limit))
			throw Error()
		return rows as T[]
	}
	let account: Promise<number> | undefined
	function me() {
		account ??= query('SYNO.Foto.UserInfo', '1', 'me', {})
			.then(({ id }) => {
				if (!Number.isSafeInteger(id) || Number(id) < 1) throw Error()
				return Number(id)
			})
			.catch((error) => {
				account = undefined
				throw error
			})
		return account
	}
	const teamAlbum = opaque('home.team.v1', binding.album, binding.share)
	async function select(album: string, offset: number) {
		const shares = await everyAlbum((at) =>
			list<Share>('SYNO.Foto.Browse.Album', '4', {
				offset: String(at),
				limit: '1000',
				category: '"normal_share_with_me"',
			}),
		)
		const team = album === teamAlbum
		// DSM also lists albums we share out as incoming. They are read as owned.
		const mine = team ? undefined : await me()
		const valid = shares.filter(
			(s) =>
				s &&
				(team || s.owner_user_id !== mine) &&
				Number.isSafeInteger(s.id) &&
				s.id > 0 &&
				typeof s.passphrase === 'string' &&
				s.passphrase.length > 0 &&
				s.passphrase.length <= 512 &&
				typeof s.name === 'string' &&
				s.name.trim() &&
				s.name.length <= 120 &&
				!/[\p{C}<>]/u.test(s.name) &&
				Number.isSafeInteger(s.item_count) &&
				s.item_count >= 0 &&
				s.item_count <= 1000000,
		)
		const eligible = valid.filter(
			(s) =>
				!valid.some(
					(other) =>
						s !== other &&
						(s.id === other.id || s.passphrase === other.passphrase),
				),
		)
		if (
			!eligible.some(
				(s) => s.id === binding.album && s.passphrase === binding.share,
			)
		)
			throw new MissingPairing()
		const own = new Map<Share, number>()
		const recipient = eligible.find(
			(a) => a.id === binding.album,
		)?.owner_user_id
		if (
			!team &&
			recipient &&
			!eligible.some(
				(a) => opaque('home.album.v1', a.id, a.passphrase) === album,
			)
		) {
			const rows = await everyAlbum((at) =>
				list<Share>('SYNO.Foto.Browse.Album', '4', {
					offset: String(at),
					limit: '1000',
					category: '"normal"',
					additional: '["sharing_info"]',
				}),
			)
			for (const row of rows) {
				const info = row.additional?.sharing_info
				if (
					row.type === 'normal' &&
					row.shared &&
					row.passphrase &&
					info?.privacy_type === 'private' &&
					info.permission?.some(
						(p) => p.type === 'user' && p.db_id === recipient,
					)
				)
					own.set(row, row.id)
			}
		}
		const share = [...eligible, ...own.keys()].find(
			(s) => opaque('home.album.v1', s.id, s.passphrase) === album,
		)
		if (!team && !share) throw new MissingShare()
		if (share && offset >= share.item_count) throw new PastEnd()
		return {
			team,
			passphrase: share?.passphrase ?? '',
			count: share?.item_count,
			own: share && own.get(share),
		}
	}
	type Selections = Map<string, ReturnType<typeof select>>
	async function items(
		album: string,
		offset: number,
		limit: number,
		still: boolean,
		selections?: Selections,
	) {
		const found =
			snapshot && album.startsWith('f1ad0001')
				? await snapshot(album)
				: undefined
		const selected = found?.rows[offset]
		if (found && !selected) throw new PastEnd()
		if (selected) {
			offset = selected[0]
			limit = 1
		}
		const source = found?.album ?? album
		const permission =
			selections?.get(source) ?? select(source, selections ? 0 : offset)
		selections?.set(source, permission)
		const { team, passphrase, own, count: length } = await permission
		if (length !== undefined && offset >= length) throw new PastEnd()
		if (found && team) {
			const { count } = await query(
				'SYNO.FotoTeam.Browse.Item',
				'1',
				'count',
				{},
			)
			if (!Number.isSafeInteger(count)) throw Error()
			offset += Number(count) - found.count
			if (offset < 0) throw new PastEnd()
		}
		const items = await list<Item>(
			team ? 'SYNO.FotoTeam.Browse.Item' : 'SYNO.Foto.Browse.Item',
			team || own ? '1' : '7',
			{
				limit: String(limit),
				offset: String(offset),
				additional: selections
					? '["thumbnail"]'
					: still
						? team
							? '["thumbnail","resolution"]'
							: '["thumbnail","resolution","address","gps"]'
						: '["thumbnail","video_meta","video_convert"]',
				...(team
					? { sort_by: '"takentime"', sort_direction: '"desc"' }
					: own
						? { album_id: String(own) }
						: { passphrase: JSON.stringify(passphrase) }),
			},
		)
		if (selected && items[0]?.id !== selected[1]) throw new PastEnd()
		return { items, team, passphrase, own }
	}
	type Scope = { space: string; scope: Record<string, string> }
	// An owned album can hold photos from either space, and DSM doesn't say which.
	function scopes(from: {
		team: boolean
		passphrase: string
		own?: number
	}): [Scope, Scope?] {
		const shared = { space: 'SYNO.FotoTeam', scope: {} }
		if (from.team) return [shared]
		if (from.own)
			return [
				{ space: 'SYNO.Foto', scope: { album_id: String(from.own) } },
				shared,
			]
		return [{ space: 'SYNO.Foto', scope: { passphrase: from.passphrase } }]
	}
	function original(album: string, item: Item, space: string) {
		const thumb = item.additional?.thumbnail
		const dimensions = item.additional?.resolution
		const ext =
			typeof item.filename === 'string'
				? /\.([a-z]+)$/i.exec(item.filename)?.[1].toLowerCase()
				: undefined
		const format: Format | undefined =
			ext === 'jpg' || ext === 'jpeg'
				? 'jpeg_pipe'
				: ext === 'png'
					? 'png_pipe'
					: ext === 'heic' || ext === 'heif'
						? 'mov'
						: undefined
		if (
			!format ||
			!decoder.formats.has(format) ||
			!isStill(item.type) ||
			!Number.isSafeInteger(item.id) ||
			item.id < 1 ||
			!thumb ||
			!Number.isSafeInteger(thumb.unit_id) ||
			thumb.unit_id < 1 ||
			typeof thumb.cache_key !== 'string' ||
			!thumb.cache_key ||
			thumb.cache_key.length > 512 ||
			(item.filesize !== undefined &&
				(!Number.isSafeInteger(item.filesize) ||
					item.filesize < 1 ||
					item.filesize > maxBytes)) ||
			(dimensions &&
				!(
					dimensions.width > 0 &&
					dimensions.height > 0 &&
					dimensions.width * dimensions.height <= maxPixels
				))
		)
			return
		// Bind the space that actually served the preview. Owned albums mix
		// two namespaces, so a client must not be able to select the other.
		const source = createHmac('sha256', binding.sid)
			.update(
				JSON.stringify([
					'home.photo.v1',
					album,
					item.id,
					space,
					thumb.unit_id,
					thumb.cache_key,
					item.indexed_time,
					item.filesize,
					format,
					dimensions?.width,
					dimensions?.height,
				]),
			)
			.digest('hex')
		return { format, source }
	}
	async function readRegion(album: string, offset: number, request: Crop) {
		async function lookup() {
			const found = await items(album, offset, 1, true)
			const item = found.items[0]
			if (item)
				for (const scope of scopes(found)) {
					if (!scope) continue
					const info = original(album, item, scope.space)
					if (info?.source === request.source)
						return { ...scope, ...info, item }
				}
		}
		const match = await lookup()
		if (!match) return null
		const { space, scope, item, format } = match
		const response = await transport(endpoint, {
			method: 'POST',
			redirect: 'error',
			signal,
			headers: {
				Cookie,
				'Content-Type': 'application/x-www-form-urlencoded',
				'Accept-Encoding': 'identity',
			},
			body: new URLSearchParams({
				api: space + '.Download',
				method: 'download',
				version: '2',
				item_id: JSON.stringify([item.id]),
				download_type: 'source',
				force_download: 'true',
				...scope,
				...(scope.passphrase && { _sharing_id: scope.passphrase }),
			}).toString(),
		})
		const length = Number(response.headers.get('content-length'))
		if (
			response.status !== 200 ||
			!response.body ||
			response.redirected ||
			length > maxBytes ||
			!/^(image\/(jpeg|png|heic|heif)|application\/octet-stream)(;|$)/i.test(
				response.headers.get('content-type') ?? '',
			)
		) {
			await response.body?.cancel()
			throw Error()
		}
		const bytes = await region(response.body, format, request, decoder.ffmpeg)
		// A replacement or removal during the download must never be labelled
		// with the revision advertised before it.
		return (await lookup()) ? bytes : null
	}
	async function render(
		album: string,
		offset: number,
		videoStill = false,
		selections?: Selections,
	) {
		const found = await items(album, offset, 1, true, selections).catch(
			(error) => {
				if (error instanceof PastEnd) return null
				throw error
			},
		)
		const item = found?.items[0]
		if (!found || !item) return null
		const { team } = found
		const thumb = item.additional?.thumbnail
		if (
			!(
				isStill(item.type) ||
				(videoStill &&
					item.type === 'video' &&
					(selections || thumb?.xl === 'ready'))
			) ||
			!thumb ||
			!Number.isSafeInteger(thumb.unit_id) ||
			thumb.unit_id < 1 ||
			typeof thumb.cache_key !== 'string' ||
			!thumb.cache_key ||
			thumb.cache_key.length > 512 ||
			((selections ? thumb.sm : thumb.xl) !== 'ready' && thumb.m !== 'ready')
		)
			return null
		async function picture({ space, scope }: Scope) {
			const response = await transport(endpoint, {
				method: 'POST',
				redirect: 'error',
				signal: AbortSignal.timeout(4500),
				headers: {
					Cookie,
					'Content-Type': 'application/x-www-form-urlencoded',
				},
				body: new URLSearchParams({
					api: space + '.Thumbnail',
					method: 'get',
					version: '2',
					id: String(thumb!.unit_id),
					type: 'unit',
					size: selections
						? thumb!.sm === 'ready'
							? 'sm'
							: 'm'
						: thumb!.xl === 'ready'
							? 'xl'
							: 'm',
					cache_key: thumb!.cache_key,
					...scope,
				}).toString(),
			})
			if (
				response.status !== 200 ||
				response.redirected ||
				!response.body ||
				!/^image\/jpeg(;|$)/i.test(response.headers.get('content-type') ?? '')
			) {
				// DSM answers 200 with a short JSON error. Keep only its number.
				const short = Number(response.headers.get('content-length')) || Infinity
				const dsm =
					short < 1000 &&
					/json/i.test(response.headers.get('content-type') ?? '')
						? await response.json().then(dsmCode, () => undefined)
						: void (await response.body?.cancel())
				throw Object.assign(Error(), { dsm })
			}
			return response.body
		}
		const [first, second] = scopes(found)
		let selected = first
		const body = await picture(first).catch((error) => {
			if (!second) throw error
			selected = second
			return picture(second)
		})
		const chunks: Buffer[] = []
		let length = 0
		for await (const chunk of chunksOf(body)) {
			length += chunk.length
			if (length > (selections ? 262144 : 6000000)) throw Error()
			chunks.push(Buffer.from(chunk))
		}
		const bytes = clean(Buffer.concat(chunks), selections ? 640 : 2560)
		if (selections)
			return {
				bytes,
				key: opaque('thumbnail.v1', thumb.unit_id, thumb.cache_key),
			}
		const time = typeof item.time === 'number' ? item.time * 1000 : NaN
		const date =
			time > -2208988800000 && time <= now() + 86400000 && time !== 0
				? new Date(time).toISOString()
				: null
		const source = original(album, item, selected.space)?.source
		const place = team ? null : captionPlace(item.additional)
		return {
			bytes,
			headers: {
				...(source && { 'X-Photo-Source': source }),
				...(date && {
					'X-Photo-Day': date.slice(0, 10),
					'X-Photo-Time': date.slice(11, 16),
				}),
				...(place &&
					place.length <= 120 &&
					!/[\p{C}<>]/u.test(place) && {
						'X-Photo-Place': encodeURIComponent(place),
					}),
			},
		}
	}
	async function browse(album: string, offset: number, limit: number) {
		const {
			items: rows,
			team,
			passphrase,
			own,
		} = await items(album, offset, limit, false)
		return rows.map((item) => {
			const thumb = item?.additional?.thumbnail
			if (
				item?.type !== 'video' ||
				!Number.isSafeInteger(item.id) ||
				item.id < 1 ||
				!thumb ||
				!Number.isSafeInteger(thumb.unit_id) ||
				thumb.unit_id < 1 ||
				typeof thumb.cache_key !== 'string' ||
				!thumb.cache_key ||
				thumb.cache_key.length > 512 ||
				!(thumb.m === 'ready' || thumb.sm === 'ready')
			)
				return null
			return {
				unit: item.id,
				cache: thumb.cache_key,
				team,
				passphrase,
				own,
				fingerprint: opaque('home.video.v1.' + album, item.id, thumb.cache_key),
				qualities: item.additional?.video_convert?.map((c) => c.quality) ?? [],
			}
		})
	}
	async function resolve(
		album: string,
		offset: number,
		fingerprint: string,
		count = 1000000,
	): Promise<Movie> {
		if (offset >= count) throw new PastEnd()
		let position = offset
		async function find(start: number, limit: number) {
			// An earlier deletion can leave the old last position past the end.
			const rows = await browse(album, start, limit).catch((error) => {
				if (error instanceof PastEnd) return []
				throw error
			})
			const index = rows.findIndex((row) => row?.fingerprint === fingerprint)
			if (index < 0) return
			position = start + index
			return rows[index]!
		}
		async function lookup() {
			const item = await find(position, 1)
			if (item) return item
			const start = Math.max(0, position - 50)
			const nearby = await find(start, 100)
			if (nearby) return nearby
			// Later edits can also move it back toward the ticket's position.
			const original = Math.max(0, offset - 50)
			if (original !== start) {
				const returned = await find(original, 100)
				if (returned) return returned
			}
			// A bulk import or deletion before the film can move it by
			// more than a page. Check the same distance from the new end
			// without scanning an entire library for an unknown fingerprint.
			if (count !== 1000000 && !album.startsWith('f1ad0001')) {
				const length =
					album === teamAlbum
						? (await query('SYNO.FotoTeam.Browse.Item', '1', 'count', {})).count
						: (await select(album, 0)).count
				if (
					typeof length === 'number' &&
					Number.isSafeInteger(length) &&
					length > 0
				) {
					const shifted = Math.max(0, offset + length - count - 50)
					if (shifted !== start && shifted !== original) {
						const moved = await find(shifted, 100)
						if (moved) return moved
					}
				}
			}
		}
		const found = await lookup()
		if (!found) throw Error()
		const unit = found
		let verified = now()
		let missed = 0
		const quality =
			['high', 'medium', 'low', 'orig_h264'].find((q) =>
				unit.qualities.includes(q),
			) ?? 'original'
		let size = 0
		let [from, other] = scopes(unit)
		let checking: Promise<void> | undefined
		// Overlapping ranges share one check, so a single miss counts once.
		async function recheck() {
			// The search is bounded and a thumbnail can be rebuilding, so one
			// miss proves nothing. Five in a row, at least 15 seconds apart,
			// mean it was removed. A pause does not count toward that.
			// A lost share or a failed request still throws its own error.
			if (await lookup()) missed = 0
			else if (++missed >= 5) throw new PastEnd()
			verified = now()
		}
		async function read(start: number, end: number) {
			if (now() - verified >= 15000) {
				await (checking ??= recheck().finally(() => (checking = undefined)))
			}
			const target = new URL(endpoint)
			target.search = new URLSearchParams({
				api: from.space + '.Streaming',
				version: '2',
				method: 'streaming',
				id: String(unit.unit),
				quality,
				cache_key: unit.cache,
				...from.scope,
				...(from.scope.passphrase && { _sharing_id: from.scope.passphrase }),
			}).toString()
			const r = await transport(target, {
				method: 'GET',
				redirect: 'error',
				signal: signal
					? AbortSignal.any([signal, AbortSignal.timeout(4500)])
					: AbortSignal.timeout(4500),
				headers: {
					Cookie: 'id=' + binding.sid,
					Range: 'bytes=' + start + '-' + end,
					'Accept-Encoding': 'identity',
				},
			})
			const match = /^bytes (\d+)-(\d+)\/(\d{1,15})$/.exec(
				r.headers.get('content-range') ?? '',
			)
			if (
				!r.body ||
				r.status !== 206 ||
				r.redirected ||
				!match ||
				+match[1] !== start ||
				+match[2] !== end ||
				+match[3] <= end ||
				(size && +match[3] !== size) ||
				!/^video\/(mp4|quicktime)(;|$)/i.test(
					r.headers.get('content-type') ?? '',
				) ||
				Number(r.headers.get('content-length')) !== end - start + 1
			) {
				await r.body?.cancel()
				throw Error('Invalid stream')
			}
			size = +match[3]
			const data = new Uint8Array(end - start + 1)
			let pos = 0
			for await (const chunk of chunksOf(r.body)) {
				if (pos + chunk.length > data.length) throw Error('Invalid range')
				data.set(chunk, pos)
				pos += chunk.length
			}
			if (pos !== data.length) throw Error('Short read')
			return data
		}
		await read(0, 0).catch(async (error) => {
			if (!other) throw error
			from = other
			await read(0, 0)
		})
		return { size, read }
	}
	// Bounded, read-only preflight. Decode both streams of a Shared Space clip
	// locally, without returning names, selectors or bytes. A silent or
	// unsupported clip proves nothing, so try a few before giving up.
	async function check(offset: number, fingerprint: string) {
		const file = await resolve(teamAlbum, offset, fingerprint)
		const chunks = []
		for (let start = 0; start < Math.min(file.size, 4194304); start += 262144)
			chunks.push(
				await file.read(start, Math.min(file.size - 1, start + 262143)),
			)
		await decode(Buffer.concat(chunks), signal)
	}
	async function probe() {
		let tries = 0
		for (let offset = 0; offset < 500; offset += 100) {
			const page = await browse(teamAlbum, offset, 100)
			for (const [index, clip] of page.entries()) {
				if (!clip) continue
				try {
					await check(offset + index, clip.fingerprint)
					return { status: 206, exactRange: true, audio: true, video: true }
				} catch (error) {
					signal?.throwIfAborted()
					if (++tries >= 8) throw error
				}
			}
			if (page.length < 100) break
		}
		throw Error()
	}
	async function photo(album: string, offset: number, videoStill = false) {
		const result = await render(album, offset, videoStill)
		return result && result.headers
			? { bytes: result.bytes, headers: result.headers }
			: null
	}
	function thumbnails() {
		const selections: Selections = new Map()
		return async (album: string, offset: number) => {
			const result = await render(album, offset, true, selections)
			return result && result.key
				? { bytes: result.bytes, key: result.key }
				: null
		}
	}
	return { resolve, probe, photo, thumbnails, readRegion }
}
export async function decode(bytes: Buffer, signal?: AbortSignal) {
	signal?.throwIfAborted()
	const child = spawn(
		'ffmpeg',
		[
			'-nostdin',
			'-loglevel',
			'error',
			'-protocol_whitelist',
			'pipe',
			'-i',
			'pipe:0',
			'-map',
			'0:v:0',
			'-map',
			'0:a:0',
			'-threads',
			'1',
			'-t',
			'0.5',
			'-f',
			'framecrc',
			'pipe:1',
		],
		{
			stdio: ['pipe', 'pipe', 'ignore'],
			signal,
			timeout: 10000,
			killSignal: 'SIGKILL',
		},
	)
	child.stdin.on('error', () => {})
	child.stdin.end(bytes)
	let result = ''
	child.stdout.on('data', (chunk) => {
		if (result.length < 65536) result += String(chunk)
	})
	const code = await new Promise((resolve, reject) => {
		child.once('error', reject)
		child.once('close', resolve)
	})
	if (code !== 0 || !/^0,/m.test(result) || !/^1,/m.test(result)) throw Error()
}

async function* chunksOf(body: ReadableStream<Uint8Array>) {
	const reader = body.getReader()
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) return
			yield value
		}
	} finally {
		await reader.cancel().catch(() => {})
	}
}
