import { lookup, type resultStore } from './results.ts'
import { findRequest } from './finder.ts'
import { z } from 'zod'
import { opaque, type Binding } from './library.ts'
import { captionPlace } from './caption-place.ts'
import { type AlbumRow, type PhotoRow, albumApi, isStill } from './album-api.ts'

const album = z.string().regex(/^[a-f0-9]{64}$/)
const key = z.string().uuid()
const name = z
	.string()
	.trim()
	.min(1)
	.max(120)
	.regex(/^[^<>\p{C}]+$/u)
const photos = z
	.array(z.string().regex(/^[a-f0-9]{64}\.\d{1,6}\.[a-f0-9]{64}$/))
	.min(1)
	.max(256)
const date = z.iso.date().optional()
const request = z.discriminatedUnion('action', [
	findRequest,
	lookup,
	z.strictObject({ action: z.literal('catalog') }),
	z.strictObject({
		action: z.literal('search'),
		album,
		offset: z.number().int().min(0).max(999999),
		from: date,
		to: date,
		place: z.string().max(100).optional(),
	}),
	z.strictObject({ action: z.literal('status'), key }),
	z.strictObject({ action: z.literal('create'), key, name, photos }),
	z.strictObject({ action: z.enum(['add', 'remove']), key, album, photos }),
	z.strictObject({ action: z.literal('rename'), key, album, name }),
	z.strictObject({ action: z.literal('delete'), key, album }),
])
const grant = z.strictObject({
	kind: z.literal('album'),
	until: z.number().int(),
	actor: album,
	request,
})
type Reason =
	| 'expired'
	| 'pairing'
	| 'share'
	| 'ownership'
	| 'photo'
	| 'recipient'
	| 'unavailable'
type Receipt = {
	reason?: Reason
	state: 'confirmed' | 'uncertain' | 'rejected'
	album?: string
}
export type Journal = {
	created: Record<string, { owner: number; time: number }>
	receipts: Record<string, Receipt>
}
const positive = (n: unknown): n is number =>
	typeof n === 'number' && Number.isSafeInteger(n) && n > 0
export const handle = (row: Pick<AlbumRow, 'id' | 'passphrase'>) =>
	opaque('home.album.v1', row.id, row.passphrase)
function fingerprint(source: string, p: PhotoRow) {
	const cache = p.additional?.thumbnail?.cache_key
	if (!positive(p.id) || !isStill(p.type) || !cache) return
	return opaque('home.selection.v1.' + source, p.id, cache)
}
export type LookupTimes = {
	queueMs: number
	redeemMs: number
	pairMs: number
	searchMs: number
	nativeMs: number
	nativeCalls: number
}
export async function manage(
	binding: Binding,
	api: ReturnType<typeof albumApi>,
	raw: unknown,
	journal: Journal,
	persist: (journal: Journal) => Promise<void>,
	recipient?: number,
	results?: ReturnType<typeof resultStore>,
	times?: LookupTimes,
) {
	const { request: r, actor, until: granted } = grant.parse(raw)
	// The issuer's clock may run ahead. Shorten a long grant rather than refuse it.
	const until = Math.min(granted, Date.now() + 20000)
	const receipt = 'key' in r ? opaque(actor, 0, r.key) : ''
	let reason: Reason = 'unavailable'
	let sent = false
	const previous = journal.receipts[receipt]
	function fresh() {
		if (Date.now() >= until) {
			reason = 'expired'
			throw Error()
		}
	}
	try {
		fresh()
		if (r.action === 'status' || journal.receipts[receipt])
			return journal.receipts[receipt] ?? { state: 'unknown' }
		reason = 'pairing'
		const pairedAt = performance.now()
		const incoming = await api.albums(true)
		if (times) times.pairMs = Math.round(performance.now() - pairedAt)
		const frame = incoming.filter(
			(a) => a.id === binding.album || a.passphrase === binding.share,
		)
		const paired = frame[0]
		if (
			frame.length !== 1 ||
			!paired ||
			paired.id !== binding.album ||
			paired.passphrase !== binding.share
		)
			throw Error()
		reason = 'ownership'
		const team = opaque('home.team.v1', binding.album, binding.share)
		// A Shared Space search needs only the verified pairing. Do not wait
		// on the unrelated personal album inventory for every virtual tile.
		if (r.action === 'lookup' && results) {
			const entry = r.album ? await results.get(r.album) : undefined
			if ((entry?.album ?? r.album ?? team) === team) {
				fresh()
				const began = performance.now()
				const index = await api.finder.index()
				if (times) {
					const matches = index.matches.bind(index)
					index.matches = async (...args) => {
						const start = performance.now()
						times.nativeCalls++
						try {
							return await matches(...args)
						} finally {
							times.nativeMs += Math.round(performance.now() - start)
						}
					}
				}
				const result = await results.search(
					r,
					team,
					(id) => {
						if (id !== team) throw Error()
						return undefined
					},
					() => false,
					index,
					fresh,
				)
				if (times) times.searchMs = Math.round(performance.now() - began)
				fresh()
				return result
			}
		}
		const me = await api.me()
		if (!positive(me)) throw Error()
		const owned = async () =>
			(await api.albums(false)).filter(
				(a) =>
					a.type === 'normal' &&
					a.owner_user_id === me &&
					positive(a.id) &&
					positive(a.create_time),
			)
		function privateViewer(a: AlbumRow) {
			const info = a.additional?.sharing_info
			return (
				info?.privacy_type === 'private' &&
				info.permission?.length === 1 &&
				info.permission[0]?.type === 'user' &&
				info.permission[0]?.role === 'view' &&
				info.permission[0]?.db_id === paired!.owner_user_id
			)
		}
		const mine = await owned()
		const visible = [
			// DSM also lists albums we share out as incoming. Count them once.
			...incoming.filter((a) => a.owner_user_id !== me),
			...mine.filter((a) => a.shared === true && privateViewer(a)),
		].filter(
			(a) =>
				positive(a.id) &&
				a.passphrase &&
				Number.isSafeInteger(a.item_count) &&
				a.item_count >= 0,
		)
		function editable(a: AlbumRow) {
			const entry = journal.created[handle(a)]
			return (
				mine.includes(a) && entry?.owner === me && entry.time === a.create_time
			)
		}
		if (r.action === 'catalog')
			return { editable: visible.filter(editable).map(handle) }
		function source(id: string) {
			if (id === team) return
			const matches = visible.filter((a) => handle(a) === id)
			if (matches.length !== 1) {
				reason = 'share'
				throw Error()
			}
			return matches[0]!
		}
		if (r.action === 'lookup') {
			if (!results) throw Error()
			fresh()
			const index = await api.finder.index()
			const result = await results.search(
				r,
				team,
				source,
				(a) => mine.includes(a),
				index,
				fresh,
			)
			fresh()
			return result
		}
		if (r.action === 'find') {
			const row = source(r.album)
			fresh()
			return api.finder.read(r, row, !!row && mine.includes(row), fresh)
		}
		async function page(id: string, start: number) {
			const row = source(id)
			if (row && start >= row.item_count) return []
			return api.items(
				row,
				start,
				Math.min(256, row ? row.item_count - start : 256),
				!!row && mine.includes(row),
			)
		}
		if (r.action === 'search') {
			const items = await page(r.album, r.offset)
			const found = items.flatMap((p, i) => {
				const hash = fingerprint(r.album, p)
				if (!hash) return []
				// Zero means no date. Photos from before 1970 have negative times.
				const day =
					Number.isSafeInteger(p.time) &&
					p.time !== 0 &&
					p.time >= -62135596800 &&
					p.time < 253402300800
						? new Date(p.time * 1000).toISOString().slice(0, 10)
						: null
				const place = captionPlace(p.additional)
				if (
					(r.from && (!day || day < r.from)) ||
					(r.to && (!day || day > r.to)) ||
					(r.place && !place?.toLowerCase().includes(r.place.toLowerCase()))
				)
					return []
				const offset = r.offset + i
				return [
					{ photo: r.album + '.' + offset + '.' + hash, offset, day, place },
				]
			})
			return {
				photos: found,
				next: items.length === 256 ? r.offset + 256 : null,
			}
		}
		const target = r.action === 'create' ? undefined : source(r.album)
		if (r.action !== 'create' && (!target || !editable(target))) throw Error()
		const ids = new Set<number>()
		if ('photos' in r) {
			reason = 'photo'
			// Positions are hints. Only a matching fingerprint can authorize membership.
			const pages = new Map<string, Map<string, number>>()
			for (const token of r.photos) {
				const [id, pos, hash] = token.split('.') as [string, string, string]
				if (r.action === 'remove' && id !== r.album) throw Error()
				const start = Math.floor(Number(pos) / 256) * 256
				let found: number | undefined
				for (const delta of [0, -1, 1, -2, 2]) {
					const offset = start + delta * 256
					if (offset < 0 || offset >= 1000000) continue
					const key = id + '.' + offset
					let index = pages.get(key)
					if (!index) {
						fresh()
						index = new Map()
						for (const item of await page(id, offset)) {
							const fp = fingerprint(id, item)
							if (fp) index.set(fp, item.id)
						}
						pages.set(key, index)
					}
					found = index.get(hash)
					if (found !== undefined) break
				}
				if (found === undefined) throw Error()
				ids.add(found)
			}
		}
		reason = 'recipient'
		let uid = recipient
		if (r.action === 'create') {
			const owner = paired.additional?.sharing_info?.owner?.name
			if (owner) {
				const matches = (await api.users()).filter(
					(u) => u.type === 'user' && u.name === owner,
				)
				if (matches.length !== 1) throw Error()
				uid = matches[0]!.id
			}
			if (
				!positive(uid) ||
				!positive(paired.owner_user_id) ||
				me === paired.owner_user_id
			)
				throw Error()
		}
		reason = 'unavailable'
		const result: Receipt = { state: 'uncertain' }
		// DSM skips photos that are already members, so the count may grow by less.
		// Then only finding every requested photo in the album confirms the add.
		async function joined(saved: AlbumRow, before: number) {
			const grown = saved.item_count - before
			if (grown === ids.size) return true
			if (grown < 0 || grown > ids.size) return false
			const missing = new Set(ids)
			for (let at = 0; missing.size && at < saved.item_count; at += 256)
				for (const item of await api.items(
					saved,
					at,
					Math.min(256, saved.item_count - at),
					true,
				))
					missing.delete(item.id)
			return !missing.size
		}
		async function begin() {
			fresh()
			journal.receipts[receipt] = result
			await persist(journal)
			fresh()
			sent = true
		}
		if (r.action === 'create') {
			await begin()
			const created = await api.create(r.name, [...ids])
			if (
				!created ||
				!positive(created.id) ||
				mine.some((a) => a.id === created.id)
			)
				throw Error()
			const row = (await owned()).find(
				(a) =>
					a.id === created.id &&
					a.name === r.name &&
					a.item_count === ids.size &&
					!a.shared,
			)
			if (!row) throw Error()
			fresh()
			const pass = await api.enable(row.id)
			if (!pass) throw Error()
			const id = opaque('home.album.v1', row.id, pass)
			journal.created[id] = { owner: me, time: row.create_time }
			await persist(journal)
			// Only invite into the same newly created, still-private album.
			const enabled = (await owned()).find(
				(a) =>
					a.shared && handle(a) === id && a.create_time === row.create_time,
			)
			const initial = enabled?.additional?.sharing_info
			if (initial?.privacy_type !== 'private' || initial.permission?.length)
				throw Error()
			fresh()
			await api.invite(pass, uid!)
			const saved = (await owned()).find(
				(a) => a.id === row.id && a.shared && a.passphrase === pass,
			)
			const info = saved?.additional?.sharing_info
			const permission = info?.permission
			if (
				info?.privacy_type !== 'private' ||
				permission?.length !== 1 ||
				permission[0]?.id !== uid ||
				permission[0]?.db_id !== paired.owner_user_id ||
				permission[0]?.type !== 'user' ||
				permission[0]?.role !== 'view'
			)
				throw Error()
			result.album = id
		} else {
			reason = 'ownership'
			const before = (await owned()).find(
				(a) =>
					handle(a) === r.album &&
					a.create_time === target!.create_time &&
					a.shared &&
					privateViewer(a) &&
					a.item_count === target!.item_count,
			)
			if (!before) throw Error()
			reason = 'unavailable'
			await begin()
			if (r.action === 'delete') await api.delete(before.id)
			else if (r.action === 'rename') await api.rename(before.id, r.name)
			else await api[r.action](before.id, [...ids])
			const after = await owned()
			if (r.action === 'delete') {
				if (after.some((a) => a.id === before.id)) throw Error()
				delete journal.created[r.album]
			} else {
				const saved = after.find((a) => handle(a) === r.album)
				if (
					!saved ||
					(r.action === 'rename'
						? saved.name !== r.name
						: r.action === 'remove'
							? saved.item_count !== before.item_count - ids.size
							: !(await joined(saved, before.item_count)))
				)
					throw Error()
			}
			result.album = r.album
		}
		result.state = 'confirmed'
		await persist(journal)
		return result
	} catch {
		if (r.action === 'lookup' && reason === ('share' as Reason))
			return { missing: true }
		if (sent) return { state: 'uncertain' as const }
		if (!receipt || r.action === 'status' || previous) throw Error()
		const rejected: Receipt = { state: 'rejected', reason }
		journal.receipts[receipt] = rejected
		await persist(journal).catch(() => {})
		return rejected
	}
}
