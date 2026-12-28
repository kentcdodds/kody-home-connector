import { test, expect } from 'vitest'
import { albumApi } from './album-api.ts'
import { manage, handle, type Journal } from './albums.ts'
import { opaque } from './library.ts'
function fixture() {
	const binding = { album: 1, share: 'synthetic', sid: 'fixture' }
	const frame = {
		id: 1,
		owner_user_id: 10,
		passphrase: binding.share,
		additional: { sharing_info: { owner: { name: 'viewer' } } },
		item_count: 2,
	}
	const item = (id: number) => ({
		id,
		time: 1767225600,
		type: 'photo',
		additional: {
			thumbnail: { cache_key: 'sample' + id },
			address: { city: 'Denver' },
		},
	})
	const source = [item(11), item(12)]
	const writes: string[] = []
	const row = {
		id: 2,
		owner_user_id: 20,
		name: '',
		type: 'normal',
		create_time: 100,
		shared: false,
		passphrase: '',
		item_count: 0,
		additional: {
			sharing_info: { privacy_type: 'private', permission: [] as object[] },
		},
	}
	let paired = true,
		exists = false,
		timeout = false
	let members: number[] = []
	const api = albumApi(
		binding,
		new AbortController().signal,
		async (_, options) => {
			const form = options!.body as URLSearchParams
			const api = form.get('api'),
				method = form.get('method')!
			const value = (k: string) => JSON.parse(form.get(k) ?? 'null')
			const ok = (data?: unknown) => Response.json({ success: true, data })
			if (method === 'me') return ok({ id: 20 })
			if (method === 'list_user_group')
				return ok({ list: [{ type: 'user', id: 7, name: 'viewer' }] })
			if (method === 'list') {
				if (api?.endsWith('.Album'))
					return ok({
						list:
							value('category') === 'normal'
								? exists
									? [row]
									: []
								: paired
									? [frame]
									: [],
					})
				return ok({
					list:
						value('passphrase') === row.passphrase ? members.map(item) : source,
				})
			}
			writes.push(api + '.' + method)
			if (method === 'create') {
				exists = true
				members = value('item')
				row.name = value('name')
				row.item_count = members.length
				return ok({ album: row, error_list: [] })
			}
			if (method === 'set_shared') {
				row.shared = true
				row.passphrase = 'fixture-share'
				return ok({ passphrase: row.passphrase })
			}
			if (method === 'update') {
				const grant = value('permission')[0]
				expect(grant).toEqual({
					action: 'update',
					role: 'view',
					member: { type: 'user', id: 7 },
				})
				row.additional.sharing_info.permission = [
					{ id: 7, db_id: 10, role: 'view', type: 'user' },
				]
				return ok()
			}
			if (method === 'set_name') {
				row.name = value('name')
				if (timeout) throw Error()
				return ok()
			}
			if (method === 'delete') {
				expect(value('id')).toEqual([2])
				exists = false
				return ok()
			}
			if (method === 'add_item') members.push(...value('item'))
			else if (method === 'delete_item')
				members = members.filter((x) => !value('item').includes(x))
			else throw Error()
			row.item_count = members.length
			return ok({ error_list: [] })
		},
	)
	const journal: Journal = { created: {}, receipts: {} }
	const run = (request: object, until = Date.now() + 19000) =>
		manage(
			binding,
			api,
			{ kind: 'album', until, request, actor: 'b'.repeat(64) },
			journal,
			async () => {},
		)
	const team = opaque('home.team.v1', 1, binding.share)
	const search = async (album = team) => {
		const result = await run({
			action: 'search',
			album,
			offset: 0,
			from: '2026-01-01',
			place: 'denver',
		})
		if (!('photos' in result) || !result.photos) throw Error()
		return result.photos.map((p) => p.photo)
	}
	return {
		run,
		search,
		row,
		journal,
		source,
		writes,
		unpair: () => (paired = false),
		lose: () => (timeout = true),
	}
}
const key = () => crypto.randomUUID()
test('closed DSM methods, owner check, one private viewer and non-destructive removal', async () => {
	const f = fixture()
	const [a, b] = await f.search()
	const create = { action: 'create', key: key(), name: 'Weekend', photos: [a] }
	const result = await f.run(create)
	const album = handle(f.row)
	expect(result).toEqual({ state: 'confirmed', album })
	expect(await f.run(create)).toEqual(result)
	expect(
		await f.run({ action: 'add', album, key: key(), photos: [b] }),
	).toMatchObject({ state: 'confirmed' })
	expect(
		await f.run({
			action: 'remove',
			album,
			key: key(),
			photos: [(await f.search(album))[0]],
		}),
	).toMatchObject({ state: 'confirmed' })
	const rename = { action: 'rename', album, key: key(), name: 'Trip' }
	f.row.owner_user_id = 30
	await expect(f.run(rename)).rejects.toThrow()
	f.row.owner_user_id = 20
	f.lose()
	await f.run(rename)
	expect(await f.run({ action: 'status', key: rename.key })).toEqual({
		state: 'uncertain',
	})
	await f.run(rename)
	await f.run({ action: 'delete', album, key: key() })
	expect(f.source).toHaveLength(2)
	expect(f.writes).toEqual(
		[
			'Browse.NormalAlbum.create',
			'Sharing.Passphrase.set_shared',
			'Sharing.Passphrase.update',
			'Browse.NormalAlbum.add_item',
			'Browse.NormalAlbum.delete_item',
			'Browse.Album.set_name',
			'Browse.Album.delete',
		].map((x) => 'SYNO.Foto.' + x),
	)
})
test('lost pairing, stale offset, expired grant and unregistered owned album fail closed', async () => {
	const f = fixture()
	const photos = await f.search()
	const create = { action: 'create', key: key(), name: 'Weekend', photos }
	await expect(f.run(create, Date.now() - 1)).rejects.toThrow()
	f.source.shift()
	await expect(f.run(create)).rejects.toThrow()
	expect(f.writes).toEqual([])
	await f.run({ ...create, photos: await f.search() })
	f.journal.created = {}
	await expect(
		f.run({ action: 'delete', album: handle(f.row), key: key() }),
	).rejects.toThrow()
	f.unpair()
	await expect(f.search()).rejects.toThrow()
	expect(f.writes).toHaveLength(3)
})

test('unexpected sharing policy stops before invitation and preserves an uncertain receipt', async () => {
	const f = fixture()
	f.row.additional.sharing_info.privacy_type = 'public-view'
	const input = {
		action: 'create',
		key: key(),
		name: 'Weekend',
		photos: await f.search(),
	}
	expect(await f.run(input)).toEqual({ state: 'uncertain' })
	expect(await f.run({ action: 'status', key: input.key })).toEqual({
		state: 'uncertain',
	})
	expect(f.writes).toHaveLength(2)
})
