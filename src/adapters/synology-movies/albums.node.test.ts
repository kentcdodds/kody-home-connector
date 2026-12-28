import { albumProbe } from './album-probe.ts'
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
		get item_count() {
			return source.length
		},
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
	const reads: number[] = []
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
		timeout = false,
		drop = false,
		refuse = false
	let members: number[] = []
	const older: object[] = []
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
								? [...older, ...(exists ? [row] : [])].slice(
										value('offset'),
										value('offset') + value('limit'),
									)
								: paired
									? // DSM lists albums we share out here too.
										[frame, ...(exists && row.shared ? [row] : [])]
									: [],
					})
				reads.push(value('offset'))
				// DSM refuses to read an owned album by its own share.
				if (row.passphrase && value('passphrase') === row.passphrase)
					return Response.json({ success: false, error: { code: 120 } })
				const owned = value('album_id') === row.id
				if (owned && form.get('version') !== '1')
					return ok({ list: members.map((id) => ({ ...item(id), type: '' })) })
				return ok({
					list: (owned ? members.map(item) : source).slice(
						value('offset'),
						value('offset') + value('limit'),
					),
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
				if (refuse)
					return Response.json({ success: false, error: { code: 801 } })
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
			if (method === 'add_item')
				members.push(
					...value('item').filter((x: number) => !drop && !members.includes(x)),
				)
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
	const search = async (album = team, offset = 0) => {
		const result = await run({
			action: 'search',
			album,
			offset,
			from: '2026-01-01',
			place: 'denver',
		})
		if (!('photos' in result) || !result.photos) throw Error()
		return result.photos.map((p) => p.photo)
	}
	return {
		run,
		api,
		binding,
		item,
		frame,
		reads,
		team,
		members: () => members,
		older,
		search,
		row,
		journal,
		source,
		writes,
		unpair: () => (paired = false),
		lose: () => (timeout = true),
		drop: () => (drop = true),
		refuse: () => (refuse = true),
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
	expect(await f.run({ ...rename, key: key() })).toMatchObject({
		state: 'rejected',
	})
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
	expect(await f.run({ ...create, key: key() }, Date.now() - 1)).toEqual({
		state: 'rejected',
		reason: 'expired',
	})
	f.source.shift()
	expect(await f.run(create)).toEqual({ state: 'rejected', reason: 'photo' })
	expect(f.writes).toEqual([])
	await f.run({ ...create, key: key(), photos: await f.search() })
	f.journal.created = {}
	await expect(
		f.run({ action: 'delete', album: handle(f.row), key: key() }),
	).resolves.toEqual({ state: 'rejected', reason: 'ownership' })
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
for (const source of ['team', 'incoming'] as const) {
	for (const shift of [-2, 2])
		test(source + ' moved by ' + shift, async () => {
			const f = fixture()
			f.source.push(...Array.from({ length: 600 }, (_, i) => f.item(i + 13)))
			const album = source === 'team' ? f.team : handle(f.frame)
			const offset = shift > 0 ? 254 : 256
			const photos = (await f.search(album, offset)).slice(0, 2)
			const expected = f.source.slice(offset, offset + 2).map((p) => p.id)
			f.reads.length = 0
			if (shift > 0) f.source.unshift(f.item(1), f.item(2))
			else f.source.splice(0, 2)
			expect(
				await f.run({ action: 'create', key: key(), name: 'Test', photos }),
			).toMatchObject({ state: 'confirmed' })
			expect(f.members()).toEqual(expected)
			expect(f.reads).toEqual(shift > 0 ? [0, 256] : [256, 0])
		})
	test(
		source + ' probe preserves original and cleans up on lost rename',
		async () => {
			for (const lost of [false, true]) {
				const f = fixture()
				if (lost) f.lose()
				const result = await albumProbe(
					f.binding,
					f.api,
					source,
					undefined,
					async () => true,
				)
				expect(result.failed).toBe(lost ? 'rename' : 'none')
				expect(result.originalPresent && result.deleted).toBe(true)
				if (!lost)
					expect(
						Object.entries(result).every(
							([k, v]) => k === 'detail' || v === true || v === 'none',
						),
					).toBe(true)
			}
		},
	)
}
test('missing recipient rejects before any mutation', async () => {
	const f = fixture()
	f.frame.additional.sharing_info.owner.name = ''
	expect(
		await f.run({
			action: 'create',
			key: key(),
			name: 'Test',
			photos: await f.search(),
		}),
	).toEqual({ state: 'rejected', reason: 'recipient' })
	expect(f.writes).toEqual([])
})

test('a missing share and out-of-window item reject before dispatch', async () => {
	const f = fixture()
	const photos = await f.search(handle(f.frame))
	const create = { action: 'create', key: key(), name: 'Test', photos }
	f.frame.id = 3
	expect(await f.run(create)).toEqual({ state: 'rejected', reason: 'pairing' })
	f.frame.id = 1
	const removed = await f.search()
	f.source.unshift(...Array.from({ length: 768 }, (_, i) => f.item(i + 1000)))
	f.reads.length = 0
	const moved = { ...create, key: key(), photos: removed }
	expect(await f.run(moved)).toEqual({ state: 'rejected', reason: 'photo' })
	expect(f.reads).toEqual([0, 256, 512])
	expect(
		await f.run({
			...create,
			key: key(),
			photos: [photos[0]!.replace(/^[^.]+/, 'a'.repeat(64))],
		}),
	).toEqual({ state: 'rejected', reason: 'share' })
	expect(f.writes).toEqual([])
})

test('adding photos that are already members is confirmed by what the album holds', async () => {
	const f = fixture()
	const [a, b] = await f.search()
	await f.run({ action: 'create', key: key(), name: 'Trip', photos: [a] })
	const add = (photos: unknown[]) =>
		f.run({ action: 'add', album: handle(f.row), key: key(), photos })
	expect(await add([a])).toMatchObject({ state: 'confirmed' })
	f.drop()
	expect(await add([a, b])).toEqual({ state: 'uncertain' })
	expect(f.members()).toEqual([11])
})
test('a mixed add finds existing members beyond the first page', async () => {
	const f = fixture()
	f.source.push(...Array.from({ length: 300 }, (_, i) => f.item(i + 13)))
	const first = await f.search()
	const second = await f.search(f.team, 256)
	await f.run({ action: 'create', key: key(), name: 'Trip', photos: first })
	const album = handle(f.row)
	await f.run({
		action: 'add',
		album,
		key: key(),
		photos: second.slice(0, -1),
	})
	expect(
		await f.run({ action: 'add', album, key: key(), photos: second.slice(-2) }),
	).toMatchObject({ state: 'confirmed' })
	expect(f.members()).toHaveLength(302)
	expect(new Set(f.members()).size).toBe(302)
})
test('photos from before 1970 keep their date and undated photos do not match', async () => {
	const f = fixture()
	f.source[0]!.time = -157766400
	f.source[1]!.time = 0
	const result = await f.run({
		action: 'search',
		album: f.team,
		offset: 0,
		to: '1969-12-31',
	})
	expect(result).toMatchObject({ photos: [{ offset: 0, day: '1965-01-01' }] })
	expect('photos' in result && result.photos).toHaveLength(1)
})

test('a grant from a slightly fast clock works, and an album past the first 1000 is found', async () => {
	const f = fixture()
	f.older.push(
		...Array.from({ length: 1000 }, (_, i) => ({
			id: 5000 + i,
			owner_user_id: 20,
			type: 'normal',
			create_time: 1,
			item_count: 0,
			passphrase: '',
			shared: false,
		})),
	)
	const [a] = await f.search()
	const create = { action: 'create', key: key(), name: 'Trip', photos: [a] }
	expect(await f.run(create, Date.now() + 25000)).toEqual({
		state: 'confirmed',
		album: handle(f.row),
	})
	expect(
		await f.run({ action: 'delete', album: handle(f.row), key: key() }),
	).toMatchObject({ state: 'confirmed' })
})

test('the probe reports why DSM refused, even after later reads succeed', async () => {
	const refused = fixture()
	refused.refuse()
	expect(await albumProbe(refused.binding, refused.api, 'team')).toMatchObject({
		failed: 'sharing',
		code: 801,
		deleted: true,
	})
	const f = fixture()
	expect(
		await albumProbe(f.binding, f.api, 'team', undefined, async () => {
			throw Object.assign(Error(), { dsm: 803 })
		}),
	).toMatchObject({ failed: 'picture', code: 803, deleted: true })
	const vague = fixture()
	let calls = 0
	const unreadable = await albumProbe(
		vague.binding,
		{
			...vague.api,
			items: async () => (calls++ > 1 ? [] : [vague.item(11)]),
		} as never,
		'team',
	)
	expect(unreadable).toMatchObject({
		failed: 'readable',
		deleted: true,
		detail: { incoming: 1, owned: 1, count: 1, matching: 2 },
	})
	expect(JSON.stringify(unreadable)).not.toMatch(/fixture|sample|Denver/)
	const broken = fixture()
	calls = 0
	expect(
		await albumProbe(
			broken.binding,
			{
				...broken.api,
				items: async () => (calls++ > 1 ? [] : [broken.item(11)]),
				shapes: async () => {
					throw Error()
				},
			} as never,
			'team',
		),
	).toMatchObject({ failed: 'readable', deleted: true })
	const slow = fixture()
	const timedOut = await albumProbe(
		slow.binding,
		slow.api,
		'team',
		undefined,
		async () => {
			throw new DOMException('', 'TimeoutError')
		},
	)
	expect(timedOut).toMatchObject({ failed: 'picture', deleted: true })
	expect(timedOut).not.toHaveProperty('code')
})
