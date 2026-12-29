import { test, expect } from 'vitest'
import {
	mkdtemp,
	rm,
	readFile,
	readdir,
	writeFile,
	mkdir,
} from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { encryptSecret } from '../../storage/encrypted-secret.ts'
import { resultStore, lookup } from './results.ts'
import { entry, type API } from './shared-index.ts'
import { albumApi } from './album-api.ts'
const team = 'b'.repeat(64)
const actor = 'c'.repeat(64)
const secret = 'synthetic'
function fixture(id: number) {
	return {
		id,
		time: 1700000000 + Math.floor(id / 3),
		type: id % 5 ? 'photo' : 'video',
		place: null,
		people: [{ id: 1, name: 'Sample', count: undefined }],
		tags: [],
	}
}
async function setup() {
	const dir = await mkdtemp(join(tmpdir(), 'scan-'))
	const path = join(dir, 'data')
	const store = resultStore(path, secret)
	const api: API = {
		count: async () => 6000,
		rows: async (_a, _b, start, n) =>
			Array.from({ length: n }, (_, i) => fixture(6000 - start - i)),
		directory: async () => [],
		matches: async () => new Set(),
	}
	const run = async (op: string, args: object = {}, fresh = () => {}) =>
		store.search(
			lookup.parse({ action: 'lookup', op, ...args }),
			team,
			() => undefined,
			() => false,
			api,
			fresh,
		)
	return {
		api,
		store,
		path,
		run,
		close: async () => {
			await store.stop()
			await rm(dir, { recursive: true, force: true })
		},
	}
}
test('reuses encrypted v2, shifts only a verified prefix and retains the committed reader during a daily rebuild', async () => {
	const { api, path, store, run, close } = await setup()
	try {
		const entries = Array.from({ length: 6000 }, (_, i) =>
			entry(fixture(6000 - i), i),
		)
		await mkdir(path + '.find')
		const key = path + '.find/index-' + team
		const legacy = encryptSecret({
			value: JSON.stringify({
				stamp: '[2,6000,null,null,null]',
				entries,
				people: [],
				tags: [],
				concepts: [],
				places: [],
			}),
			sharedSecret: secret,
			missingSecretMessage: 'error',
		})
		await writeFile(key, legacy)
		let now = 1,
			total = 6000,
			heavy = 0
		api.count = async () => total
		const held = Promise.withResolvers<void>()
		api.rows = async (_a, _b, start, n, light) => {
			if (!light) {
				heavy += n
				await held.promise
			}
			return Array.from({ length: n }, (_, i) => fixture(total - start - i))
		}
		const index = await store.begin(
			team,
			async () => api,
			() => false,
			() => now,
		)
		await index.refresh()
		expect(heavy).toBe(0)
		expect(await readFile(key, 'utf8')).toBe(legacy)
		total++
		const update = index.refresh()
		expect(await run('start')).toMatchObject({ people: [{ count: 6000 }] })
		held.resolve()
		await update
		expect(heavy).toBe(17)
		expect(await run('start')).toMatchObject({ people: [{ count: 6001 }] })
		now += 86400001
		const old = api.rows
		api.rows = async (...a) =>
			(await old(...a)).map((v) => ({ ...v, people: [] }))
		await index.refresh()
		expect(index.status().indexed).toBe(total)
		expect(await run('start')).toMatchObject({ people: undefined })
	} finally {
		await close()
	}
})
test('service owns each page, retries outages, resumes encrypted checkpoints, ignores expired grants and skips malformed rows', async () => {
	const { api, path, store, run, close } = await setup()
	let restart: ReturnType<typeof resultStore> | undefined
	try {
		let active = 0,
			max = 0,
			attempt = 0,
			first = Infinity,
			paused = true
		const hold = Promise.withResolvers<void>()
		const reached = Promise.withResolvers<void>()
		const connect = async (signal: AbortSignal): Promise<API> => ({
			...api,
			rows: async (_a, _b, start, n, light) => {
				max = Math.max(max, ++active)
				try {
					if (!light && start >= 2500 && !restart) {
						reached.resolve()
						await Promise.race([
							hold.promise,
							new Promise<void>((resolve) =>
								signal.addEventListener('abort', () => resolve(), {
									once: true,
								}),
							),
						])
						signal.throwIfAborted()
					}
					if (!light && restart) first = Math.min(first, start)
					if (!light && start >= 1000 && n > 90)
						throw new DOMException('slow', 'TimeoutError')
					if (!light && ++attempt === 4) throw new TypeError('offline')
					return Array.from({ length: n }, (_, i) =>
						fixture(start + i === 4097 ? 0 : 6000 - start - i),
					)
				} finally {
					active--
				}
			},
		})
		const index = await store.begin(team, connect, () => paused)
		expect(await run('start')).toMatchObject({ pending: true })
		expect(index.status().pages).toBe(0)
		paused = false
		let valid = true
		const fresh = () => {
			if (!valid) throw Error()
		}
		await run('start', {}, fresh)
		valid = false
		await expect(run('start', {}, fresh)).rejects.toThrow()
		await reached.promise
		expect(index.status().retries).toBeGreaterThan(1)
		await store.stop()
		for (const file of await readdir(path + '.find')) {
			const value = await readFile(join(path + '.find', file), 'utf8')
			expect(value.startsWith('enc:v1:')).toBe(true)
			expect(value).not.toContain('Sample')
		}
		restart = resultStore(path, secret)
		const resumed = await restart.begin(team, connect)
		await resumed.refresh()
		expect(first).toBe(2000)
		expect(max).toBe(1)
		expect(resumed.status()).toMatchObject({
			skipped: 1,
			complete: true,
			indexed: 6000,
		})
		expect(JSON.stringify(resumed.status())).not.toContain('Sample')
		expect(resumed.view().data.entries[4098]?.offset).toBe(4098)
	} finally {
		await restart?.stop()
		await close()
	}
})
test('changed source during scan cannot commit mixed offsets', async () => {
	const { api, store, close } = await setup()
	try {
		let count = 6000
		api.count = async () => count
		api.rows = async (_a, _b, start, n, light) => {
			if (!light) count = 6001
			return Array.from({ length: n }, (_, i) => fixture(count - start - i))
		}
		const index = await store.begin(team, async () => api)
		await index.refresh()
		expect(index.status()).toMatchObject({
			complete: false,
			lastError: 'changed',
		})
		await index.refresh()
		expect(index.status()).toMatchObject({ complete: true, indexed: 6001 })
	} finally {
		await close()
	}
})
test('native combined filters, keyword, video and dates can open from a verified thin map before metadata finishes', async () => {
	const { store, close } = await setup()
	const gate = Promise.withResolvers<void>()
	const reading = Promise.withResolvers<void>()
	const filters: string[] = []
	const api = await albumApi(
		{ sid: actor, album: 1, share: 'sample' },
		new AbortController().signal,
		async (_url, init) => {
			const body = init!.body as URLSearchParams
			const name = body.get('api')!
			const reply = (data: unknown) => Response.json({ success: true, data })
			if (name === 'SYNO.API.Info')
				return reply(
					Object.fromEntries(
						body
							.get('query')!
							.split(',')
							.map((k) => [k, { maxVersion: 7 }]),
					),
				)
			if (body.get('method') === 'count') return reply({ count: 10 })
			if (name.endsWith('Person') || name.endsWith('Geocoding'))
				return reply({
					list: [
						{
							id: 1,
							name: name.endsWith('Person') ? 'Sample' : 'Hill',
							item_count: 2,
						},
					],
				})
			if (!name.endsWith('Item') && !name.endsWith('Search'))
				return reply({ list: [] })
			if (body.has('additional')) {
				reading.resolve()
				await gate.promise
			}
			if (body.has('person_id') || body.has('keyword')) {
				filters.push([...body.keys()].join(' '))
				return reply({ list: [fixture(5)] })
			}
			const list = Array.from({ length: 10 }, (_, i) =>
				i === 3 ? { id: 'bad' } : fixture(10 - i),
			)
			return reply({ list: list.slice(0, Number(body.get('limit'))) })
		},
		30000,
	).finder.index()
	const run = async (op: string, args: object = {}) =>
		JSON.parse(
			JSON.stringify(
				await store.search(
					lookup.parse({ op, action: 'lookup', ...args }),
					team,
					() => undefined,
					() => false,
					api,
					() => {},
				),
			),
		)
	try {
		const index = await store.begin(team, async () => api)
		expect(await run('open', { kind: 'video' })).toEqual({ pending: true })
		await reading.promise
		const start = await run('start')
		expect(start.pending).toBe(true)
		const found = await run('open', {
			person: start.people[0].id,
			place: start.places[0].id,
			from: '2023-01-01',
			to: '2023-12-31',
			text: 'query',
		})
		expect(found.count).toBe(1)
		expect(filters[0]).toContain('person_id geocoding_id start_time end_time')
		expect(filters[1]).toContain('keyword')
		expect(
			(await run('resolve', { album: found.id })).positions[0].offset,
		).toBe(5)
		expect((await run('open', { kind: 'video' })).count).toBe(2)
		gate.resolve()
		await index.refresh()
		expect(index.status().skipped).toBe(1)
	} finally {
		gate.resolve()
		await close()
	}
})

test('a poisoned item isolates to one slot, time windows preserve tied timestamps and service retries intermittent failures', async () => {
	const { api, store, close } = await setup()
	let seed = 11,
		outages = 0,
		windows = 0,
		calls = 0
	const source = Array.from({ length: 6000 }, (_, i) => fixture(6000 - i))
	api.rows = async (_a, _b, start, n, light, end) => {
		calls++
		seed = (seed * 16807) % 2147483647
		if (seed % 13 === 0 && outages < 3) {
			outages++
			throw new TypeError('offline')
		}
		const at =
			end === undefined ? start : source.findIndex((v) => v.time <= end) + start
		if (end !== undefined) windows++
		if (!light && at <= 3021 && at + n > 3021)
			throw new DOMException('slow', 'TimeoutError')
		return source.slice(at, at + n)
	}
	try {
		const index = await store.begin(team, async () => api)
		for (let i = 0; i < 8 && !index.status().complete; i++)
			await index.refresh()
		expect(index.status()).toMatchObject({ complete: true, skipped: 1 })
		expect(windows).toBeGreaterThan(0)
		expect(outages).toBeGreaterThan(0)
		expect(calls).toBeLessThan(180)
		expect(index.view().data.entries.map((r) => r.id)).toEqual(
			source.map((v, i) => (i === 3021 ? 0 : v.id)),
		)
	} finally {
		await close()
	}
})

test('directory places use encrypted exact membership across restart, including intersections and misses', async () => {
	const { api, store, run, close } = await setup()
	try {
		api.directory = async (key) =>
			key === 'places' ? [{ id: 8, name: 'Hill', count: 2 }] : []
		const rows = api.rows
		api.rows = async (...args) =>
			(await rows(...args)).map((v) => ({
				...v,
				place: v.id % 2 ? 'Hill, North' : 'Hill, South',
				people: v.id % 2 ? v.people : [],
			}))
		let calls = 0
		api.matches = async (q) => {
			calls++
			expect(q).toEqual({ facet: 'places', id: 8 })
			return new Set([2, 3])
		}
		for (let i = 0; i < 2; i++) {
			const index = await store.begin(team, async () => api)
			await index.refresh()
			expect(index.status().placesReady).toBe(1)
			const start = JSON.parse(JSON.stringify(await run('start')))
			const place = start.places.find(
				(p: { name: string }) => p.name === 'Hill',
			).id
			expect(await run('open', { place })).toMatchObject({ count: 2 })
			expect(
				await run('open', { place, person: start.people[0].id }),
			).toMatchObject({ count: 1 })
			expect(await run('suggest', { text: 'nothing' })).toMatchObject({
				suggestions: [],
			})
			expect(calls).toBe(1)
			await store.stop()
		}
	} finally {
		await close()
	}
})
