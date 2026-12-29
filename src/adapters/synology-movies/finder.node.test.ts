import { test, expect } from 'vitest'
import { albumApi } from './album-api.ts'
import { manage, handle } from './albums.ts'
import { opaque } from './library.ts'

function fixture() {
	const binding = { album: 1, share: 'synthetic', sid: 'fixture' }
	const frame = {
		id: 1,
		passphrase: binding.share,
		item_count: 1,
		owner_user_id: 2,
	}
	const signal = new AbortController().signal
	const calls: URLSearchParams[] = []
	let paired = true
	const api = albumApi(binding, signal, async (url, options) => {
		const f = options!.body as URLSearchParams
		calls.push(f)
		const service = f.get('api')!
		const ok = (data: unknown) => Response.json({ success: true, data })
		expect(options!.redirect).toBe('error')
		expect(url).toBe(
			'http://127.0.0.1:5000/webapi/' +
				(service === 'SYNO.API.Info' ? 'query' : 'entry') +
				'.cgi',
		)
		if (service === 'SYNO.API.Info')
			return ok(
				Object.fromEntries(
					f
						.get('query')!
						.split(',')
						.filter((n) => !n.endsWith('Concept'))
						.map((n) => [n, { maxVersion: 9, path: 'ignored' }]),
				),
			)
		if (service.endsWith('.Album'))
			return ok({
				list:
					paired && f.get('category') === '"normal_share_with_me"'
						? [frame]
						: [],
			})
		if (f.get('method') === 'me') return ok({ id: 3 })
		if (service.endsWith('.Geocoding'))
			return Response.json({
				success: false,
				error: { code: 105, message: 'private' },
			})
		if (service.endsWith('.GeneralTag')) throw Error('private')
		if (service.endsWith('.Person'))
			return ok({
				list: [{ id: 12345, name: 'Synthetic', item_count: 3, private: true }],
			})
		return ok({
			list: [
				{
					id: 71,
					type: 'photo',
					time: 1,
					filename: 'private',
					additional: {
						person: [{ id: 12345, name: 'Synthetic' }],
						tag: [],
						address: { city: 'Example', street: 'private' },
					},
				},
			],
		})
	})
	const team = opaque('home.team.v1', binding.album, binding.share)
	const run = (query: object, album = team, until = Date.now() + 10000) =>
		manage(
			binding,
			api,
			{
				kind: 'album',
				actor: 'b'.repeat(64),
				until,
				request: { action: 'find', album, offset: 0, query },
			},
			{ created: {}, receipts: {} },
			async () => {
				throw Error()
			},
		)
	return {
		api,
		signal,
		binding,
		calls,
		run,
		share: handle(frame),
		revoke: () => {
			paired = false
		},
	}
}
test('probe isolates missing, denied and disconnected facets and emits only sample counts', async () => {
	const { api, signal, binding, calls } = fixture()
	const result = await api.finder.probe(signal, binding.share)
	const yes = { available: true, version: 9, count: 1 }
	expect(JSON.parse(JSON.stringify(result))).toEqual({
		facets: {
			people: { ...yes, usable: 1 },
			personKeyword: yes,
			personTime: { ...yes, matching: 1, inRange: 0 },
			personCount: { available: false, version: 9 },
			combinedMetadata: yes,
			places: { available: false, version: 9, code: 105 },
			tags: { available: false, version: 9 },
			concepts: { available: false },
			items: yes,
			keyword: yes,
			peopleFilter: { ...yes, matching: 1 },
			address: yes,
			person: { ...yes, usable: 1 },
			tag: { ...yes, count: 0, usable: 0 },
			share_address: yes,
			share_person: { ...yes, usable: 1 },
			share_tag: { ...yes, count: 0, usable: 0 },
		},
	})
	expect(
		calls
			.slice(1)
			.filter((f) => f.get('method') !== 'count')
			.every((f) => f.get('version') === '9' && f.get('limit') === '16'),
	).toBe(true)
	expect(
		calls
			.map((f) => f.get('method'))
			.every((m) => ['query', 'list', 'list_item', 'count'].includes(m!)),
	).toBe(true)
})
test('single-action grants expose only selected fields and cannot search outside a share', async () => {
	const { calls, run, share, revoke } = fixture()
	const people = { type: 'facet', facet: 'people' }
	expect(await run(people)).toEqual({
		available: true,
		next: 0,
		choices: [{ id: 12345, name: 'Synthetic', count: 3 }],
	})
	expect(await run({ type: 'facet', facet: 'places' })).toEqual({
		available: false,
	})
	expect(await run({ type: 'facet', facet: 'concepts' })).toEqual({
		available: false,
	})
	await run({ type: 'filter', facet: 'people', id: 12345 })
	expect(calls.at(-1)?.get('person_id')).toBe('12345')
	await run({ type: 'keyword', text: 'test photo' })
	expect(calls.at(-1)?.get('keyword')).toBe('"test photo"')
	await expect(run(people, share)).rejects.toThrow()
	const items = await run(
		{ type: 'items', additional: ['person', 'address'] },
		share,
	)
	expect(calls.at(-1)?.get('passphrase')).toBe('"synthetic"')
	expect(JSON.stringify(items)).not.toContain('private')
	expect(items).toMatchObject({
		items: [{ id: 71, people: [{ name: 'Synthetic' }] }],
	})
	const before = calls.length
	await expect(run({ ...people, method: 'create' })).rejects.toThrow()
	await expect(run(people, undefined, 1)).rejects.toThrow()
	expect(calls.length).toBe(before)
	revoke()
	await expect(run(people)).rejects.toThrow()
	expect(calls.at(-1)?.get('api')).toBe('SYNO.Foto.Browse.Album')
})
