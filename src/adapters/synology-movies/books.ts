import { createHash, randomBytes } from 'node:crypto'
import { constants, renameSync, watch, type FSWatcher } from 'node:fs'
import { open, readdir, readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import { join, parse } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { encryptSecret, decryptSecret } from '../../storage/encrypted-secret.ts'

type Entry = {
	file: string
	stamp: string
	id: string
	title: string
	author: string
	narrator: string
	series: string
	duration: number
	size: number
	cover: boolean
	chapters: { title: string; start: number }[]
}
type Feed = {
	revision: number
	ids: string[]
	catalog?: string[]
	unsupported?: string[]
}
type Access = { key?: string; enrolled?: boolean }
type SavedAccess = { household?: Feed; devices: Record<string, Access> }
type LegacyAccess = Record<string, { key?: string; feed?: Feed }>
type Position = { at: number; updated: number }
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const run = promisify(execFile)
const text = (s: unknown) =>
	typeof s === 'string' ? s.trim().slice(0, 400) : ''
const headers = {
	'Cache-Control': 'private, no-store',
	'X-Content-Type-Options': 'nosniff',
}
const empty = (status: number) => new Response(null, { status, headers })
const json = (data: unknown) => Response.json(data, { headers })
const valid = /^[0-9a-f]{64}$/

// Metadata and covers are rebuildable. Bookmarks and device grants are independent
// of index generations, so a rescan can never move a listener's place.
export function bookshelf(
	root: string,
	dir: string,
	sharedSecret: string,
	ffmpeg = 'ffmpeg',
) {
	let entries = new Map<string, Entry>(),
		places: Record<string, Position> = {},
		devices: Record<string, Access> = {},
		household: Feed | undefined
	const subscriptions = new Map<string, () => void>()
	const feedFor = (device: string) =>
		devices[device]?.enrolled ? household : undefined
	const sessions = new Set<() => void>()
	const allowed = (device: string, id: string) =>
		feedFor(device)?.ids.includes(id) === true
	let watcher: FSWatcher | undefined,
		timer: NodeJS.Timeout | undefined,
		closed = false,
		scanning = false,
		again = false,
		scanned = 0,
		unsaved = false
	async function load<T>(name: string, initial: T): Promise<T> {
		try {
			const raw = await readFile(join(dir, name), 'utf8')
			if (!raw.startsWith('enc:v1:')) throw Error()
			const clear = decryptSecret(raw, sharedSecret)
			if (!clear) throw Error()
			return JSON.parse(clear)
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === 'ENOENT') return initial
			throw e
		}
	}
	async function save(name: string, value: unknown) {
		const data = encryptSecret({
			value: JSON.stringify(value),
			sharedSecret,
			missingSecretMessage: 'Storage unavailable',
		})
		const dest = join(dir, name),
			tmp = dest + '.' + randomBytes(8).toString('hex')
		try {
			await writeFile(tmp, data, { mode: 0o600, flag: 'wx' })
			// Synchronous, so a closed shelf can never overwrite its successor.
			if (closed) throw Error()
			renameSync(tmp, dest)
		} finally {
			await rm(tmp, { force: true })
		}
	}
	async function probe(file: string, id: string, stamp: string, size: number) {
		const path = join(root, file)
		const options = { timeout: 30000, maxBuffer: 2097152 }
		const { stdout } = await run(
			'ffprobe',
			[
				'-v',
				'error',
				'-protocol_whitelist',
				'file',
				'-f',
				file.toLowerCase().endsWith('.mp3') ? 'mp3' : 'mov',
				'-show_format',
				'-show_chapters',
				'-show_streams',
				'-of',
				'json',
				path,
			],
			options,
		)
		const data = JSON.parse(stdout),
			tags = data.format.tags ?? {}
		const duration = Math.round(Number(data.format.duration) * 1000)
		if (
			!data.streams.some(
				(s: { codec_type: string }) => s.codec_type === 'audio',
			) ||
			!Number.isSafeInteger(duration) ||
			duration <= 0
		)
			throw Error()
		const chapters: Entry['chapters'] = []
		for (const ch of data.chapters ?? []) {
			const start = Math.round(Number(ch.start_time) * 1000)
			if (
				start >= 0 &&
				start < duration &&
				start > (chapters.at(-1)?.start ?? -1)
			)
				chapters.push({ start, title: text(ch.tags?.title) })
		}
		if (chapters[0]?.start !== 0) chapters.unshift({ title: '', start: 0 })
		let cover = false
		if (closed) throw Error()
		await rm(join(dir, id + '.thumb'), { force: true })
		const art = data.streams.find(
			(s: { disposition?: { attached_pic: number } }) =>
				s.disposition?.attached_pic === 1,
		)
		if (art)
			try {
				const resize = (edge: number) =>
					run(
						ffmpeg,
						[
							'-nostdin',
							'-loglevel',
							'error',
							'-threads',
							'1',
							'-protocol_whitelist',
							'file',
							'-f',
							file.toLowerCase().endsWith('.mp3') ? 'mp3' : 'mov',
							'-i',
							path,
							'-map',
							'0:' + art.index,
							'-frames:v',
							'1',
							'-vf',
							`scale=${edge}:${edge}:force_original_aspect_ratio=decrease`,
							'-threads',
							'1',
							'-f',
							'image2pipe',
							'-vcodec',
							'mjpeg',
							'-',
						],
						{ ...options, encoding: 'buffer' },
					)
				const result = await resize(720)
				if (result.stdout.length) {
					await save(id, result.stdout.toString('base64'))
					cover = true
					const small = await resize(144)
					if (small.stdout.length && small.stdout.length <= 18000)
						await save(id + '.thumb', small.stdout.toString('base64'))
				}
			} catch {
				/* A damaged jacket must not exclude the audio. */
			}
		return {
			file,
			stamp,
			id,
			title: text(tags.title) || parse(file).name,
			author: text(tags.artist) || text(tags.album_artist),
			narrator: text(tags.narrator) || text(tags.composer),
			series: text(tags.series) || text(tags.grouping),
			duration,
			size,
			chapters,
			cover,
		}
	}
	// Stays pending until a save succeeds, so a full disk is retried.
	async function checkpoint() {
		await save('index', [...entries.values()])
		unsaved = false
	}
	async function scan() {
		if (closed) return
		if (scanning) {
			again = true
			return
		}
		scanning = true
		try {
			const files = await readdir(root, { withFileTypes: true })
			const live = new Set<string>()
			let changed = 0
			for (const item of files) {
				if (closed) return
				const file = item.name
				if (
					!item.isFile() ||
					file.startsWith('.') ||
					!/[.](m4b|mp3)$/i.test(file)
				)
					continue
				const id = hash(file)
				live.add(id)
				try {
					const handle = await open(
						join(root, file),
						constants.O_RDONLY | constants.O_NOFOLLOW,
					)
					const info = await handle.stat().finally(() => handle.close())
					const stamp = hash(
						['v2', info.ino, info.size, info.mtimeMs].join(':'),
					)
					if (entries.get(id)?.stamp === stamp) continue
					const row = await probe(file, id, stamp, info.size)
					entries.set(id, row)
					unsaved = true
					if (++changed === 1 || changed % 16 === 0) await checkpoint()
				} catch {
					/* Isolate an incomplete import. */
				}
			}
			for (const id of entries.keys())
				if (!live.has(id)) {
					entries.delete(id)
					unsaved = true
					await rm(join(dir, id), { force: true })
					await rm(join(dir, id + '.thumb'), { force: true })
				}
			if (unsaved) await checkpoint()
			scanned = Date.now()
		} finally {
			scanning = false
			if (again) {
				again = false
				schedule()
			}
		}
	}
	function schedule() {
		if (closed) return
		clearTimeout(timer)
		timer = setTimeout(() => {
			timer = undefined
			void scan().catch(() => {})
		}, 1500)
	}
	// Some mounts accept a watch but never report changes. Opening a catalog
	// rechecks the folder, at most every 10 minutes while a watch is active.
	function opened() {
		// Reads never postpone a recheck that is already due.
		if (timer || scanning) return
		if (!watcher || Date.now() - scanned > 600000) schedule()
	}
	async function start() {
		await mkdir(dir, { recursive: true, mode: 0o700 })
		// Legacy bearers have no authority until the first versioned grant.
		const saved = await load<SavedAccess | LegacyAccess>(
			'access',
			Object.fromEntries(
				Object.entries(await load<Record<string, string>>('devices', {})).map(
					([id, key]) => [id, { key }],
				),
			),
		)
		// Device IDs are hex, so the envelope cannot collide with a legacy key.
		function isEnvelope(
			value: SavedAccess | LegacyAccess,
		): value is SavedAccess {
			return 'devices' in value
		}
		if (isEnvelope(saved)) {
			devices = saved.devices
			household = saved.household
		} else {
			const legacy = saved
			for (const { feed } of Object.values(legacy)) {
				if (feed && feed.revision > (household?.revision ?? -1))
					household = feed
			}
			for (const [id, { key, feed }] of Object.entries(legacy)) {
				devices[id] = {
					key,
					enrolled: !!feed && feed.revision === household?.revision,
				}
			}
		}
		places = await load('places', {})
		entries = new Map(
			(await load<Entry[]>('index', [])).map((row) => [row.id, row]),
		)
		try {
			watcher = watch(root, schedule)
			watcher.on('error', () => {
				watcher?.close()
				watcher = undefined
			})
		} catch {
			/* Manual refresh on catalog open for mounts without events. */
		}
		void scan().catch(() => {})
	}
	// A replacement recording can be shorter than the saved place.
	function place(e: Entry) {
		const saved = places[e.id]
		return saved && saved.at <= e.duration ? saved : undefined
	}
	function view(e: Entry, full = false) {
		const { file: _file, chapters, ...summary } = e
		const at = place(e)?.at
		const chapter =
			at !== undefined ? chapters.findLastIndex((ch) => ch.start <= at) : -1
		const resumeChapter =
			chapter < 0
				? undefined
				: chapters[chapter]?.title || 'Chapter ' + (chapter + 1)
		return {
			...summary,
			resumeChapter,
			...(full ? { chapters } : {}),
			...place(e),
		}
	}
	async function remoteView(e: Entry, full = false) {
		let image = ''
		if (e.cover) {
			if (full) image = await load<string>(e.id, '').catch(() => '')
			if (!image || image.length > 245000)
				image = await load<string>(e.id + '.thumb', '').catch(() => '')
		}
		return { ...view(e, full), image }
	}
	type Grant = {
		active: string[]
		device?: string
		scope?: string
		feed?: Feed
		query?: string
		id?: string
		offset?: number
		check?: string
	}
	// Serialize grants and position commits. Persist before making a revision visible.
	async function reconcile(input: Grant) {
		const { active, feed, device, scope } = input
		if (
			!Array.isArray(active) ||
			active.some((id) => !valid.test(id)) ||
			(device && !active.includes(device)) ||
			(scope && !active.includes(scope))
		)
			throw Error()
		if (
			feed &&
			(!Number.isSafeInteger(feed.revision) ||
				feed.revision < 0 ||
				!Array.isArray(feed.ids) ||
				[feed.ids, feed.catalog ?? [], feed.unsupported ?? []].some(
					(list) =>
						!Array.isArray(list) ||
						list.some((id) => typeof id !== 'string' || !valid.test(id)),
				))
		)
			throw Error()
		// Keep the high-water mark even when the last device is unpaired.
		const accepted =
			feed && feed.revision > (household?.revision ?? -1) ? feed : household
		const next: Record<string, Access> = {}
		for (const id of active) {
			const prev = devices[id]
			next[id] = {
				key:
					prev?.key ??
					(device === id ? randomBytes(32).toString('hex') : undefined),
				// Equal revisions can enroll a device only in the saved snapshot.
				enrolled:
					prev?.enrolled || (!!feed && feed.revision === accepted?.revision),
			}
		}
		if (
			accepted !== household ||
			JSON.stringify(next) !== JSON.stringify(devices)
		) {
			await save('access', { household: accepted, devices: next })
			household = accepted
			devices = next
			for (const changed of sessions) changed()
		}
	}
	async function grant(input: Grant) {
		const commit = writes.then(() => reconcile(input))
		writes = commit.catch(() => {})
		await commit
		const scope = input.scope
		if (input.device) return { key: devices[input.device]?.key }
		if (!scope) return { ok: true }
		const feed = feedFor(scope)
		const revision = feed?.revision ?? -1
		const ids = new Set(feed?.ids)
		const catalog = new Set(feed?.catalog ?? ids)
		const missing = [
			...(feed?.unsupported ?? []),
			...[...catalog].filter((id) => !entries.has(id)),
		]
		const unlinked = [...entries.keys()].filter((id) => !catalog.has(id))
		const verify = () => {
			if (feedFor(scope) !== feed) throw Error()
		}
		if (input.check)
			return {
				revision,
				allowed: ids.has(input.check) && entries.has(input.check),
			}
		if (input.id) {
			const row = entries.get(input.id)
			const book = row && ids.has(row.id) ? await remoteView(row, true) : null
			verify()
			return { revision, book }
		}
		if (typeof input.query === 'string') {
			opened()
			const query = input.query.toLowerCase()
			const found = [...entries.values()]
				.filter(
					(e) =>
						ids.has(e.id) &&
						(e.title + ' ' + e.author + ' ' + e.series)
							.toLowerCase()
							.includes(query),
				)
				.sort(
					(a, b) =>
						(places[b.id]?.updated ?? 0) - (places[a.id]?.updated ?? 0) ||
						a.title.localeCompare(b.title),
				)
			const at = input.offset ?? 0
			const books = await Promise.all(
				found.slice(at, at + 16).map((e) => remoteView(e)),
			)
			verify()
			return { revision, missing, unlinked, books, total: found.length }
		}
		return { ok: true }
	}
	let writes = Promise.resolve()
	async function request(req: Request, abort?: () => void) {
		const key = req.headers
			.get('authorization')
			?.match(/^Bearer ([0-9a-f]{64})$/)?.[1]
		const device =
			key && Object.keys(devices).find((id) => devices[id]?.key === key)
		if (!device) return empty(403)
		if (closed || req.signal.aborted) return empty(503)
		const current = () => !closed && devices[device]?.key === key
		const feed = feedFor(device)
		const path = new URL(req.url).pathname
		if (path === '/books/events' && req.method === 'GET') {
			const previous = subscriptions.get(device)
			if (!previous && subscriptions.size >= 12) return empty(503)
			previous?.()
			const encoder = new TextEncoder()
			// -1 means no grant. Older clients already ignore revisions below -1.
			const heartbeat = encoder.encode('{"revision":-2,"ids":[]}\n')
			let revision: number | undefined
			let output: ReadableStreamDefaultController<Uint8Array>
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					output = controller
				},
				cancel() {
					cleanup()
				},
			})
			const pulse = setInterval(() => {
				if (output.desiredSize && output.desiredSize > 0)
					output.enqueue(heartbeat)
			}, 15000)
			pulse.unref()
			function cleanup() {
				if (!sessions.delete(changed)) return false
				clearInterval(pulse)
				subscriptions.delete(device!)
				req.signal.removeEventListener('abort', finish)
				return true
			}
			function finish() {
				if (cleanup()) output.close()
			}
			function changed() {
				if (!current()) return finish()
				const snapshot = feedFor(device!)
				const next = snapshot?.revision ?? -1
				if (next === revision) return
				revision = next
				output.enqueue(
					encoder.encode(
						JSON.stringify({ revision, ids: snapshot?.ids ?? [] }) + '\n',
					),
				)
			}
			subscriptions.set(device, () => {
				finish()
				abort?.()
			})
			sessions.add(changed)
			req.signal.addEventListener('abort', finish, { once: true })
			changed()
			return new Response(stream, {
				headers: { ...headers, 'Content-Type': 'application/x-ndjson' },
			})
		}
		if (path === '/books' && req.method === 'GET') {
			opened()
			return json({
				revision: feed?.revision ?? -1,
				books: [...entries.values()]
					.filter((e) => allowed(device, e.id))
					.map((e) => view(e)),
				indexing: scanning,
			})
		}
		const row = entries.get(req.headers.get('x-book') ?? '')
		if (!row || !allowed(device, row.id)) return empty(404)
		const live = () => current() && allowed(device, row.id)
		if (abort) {
			const changed = () => {
				if (!live()) abort()
			}
			sessions.add(changed)
			req.signal.addEventListener('abort', () => sessions.delete(changed), {
				once: true,
			})
		}
		if (req.method === 'POST' && path === '/books/place') {
			const at = Number(req.headers.get('x-position') ?? -1)
			if (!Number.isSafeInteger(at) || at < 0 || at > row.duration)
				return empty(400)
			const commit = writes.then(async () => {
				if (!live()) throw Error()
				const next = { ...places, [row.id]: { at, updated: Date.now() } }
				await save('places', next)
				places = next
			})
			writes = commit.catch(() => {})
			await commit
			return json(places[row.id])
		}
		if (req.method !== 'GET') return empty(405)
		if (path === '/books/item') return json(view(row, true))
		if (path === '/books/cover' && row.cover) {
			const art = await load(row.id, '')
			if (!live()) return empty(404)
			return art
				? new Response(Buffer.from(art, 'base64'), {
						headers: { ...headers, 'Content-Type': 'image/jpeg' },
					})
				: empty(404)
		}
		if (path !== '/books/audio') return empty(404)
		const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') ?? '')
		const start = Number(range?.[1]),
			end = Number(range?.[2])
		if (
			!range ||
			!Number.isSafeInteger(start) ||
			start < 0 ||
			end < start ||
			end >= row.size ||
			end - start >= 1048576
		)
			return empty(416)
		const f = await open(
			join(root, row.file),
			constants.O_RDONLY | constants.O_NOFOLLOW,
		)
		try {
			const info = await f.stat()
			if (
				!info.isFile() ||
				hash(['v2', info.ino, info.size, info.mtimeMs].join(':')) !== row.stamp
			)
				return empty(409)
			const bytes = Buffer.alloc(end - start + 1)
			if (
				(await f.read(bytes, 0, bytes.length, start)).bytesRead !== bytes.length
			)
				return empty(503)
			if (!live()) return empty(404)
			return new Response(bytes, {
				status: 206,
				headers: {
					...headers,
					'Content-Range': 'bytes ' + start + '-' + end + '/' + row.size,
					'Content-Type': row.file.toLowerCase().endsWith('.mp3')
						? 'audio/mpeg'
						: 'audio/mp4',
				},
			})
		} finally {
			await f.close()
		}
	}
	return {
		start,
		scan,
		grant,
		request,
		close() {
			closed = true
			for (const changed of sessions) changed()
			watcher?.close()
			clearTimeout(timer)
		},
	}
}
