import { z } from 'zod'
import { opaque, type Binding } from './library.ts'
import { captionPlace } from './caption-place.ts'
import { type AlbumRow, type PhotoRow, albumApi } from './album-api.ts'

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
type Receipt = { state: 'confirmed' | 'uncertain' | 'rejected'; album?: string }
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
	if (!positive(p.id) || !['photo', 'live'].includes(p.type) || !cache) return
	return opaque('home.selection.v1.' + source, p.id, cache)
}
export async function manage(
	binding: Binding,
	api: ReturnType<typeof albumApi>,
	raw: unknown,
	journal: Journal,
	persist: (journal: Journal) => Promise<void>,
	recipient?: number,
) {
	const { request: r, actor, until } = grant.parse(raw)
	function fresh() {
		if (Date.now() >= until || until > Date.now() + 20000) throw Error()
	}
	fresh()
	const incoming = await api.albums(true)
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
	const receipt = 'key' in r ? opaque(actor, 0, r.key) : ''
	if (r.action === 'status' || journal.receipts[receipt])
		return journal.receipts[receipt] ?? { state: 'unknown' }
	const team = opaque('home.team.v1', binding.album, binding.share)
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
		...incoming,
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
		if (matches.length !== 1) throw Error()
		return matches[0]!
	}
	async function page(id: string, start: number) {
		const row = source(id)
		if (row && start >= row.item_count) return []
		return api.items(
			row,
			start,
			Math.min(256, row ? row.item_count - start : 256),
		)
	}
	if (r.action === 'search') {
		const items = await page(r.album, r.offset)
		const found = items.flatMap((p, i) => {
			const hash = fingerprint(r.album, p)
			if (!hash) return []
			const day =
				positive(p.time) && p.time < 253402300800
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
		return { photos: found, next: items.length === 256 ? r.offset + 256 : null }
	}
	const target = r.action === 'create' ? undefined : source(r.album)
	if (r.action !== 'create' && (!target || !editable(target))) throw Error()
	const ids = new Set<number>()
	if ('photos' in r) {
		const pages = new Map<string, PhotoRow[]>()
		for (const token of r.photos) {
			const [id, pos, hash] = token.split('.') as [string, string, string]
			if (r.action === 'remove' && id !== r.album) throw Error()
			const index = Number(pos),
				start = index - (index % 256),
				k = id + '.' + start
			if (!pages.has(k)) pages.set(k, await page(id, start))
			const row = pages.get(k)![index - start]
			if (!row || fingerprint(id, row) !== hash) throw Error()
			ids.add(row.id)
		}
	}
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
	const result: Receipt = { state: 'uncertain' }
	journal.receipts[receipt] = result
	await persist(journal)
	fresh()
	try {
		if (r.action === 'create') {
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
			const before = (await owned()).find(
				(a) =>
					handle(a) === r.album &&
					a.create_time === target!.create_time &&
					a.shared &&
					privateViewer(a) &&
					a.item_count === target!.item_count,
			)
			if (!before) throw Error()
			fresh()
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
							: saved.item_count !== before.item_count + ids.size)
				)
					throw Error()
			}
			result.album = r.album
		}
		result.state = 'confirmed'
	} catch {
		return { state: 'uncertain' }
	}
	await persist(journal)
	return result
}
