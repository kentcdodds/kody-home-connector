import { createHash } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import type { albumApi } from './album-api.ts'

export const normalize = (s: string) =>
	s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim()

export type API = Awaited<
	ReturnType<ReturnType<typeof albumApi>['finder']['index']>
>
type Row = Awaited<ReturnType<API['rows']>>[number]
export type Entry = Row & { day: string; offset: number }
type Directory = Awaited<ReturnType<API['directory']>>
export type Index = {
	stamp: string
	entries: Entry[]
	concepts: Directory
	places: Directory
	tags: Directory
	people: Directory
	verified?: number
}
const facets = ['people', 'places', 'tags', 'concepts'] as const
const day = 86400000
const size = 2000
type Checkpoint = {
	total: number
	head: number
	segments: number
	length: number
}
type Save = (key: string, data: unknown) => Promise<void>
type Load = <T>(key: string) => Promise<T | undefined>
const blank = (): Index => ({
	stamp: '',
	entries: [],
	people: [],
	places: [],
	tags: [],
	concepts: [],
})
const stamp = (n: number) => JSON.stringify([2, n, null, null, null])
export function entry(v: Row, offset: number): Entry {
	return {
		...v,
		offset,
		day:
			v.time && v.time >= -2208988800 && v.time < 4102444800
				? new Date(v.time * 1000).toISOString().slice(0, 10)
				: '',
	}
}
type ErrorClass =
	| 'timeout'
	| 'size'
	| 'network'
	| 'invalid'
	| 'storage'
	| 'changed'
function classify(e: unknown): ErrorClass {
	if (e instanceof Error && e.name === 'TimeoutError') return 'timeout'
	if (e instanceof RangeError) return 'size'
	if (e instanceof SyntaxError || (e instanceof Error && e.name === 'ZodError'))
		return 'invalid'
	return 'network'
}

// One service task, never a request continuation. Only the complete generation
// replaces the v2 file. An interrupted writer can leave at most one orphan page.
export function sharedIndex(
	album: string,
	connect: (signal: AbortSignal) => Promise<API>,
	save: Save,
	load: Load,
	remove: (key: string) => Promise<void>,
	busy: () => boolean,
	now = Date.now,
) {
	const controller = new AbortController()
	const { signal } = controller
	const main = 'index-' + album,
		progress = 'progress-' + album
	const segment = (n: number) => 'part-' + album + '-' + n
	let good: Index | undefined
	let draft = blank()
	let positions: Entry[] = []
	let total = 0,
		head = 0,
		limit = 250,
		failures = 0,
		next = 0,
		skipped = 0,
		retries = 0,
		lastMs = 0,
		pages = 0,
		written = 0
	let error: ErrorClass | undefined
	let job: Promise<void> | undefined
	let timer: ReturnType<typeof setTimeout> | undefined
	let loaded = false
	let mapped = false
	let finished = 0
	let started = now()
	let disabledWindow = false
	const check = () => signal.throwIfAborted()
	async function yieldRead() {
		check()
		await new Promise((resolve) => setImmediate(resolve))
		while (busy()) await pause(25, undefined, { signal })
		check()
	}
	async function read(
		api: API,
		offset: number,
		n: number,
		light: boolean,
		end?: number,
	) {
		await yieldRead()
		const at = now()
		try {
			return await api.rows(undefined, false, offset, n, light, end)
		} finally {
			lastMs = now() - at
			pages++
		}
	}
	async function identity(api: API) {
		await yieldRead()
		const count = await api.count()
		const first = count ? (await read(api, 0, 1, true))[0] : undefined
		if (count && !first) throw Error()
		return { count, first: first?.id ?? 0 }
	}
	async function discard() {
		const saved = await load<Checkpoint>(progress)
		await remove(progress)
		for (let i = 0; i < (saved?.segments ?? 0); i++) await remove(segment(i))
		written = 0
	}
	async function restore() {
		const saved = await load<Checkpoint>(progress)
		if (!saved) return
		if (saved.total !== total || saved.head !== head) {
			await discard()
			return
		}
		const entries: Entry[] = []
		for (let i = 0; i < saved.segments; i++) {
			const part = await load<Entry[]>(segment(i))
			if (!part || part.length !== size || part[0]?.offset !== entries.length) {
				await discard()
				return
			}
			entries.push(...part)
		}
		if (entries.length !== saved.length || entries.length > total) {
			await discard()
			return
		}
		draft.entries = entries
		written = saved.segments
		skipped = entries.filter((v) => !v.id).length
	}
	async function persist(key: string, data: unknown) {
		check()
		try {
			await save(key, data)
		} catch {
			error = 'storage'
			throw Error()
		}
	}
	async function checkpoint() {
		while (draft.entries.length >= (written + 1) * size) {
			await persist(
				segment(written),
				draft.entries.slice(written * size, (written + 1) * size),
			)
			const segments = written + 1
			await persist(progress, {
				total,
				head,
				segments,
				length: segments * size,
			})
			written = segments
		}
	}
	// Use an inclusive time window anchored at the previous item. Tied
	// timestamps need their exact ordinal, and DSM must echo the anchor.
	async function batch(api: API, out: Entry[], light: boolean) {
		const start = out.length
		const n = Math.min(total - start, limit)
		const last = out.at(-1)
		if (!disabledWindow && last?.time && last.id && n > 1 && n < 1000) {
			let tied = 0
			while (out[start - 2 - tied]?.time === last.time) tied++
			const rows = await read(api, tied, n + 1, light, last.time).catch((e) => {
				if (classify(e) !== 'network') throw e
				return []
			})
			if (rows[0]?.id === last.id && rows.length > 1) return rows.slice(1)
			disabledWindow = true
		}
		return read(api, start, n, light)
	}
	async function fill(api: API, out: Entry[], light: boolean) {
		const people = new Map(draft.people.map((p) => [p.id, p]))
		let single = 0
		let ceiling = light ? 999 : 500
		let fast = 0
		while (out.length < total) {
			check()
			let rows: Row[]
			try {
				rows = await batch(api, out, light)
				if (!rows.length || rows.length > Math.min(limit, total - out.length))
					throw Error()
				if (lastMs < 1200) {
					if (++fast === 16) {
						ceiling = light ? 999 : 500
						fast = 0
					}
					limit = Math.min(ceiling, limit * 2)
				} else if (lastMs > 5000) limit = Math.max(1, Math.floor(limit / 2))
				single = 0
			} catch (e) {
				check()
				error = classify(e)
				retries++
				if (error === 'network') throw e
				fast = 0
				if (limit > 1) {
					ceiling = Math.max(1, Math.floor(limit / 2))
					limit = ceiling
					continue
				}
				// Never skip a page on a disconnected NAS. Confirm a healthy
				// independent read and retry this one position before isolating it.
				const current = await identity(api)
				if (current.count !== total || current.first !== head) throw Error()
				if (++single < 3) continue
				rows = [{ id: 0, time: 0, type: '', people: [], tags: [], place: null }]
				single = 0
				ceiling = 250
			}
			for (const v of rows) {
				if (!light && !v.id) skipped++
				if (
					!light &&
					mapped &&
					v.id &&
					positions[out.length]?.id &&
					positions[out.length]?.id !== v.id
				) {
					mapped = false
					draft.stamp = ''
					error = 'changed'
					await discard()
					throw Error()
				}
				if (!light) v.people = v.people.map((p) => people.get(p.id) ?? p)
				out.push(entry(v, out.length))
			}
			if (!light) await checkpoint()
		}
	}
	// A directory can describe a district, a whole region, or one of several
	// identically named towns. Cache exact native membership, never a prefix
	// guess. Keep the encrypted side file separate from the large v2 reader.
	const side = 'places-' + album
	let owner: Index | undefined
	let revision = ''
	let missing: number[] = []
	let memberships = new Map<number, Set<number>>()
	let wanted: number | undefined
	async function preparePlaces(index: Index) {
		if (owner === index) return
		const labels = new Set(
			index.entries.map((v) => v.place && normalize(v.place)),
		)
		const candidates = index.places
			.filter((v) => v.count !== 0 && !labels.has(normalize(v.name)))
			.sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
			.map((v) => v.id)
		const version = createHash('sha256')
			.update(
				JSON.stringify([
					index.verified,
					index.entries.map((v) => v.id),
					candidates,
				]),
			)
			.digest('hex')
		const cached = candidates.length
			? await load<{ revision: string; rows: [number, number[]][] }>(side)
			: undefined
		memberships = new Map(
			cached?.revision === version
				? cached.rows.map(([key, ids]) => [key, new Set(ids)])
				: [],
		)
		revision = version
		missing = candidates
		owner = index
	}
	async function warmPlaces(api: API, index: Index) {
		await preparePlaces(index)
		const queue = missing.slice(0, 120)
		if (wanted !== undefined && missing.includes(wanted)) queue.unshift(wanted)
		const targets = [...new Set(queue)]
			.filter((id) => !memberships.has(id))
			.slice(0, 8)
		if (!targets.length) return
		const known = new Set(index.entries.map((v) => v.id))
		const began = now()
		let changed = false
		for (const id of targets) {
			await yieldRead()
			try {
				const ids = await api.matches({ facet: 'places', id }, check, yieldRead)
				if ([...ids].some((key) => !known.has(key))) break
				memberships.set(id, ids)
				changed = true
				if (wanted === id) wanted = undefined
			} catch (e) {
				check()
				error = classify(e)
				retries++
				missing = [...missing.filter((key) => key !== id), id]
				break
			}
			if (now() - began >= 5000) break
		}
		if (changed)
			await persist(side, {
				revision,
				rows: [...memberships].map(([id, set]) => [id, [...set]]),
			})
	}
	async function cycle() {
		if (!loaded) {
			const old = await load<Index>(main)
			if (old && old.stamp === stamp(old.entries.length)) {
				good = old
				// Persist a stable verification epoch for legacy readers in memory
				// separately from the revision used by the place cache.
				await preparePlaces(old)
				good.verified ??= now()
				finished = now()
				total = old.entries.length
				skipped = good.entries.filter((v) => !v.id).length
			}
			loaded = true
		}
		await yieldRead()
		const api = await connect(signal)
		const current = await identity(api)
		const old = good
		const due = !!old && now() - (old.verified ?? 0) >= day
		if (
			old &&
			!due &&
			current.count === old.entries.length &&
			current.first === (old.entries[0]?.id ?? 0)
		) {
			total = current.count
			if (draft.stamp) {
				draft = blank()
				positions = []
				mapped = false
				await discard()
			}
			await warmPlaces(api, old)
			return
		}
		if (draft.stamp !== stamp(current.count) || head !== current.first) {
			started = now()
			finished = 0
			mapped = false
			total = current.count
			head = current.first
			draft = { ...blank(), stamp: stamp(total) }
			positions = []
			skipped = 0
			limit = 250
			await restore()
		}
		for (const facet of facets) {
			await yieldRead()
			try {
				draft[facet] = await api.directory(facet, check)
			} catch (e) {
				check()
				error = classify(e)
				draft[facet] = old?.[facet] ?? draft[facet]
			}
		}
		// A top insertion is safe to splice only if both the join and the
		// far boundary still match. Otherwise rebuild behind the old reader.
		const delta = total - (old?.entries.length ?? 0)
		if (
			old &&
			!due &&
			delta > 0 &&
			delta <= 984 &&
			old.entries.length &&
			!draft.entries.length
		) {
			const join = Math.min(16, old.entries.length)
			const top = await read(api, 0, delta + join, false).catch((e) => {
				if (classify(e) === 'network') throw e
				error = classify(e)
				return []
			})
			const tail = top.length ? await read(api, total - 1, 1, true) : []
			if (
				top.length === delta + join &&
				top[0]?.id === head &&
				tail[0]?.id === old.entries.at(-1)?.id &&
				top.slice(delta).every((v, i) => v.id && v.id === old.entries[i]?.id)
			) {
				const people = new Map(draft.people.map((p) => [p.id, p]))
				draft.entries = top
					.slice(0, delta)
					.map((v, i) =>
						entry(
							{ ...v, people: v.people.map((p) => people.get(p.id) ?? p) },
							i,
						),
					)
					.concat(old.entries.map((v) => ({ ...v, offset: v.offset + delta })))
				draft.verified = old.verified
			}
		}
		if (draft.entries.length < total) {
			// A thin ordered map lets native filters resolve complete snapshots
			// before DSM has returned the much slower additional metadata.
			if (!good) {
				if (!positions.length) positions = draft.entries.slice()
				await fill(api, positions, true)
				const thin = await identity(api)
				if (thin.count !== total || thin.first !== head) {
					draft.stamp = ''
					mapped = false
					error = 'changed'
					throw Error()
				}
				mapped = true
			}
			limit = 250
			await checkpoint()
			await fill(api, draft.entries, false)
		}
		const after = await identity(api)
		if (after.count !== total || after.first !== head) {
			error = 'changed'
			mapped = false
			draft.stamp = ''
			throw Error()
		}
		draft.verified ??= now()
		await persist(main, draft)
		check()
		good = draft
		finished = now()
		mapped = false
		skipped = good.entries.filter((v) => !v.id).length
		draft = blank()
		positions = []
		await discard()
		await warmPlaces(api, good)
	}
	function schedule() {
		if (job || signal.aborted) return
		clearTimeout(timer)
		job = cycle()
			.then(
				() => {
					failures = 0
					next = 60000
				},
				(e) => {
					if (signal.aborted) return
					if (error !== 'storage' && error !== 'changed') error = classify(e)
					retries++
					next = Math.min(60000, 500 * 2 ** Math.min(failures++, 7))
				},
			)
			.finally(() => {
				job = undefined
				if (!signal.aborted) timer = setTimeout(schedule, next).unref()
			})
	}
	schedule()
	return {
		view: () => ({
			data: good ?? draft,
			complete: !!good,
			positions,
			total,
			ready: mapped,
			place: (id: number) => {
				const hit = owner === good ? memberships.get(id) : undefined
				if (!hit) {
					wanted = id
					schedule()
				}
				return hit
			},
		}),
		refresh: () => {
			schedule()
			return job
		},
		stop: async () => {
			controller.abort()
			clearTimeout(timer)
			await job
		},
		status: () => ({
			total,
			indexed: draft.stamp ? draft.entries.length : (good?.entries.length ?? 0),
			positions: positions.length,
			complete: !!good,
			placesReady: memberships.size,
			placesTotal: missing.length,
			skipped,
			retries,
			pages,
			pageSize: limit,
			lastMs,
			elapsedMs: (finished || now()) - started,
			lastError: error,
		}),
	}
}
