import { expect, test } from 'vitest'
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resultStore, lookup } from './results.ts'
import { opaque } from './library.ts'
import type { AlbumRow } from './album-api.ts'
test('large index preserves positions across restart and insertions, intersects filters and never persists clear labels', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'finder-'))
	const path = join(dir, 'data')
	const team = 'a'.repeat(64)
	let store = resultStore(path, 'synthetic')
	let count = 50000,
		calls = 0
	const api = {
		count: async () => count,
		directory: async () => [],
		rows: async (_: unknown, owned: boolean, offset: number, limit: number) => {
			calls++
			return Array.from({ length: limit }, (_, i) => {
				const n = i + offset
				return {
					id: n + 1,
					type: n % 11 ? 'photo' : 'video',
					time: Date.UTC(2026, 11, 25) / 1000 - n * 3600,
					people:
						n % 4
							? []
							: [
									{ id: 1, name: 'FixtureName', count: undefined },
									{ id: 2, name: 'Unknown', count: undefined },
								],
					place: n % 3 ? 'Hills' : 'Lake',
					tags: [],
				}
			})
		},
		matches: async () => new Set([1, 2]),
	}
	let revoked = false
	const run = async (op: string, args: object = {}) =>
		JSON.parse(
			JSON.stringify(
				await store.search(
					lookup.parse({ action: 'lookup', op, ...args }),
					team,
					() => {
						if (revoked) throw Error()
						return undefined
					},
					() => false,
					api,
					() => {},
				),
			),
		)
	try {
		const t = performance.now()
		const cpu = process.cpuUsage()
		const index = await store.begin(team, async () => api)
		expect(await run('start')).toEqual({ pending: true })
		await index.refresh()
		const indexed = performance.now()
		const used = process.cpuUsage(cpu)
		const memory = process.memoryUsage()
		const reads = calls
		const start = await run('start')
		const built = performance.now()
		expect(start.people).toHaveLength(1)
		expect(start.people[0].count).toBe(12500)
		expect(start.places[0].name).toBe('Hills')
		expect(calls).toBe(reads)
		const suggestAt = performance.now()
		await run('suggest', { text: 'fix' })
		const suggested = performance.now()
		const result = await run('open', { person: start.people[0].id })
		const opened = performance.now()
		expect(result.count).toBe(12500)
		const page = await run('resolve', { album: result.id, limit: 18 })
		const loaded = performance.now()
		console.info(
			'50k synthetic ms',
			JSON.stringify({
				build: indexed - t,
				start: built - indexed,
				cpuMs: (used.user + used.system) / 1000,
				rssMiB: memory.rss / 2 ** 20,
				heapMiB: memory.heapUsed / 2 ** 20,
				reads,
				suggest: suggested - suggestAt,
				open: opened - suggested,
				first18: loaded - opened,
			}),
		)
		expect(page.positions[1]).toMatchObject({
			offset: 4,
			hash: opaque('home.position.v1', 5, team),
		})
		expect(
			(await run('open', { text: 'FixtureName Lake', kind: 'video' })).count,
		).toBe(379)
		expect((await run('open', { text: 'Christmas 2026' })).count).toBe(1)
		expect((await run('open', { text: 'June 2022' })).count).toBe(720)
		expect((await run('open', { text: 'FixtureName beach' })).count).toBe(1)
		expect(
			(await run('suggest', { text: 'fix' })).suggestions[0].filter.person,
		).toBe(start.people[0].id)
		expect(calls).toBe(reads)
		await store.stop()
		store = resultStore(path, 'synthetic')
		count++
		expect(
			(await run('resolve', { album: result.id, limit: 2 })).positions[1]
				.offset,
		).toBe(5)
		expect(
			(await run('days', { album: result.id, month: '2026-12' })).days[0].day,
		).toBe('2026-12-25')
		for (const key of await readdir(path + '.find'))
			expect(
				(await readFile(join(path + '.find', key), 'utf8')).includes(
					'FixtureName',
				),
			).toBe(false)
		revoked = true
		await expect(run('resolve', { album: result.id })).rejects.toThrow()
		await store.clear()
		expect(await run('resolve', { album: result.id })).toEqual({
			missing: true,
		})
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
test('unordered shares have no day rail and changed albums refresh their own index', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'finder-'))
	const store = resultStore(join(dir, 'test'), 'fixture')
	const source = { item_count: 3, create_time: 1 } as AlbumRow
	let pages = 0
	const api = {
		count: async () => 0,
		directory: async () => [],
		matches: async () => new Set<number>(),
		rows: async () => {
			pages++
			return [1, 3, 2, 4].slice(0, source.item_count).map((id) => ({
				id,
				time: Date.UTC(2024, 1, id) / 1000,
				type: 'photo',
				people: [],
				tags: [],
				place: null,
			}))
		},
	}
	const run = () =>
		store.search(
			lookup.parse({
				action: 'lookup',
				op: 'days',
				month: '2024-02',
				album: 'b'.repeat(64),
			}),
			'a'.repeat(64),
			() => source,
			() => false,
			api,
			() => {},
		)
	try {
		expect(await run()).toEqual({ days: [] })
		await run()
		expect(pages).toBe(1)
		source.item_count++
		await run()
		expect(pages).toBe(2)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
