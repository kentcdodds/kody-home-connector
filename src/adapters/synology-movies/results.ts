import { randomBytes } from 'node:crypto'
import {
	mkdir,
	readFile,
	writeFile,
	rename,
	rm,
	readdir,
	stat,
} from 'node:fs/promises'
import { z } from 'zod'
import { encryptSecret, decryptSecret } from '../../storage/encrypted-secret.ts'
import { opaque } from './library.ts'
import type { AlbumRow } from './album-api.ts'
import {
	sharedIndex,
	normalize,
	type API,
	type Index,
	type Entry,
} from './shared-index.ts'

const handle = z.string().regex(/^[a-f0-9]{64}$/)
const label = z
	.string()
	.trim()
	.min(1)
	.max(120)
	.regex(/^[^<>\p{C}]+$/u)
export const lookup = z.strictObject({
	action: z.literal('lookup'),
	today: z.iso.date().optional(),
	op: z.enum(['start', 'suggest', 'open', 'days', 'resolve']),
	album: handle.optional(),
	text: label.optional(),
	person: handle.optional(),
	place: handle.optional(),
	subject: handle.optional(),
	from: z.iso.date().optional(),
	to: z.iso.date().optional(),
	kind: z.enum(['photo', 'video']).optional(),
	onThisDay: z.literal(true).optional(),
	month: z
		.string()
		.regex(/^\d{4}-(0[1-9]|1[012])$/)
		.optional(),
	offset: z.number().int().min(0).max(999999).optional(),
	limit: z.number().int().min(1).max(1000).optional(),
})
type Lookup = z.infer<typeof lookup>
type Snapshot = {
	album: string
	name: string
	count: number
	rows: [number, number, string, boolean][]
}
const virtual = (key: string) => /^f1ad0001[a-f0-9]{56}$/.test(key)
const named = (s: string) =>
	label.safeParse(s).success &&
	!/^(?:unknown|unnamed|person|face)(?:[ #_-]*\d+)?$/i.test(s)
const monthNames =
	'january february march april may june july august september october november december'.split(
		' ',
	)
function parse(r: Lookup) {
	let text = normalize(r.text ?? '')
	const iso = text.match(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/)?.[0]
	if (iso) text = text.replace(iso, ' ')
	const year = text.match(/\b(?:19|20)\d{2}\b/)?.[0]
	const video = /\b(?:videos?|movies?)\b/.test(text)
	text = text.replace(/\b(?:videos?|movies?)\b/g, ' ').replace(year ?? '', ' ')
	const words = text.split(/\s+/).filter(Boolean)
	const month = monthNames.findIndex((m) =>
		words.some((w) => w === m || w === m.slice(0, 3)),
	)
	const christmas = words.includes('christmas')
	const date =
		month >= 0
			? words.find((w) => /^(?:[1-9]|[12]\d|3[01])$/.test(w))
			: undefined
	const rest = words
		.filter(
			(w) =>
				w !== 'christmas' &&
				w !== date &&
				w !== monthNames[month] &&
				w !== monthNames[month]?.slice(0, 3),
		)
		.join(' ')
	return {
		iso,
		date: date?.padStart(2, '0'),
		year,
		video,
		month: christmas
			? '12'
			: month < 0
				? ''
				: String(month + 1).padStart(2, '0'),
		christmas,
		rest,
	}
}
function days(rows: { day: string; offset: number }[], month: string) {
	const days: { day: string; offset: number; count: number }[] = []
	let direction = 0,
		previous = ''
	for (const { day, offset } of rows) {
		if (!day) continue
		if (previous && previous !== day) {
			const next = day > previous ? 1 : -1
			if (direction && direction !== next) return { days: [] }
			direction = next
		}
		previous = day
		if (day.slice(0, 7) !== month) continue
		const last = days.at(-1)
		if (last?.day === day) last.count++
		else days.push({ day, offset, count: 1 })
	}
	return { days }
}
export function resultStore(path: string, sharedSecret: string) {
	const root = path + '.find'
	const memory = new Map<string, Snapshot>()
	const indexes = new Map<string, Index>()
	let work: Promise<void> | undefined
	let generation = 0
	let service: ReturnType<typeof sharedIndex> | undefined
	let shared = ''
	async function stop() {
		const old = service
		service = undefined
		await old?.stop()
	}
	async function begin(
		team: string,
		connect: (signal: AbortSignal) => Promise<API>,
		busy = () => false,
		now = Date.now,
	) {
		await stop()
		shared = team
		const epoch = generation
		service = sharedIndex(
			team,
			connect,
			(key, data) => save(key, data, epoch),
			load,
			(key) => rm(root + '/' + key, { force: true }),
			busy,
			now,
		)
		return service
	}
	async function save(key: string, data: unknown, epoch: number) {
		if (epoch !== generation) throw Error()
		await mkdir(root, { recursive: true, mode: 0o700 })
		const file = root + '/' + key
		const value = encryptSecret({
			value: JSON.stringify(data),
			sharedSecret,
			missingSecretMessage: 'Unavailable',
		})
		await writeFile(file + '.new', value, { mode: 0o600 })
		if (epoch !== generation) throw Error()
		await rename(file + '.new', file)
	}
	async function load<T>(key: string): Promise<T | undefined> {
		if (
			!/^(?:(?:index-|progress-|places-)?[a-f0-9]{64}|part-[a-f0-9]{64}-[0-9]+)$/.test(
				key,
			)
		)
			throw Error()
		try {
			const raw = await readFile(root + '/' + key, 'utf8')
			if (!raw.startsWith('enc:v1:')) return
			return JSON.parse(decryptSecret(raw, sharedSecret) ?? 'null') ?? undefined
		} catch {
			return
		}
	}
	async function get(key: string) {
		if (!virtual(key)) return
		const value = memory.get(key) ?? (await load<Snapshot>(key))
		if (value) {
			let retained = value.rows.length
			for (const [cached, old] of memory)
				if (cached !== key) retained += old.rows.length
			while (memory.size && (memory.size >= 16 || retained > 150000)) {
				const oldest = memory.keys().next().value!
				retained -= memory.get(oldest)!.rows.length
				memory.delete(oldest)
			}
			memory.set(key, value)
		}
		return value
	}
	async function clear() {
		generation++
		await stop()
		indexes.clear()
		memory.clear()
		await rm(root, { recursive: true, force: true })
	}
	async function search(
		r: Lookup,
		team: string,
		source: (album: string) => AlbumRow | undefined,
		owned: (row: AlbumRow) => boolean,
		api: API,
		fresh: () => void,
	) {
		const epoch = generation
		const key = r.album ?? team
		const snapshot = await get(key)
		if (virtual(key) && !snapshot) return { missing: true }
		const album = snapshot?.album ?? key
		const row = source(album)
		if (row && row.item_count > 1000000) throw Error()
		const view = !row && shared === team ? service?.view() : undefined
		if (!row && !view && !snapshot) throw Error()
		const total = row
			? row.item_count
			: snapshot
				? await api.count()
				: view!.complete
					? view!.data.entries.length
					: view!.total
		const offset = r.offset ?? 0
		if (snapshot) {
			const { rows, name } = snapshot
			if (r.op === 'days')
				return days(
					rows.map((v, offset) => ({ day: v[2], offset })),
					r.month!,
				)
			if (r.op !== 'resolve') throw Error()
			const shift = row ? 0 : total - snapshot.count
			const part = rows.slice(offset, offset + (r.limit ?? 1))
			if (
				part.some(
					([position]) => position + shift < 0 || position + shift >= total,
				)
			)
				return { missing: true }
			return {
				album,
				name,
				count: rows.length,
				positions: part.map(([i, id, day, video]) => ({
					offset: i + shift,
					hash: opaque('home.position.v1', id, album),
					day,
					video,
				})),
			}
		}
		if (r.op === 'resolve') throw Error()
		const stamp = JSON.stringify([
			2,
			total,
			row?.create_time,
			row?.update_time,
			row?.modify_time,
		])
		let data: Index
		if (view) data = view.data
		else {
			let index = indexes.get(album) ?? (await load<Index>('index-' + album))
			if (!index || index.stamp !== stamp) {
				index = {
					stamp,
					entries: [],
					concepts: [],
					places: [],
					tags: [],
					people: [],
				}
			}
			indexes.delete(album)
			let retained = total
			for (const saved of indexes.values()) retained += saved.entries.length
			while (indexes.size && (indexes.size >= 8 || retained > 150000)) {
				const oldest = indexes.keys().next().value!
				retained -= indexes.get(oldest)!.entries.length
				indexes.delete(oldest)
			}
			indexes.set(album, index)
			data = index
			let firstPage: () => void = () => {}
			const ready = new Promise<void>((resolve) => {
				firstPage = resolve
			})
			async function fill() {
				while (data.entries.length < total) {
					if (epoch !== generation) throw Error()
					fresh()
					const start = data.entries.length
					const batch = await api.rows(
						row,
						!!row && owned(row),
						start,
						Math.min(1000, total - start),
					)
					if (!batch.length || data.entries.length + batch.length > total)
						throw Error()
					for (const v of batch) {
						const day =
							v.time && v.time >= -2208988800 && v.time < 4102444800
								? new Date(v.time * 1000).toISOString().slice(0, 10)
								: ''
						data.entries.push({
							...v,

							day,
							offset: data.entries.length,
						})
					}
					firstPage()
					// Yield between pages so playback and still leases keep their own deadlines.
					await new Promise((resolve) => setImmediate(resolve))
				}
				await save('index-' + album, data, epoch)
			}
			if (data.entries.length < total) {
				if (work) await work.catch(() => {})
				fresh()
				if (data.entries.length < total) {
					work = fill().finally(() => {
						work = undefined
					})
					if (r.op === 'start') {
						// Do not hold the first screen behind the entire index. A subsequent
						// open joins the in-flight work. A new grant resumes an interrupted scan.
						let timer: ReturnType<typeof setTimeout> | undefined
						try {
							await Promise.race([
								work,
								ready.then(
									() =>
										new Promise<void>((resolve) => {
											timer = setTimeout(resolve, 500)
										}),
								),
							])
						} finally {
							clearTimeout(timer)
						}
					} else await work
				}
			}
		}
		fresh()
		const partial = view && !view.complete
		const pending = { pending: true }
		if (r.op === 'days') {
			if (partial && !view.ready) return pending
			return days(partial ? view.positions : data.entries, r.month!)
		}
		const anniversary = (r.today ?? new Date().toISOString()).slice(5, 10)
		const q = parse(r)
		type Group = 'person' | 'place' | 'subject' | 'year'
		type Choice = {
			id: string
			name: string
			count: number
			cover?: { album: string; offset: number }
			native?: { facet: 'concepts' | 'tags' | 'people' | 'places'; id: number }
		}
		const groups: Record<Group, Map<string, Choice>> = {
			person: new Map(),
			place: new Map(),
			subject: new Map(),
			year: new Map(),
		}
		const keys = new Map<string, string>()
		function token(group: Group, value: string) {
			const k = group + '/' + value
			if (!keys.has(k))
				keys.set(
					k,
					group === 'year' ? value : opaque('home.facet.' + album, 0, k),
				)
			return keys.get(k)!
		}
		function add(group: Group, value: string, name: string, v: Entry) {
			if (!name) return
			const id = token(group, value),
				map = groups[group]
			const prev = map.get(id)
			if (prev) prev.count++
			else if (named(name))
				map.set(id, { id, name, count: 1, cover: { album, offset: v.offset } })
		}
		let videos = 0,
			videoAt = 0,
			onThisDay = 0,
			dayAt = 0
		for (const v of data.entries) {
			if (v.day) add('year', v.day.slice(0, 4), v.day.slice(0, 4), v)
			if (v.place) add('place', v.place, v.place, v)
			for (const p of v.people) add('person', String(p.id), p.name, v)
			for (const t of v.tags) add('subject', 'tag' + t.id, t.name, v)
			if (v.type === 'video' && !videos++) videoAt = v.offset
			if (v.day.slice(5) === anniversary && !onThisDay++) dayAt = v.offset
		}
		const localities = new Map(
			[...groups.place.values()].map((p) => [normalize(p.name), p]),
		)
		const aliases = new Map<string, Choice>()
		for (const facet of ['people', 'places', 'tags', 'concepts'] as const)
			for (const v of data[facet] ?? []) {
				if (!named(v.name)) continue

				const group =
					facet === 'people'
						? 'person'
						: facet === 'places'
							? 'place'
							: 'subject'
				const id = token(
					group,
					(facet === 'people' ? '' : facet === 'tags' ? 'tag' : 'concept') +
						v.id,
				)
				const local =
					facet === 'places'
						? localities.get(normalize(v.name))
						: groups[group].get(id)
				if (local && facet === 'places') aliases.set(id, local)
				if (local && partial) local.native = { facet, id: v.id }
				if (local && v.count && data.entries.length < total)
					local.count = v.count
				if (!local && v.count !== 0)
					groups[group].set(id, {
						id,
						name: v.name,
						count: v.count ?? 0,
						native: { facet, id: v.id },
					})
			}
		function sorted(group: Group) {
			return [...groups[group].values()].sort((a, b) =>
				group === 'year'
					? b.name.localeCompare(a.name)
					: b.count - a.count || a.name.localeCompare(b.name),
			)
		}
		const clean = ({ id, name, count, cover }: Choice) => ({
			id,
			name,
			count,
			cover,
		})
		if (r.op === 'start') {
			const list = (g: Group) =>
				groups[g].size
					? sorted(g)
							.slice(0, g === 'year' ? 200 : 120)
							.map(clean)
					: undefined
			return {
				pending: partial || data.entries.length < total || undefined,
				people: list('person'),
				places: list('place'),
				subjects: list('subject'),
				years: list('year'),
				videos: videos
					? { count: videos, cover: { album, offset: videoAt } }
					: undefined,
				onThisDay: onThisDay
					? { count: onThisDay, cover: { album, offset: dayAt } }
					: undefined,
			}
		}
		if (r.op === 'suggest') {
			const text = normalize(r.text ?? '')
			const suggestions = (
				['person', 'place', 'subject', 'year'] as const
			).flatMap((type) =>
				sorted(type)
					.filter((c) => normalize(c.name).includes(text))
					.slice(0, 4)
					.map((c) => ({
						type,
						name: c.name,
						count: c.count,
						cover: c.cover,
						filter:
							type === 'year'
								? { album, from: c.name + '-01-01', to: c.name + '-12-31' }
								: { album, [type]: c.id },
					})),
			)
			const extra = []
			if (q.month || q.year || q.video || q.iso) {
				const first = data.entries.find(
					(v) =>
						(!q.month || v.day.slice(5, 7) === q.month) &&
						(!q.year || v.day.startsWith(q.year)) &&
						(!q.video || v.type === 'video') &&
						(!q.iso || v.day === q.iso) &&
						(!q.date || v.day.slice(8) === q.date),
				)
				if (first)
					extra.push({
						type: q.video ? 'video' : q.month ? 'month' : 'text',
						name: r.text,
						cover: { album, offset: first.offset },
						filter: { album, text: r.text },
					})
			}
			return {
				suggestions: [...extra, ...suggestions].slice(0, 10),
				...(partial && pending),
			}
		}
		let rest = q.rest
		const select: Partial<Record<Group, Choice>> = {}
		for (const group of ['person', 'place', 'subject'] as const) {
			const match = r[group]
				? (groups[group].get(r[group]) ?? aliases.get(r[group]))
				: sorted(group)
						.sort((a, b) => b.name.length - a.name.length)
						.find(
							(c) =>
								rest &&
								(' ' + rest + ' ').includes(' ' + normalize(c.name) + ' '),
						)
			if (r[group] && !match) {
				if (partial) return pending
				throw Error()
			}
			if (match) {
				select[group] = match
				rest = rest.replace(normalize(match.name), '').trim()
			}
		}
		const matches: Set<number>[] = []
		if (partial && !view.ready) return pending
		if (partial) {
			const filters = Object.values(select)
			if (filters.some((c) => !c.native)) return pending
			const from = r.from ?? q.iso ?? (q.year ? q.year + '-01-01' : undefined)
			const to = r.to ?? q.iso ?? (q.year ? q.year + '-12-31' : undefined)
			if (filters.length || from || to) {
				try {
					matches.push(
						await api.matches(
							{
								facets: filters.map((c) => c.native!),
								from: from ? Date.parse(from) / 1000 : undefined,
								to: to ? Date.parse(to) / 1000 + 86399 : undefined,
							},
							fresh,
						),
					)
				} catch {
					fresh()
					return pending
				}
			}
		} else {
			for (const c of Object.values(select))
				if (c.native?.facet === 'places' && view) {
					const ids = view.place(c.native.id)
					if (!ids) return pending
					matches.push(ids)
				} else if (c.native) matches.push(await api.matches(c.native, fresh))
		}
		if (rest && !row) matches.push(await api.matches({ text: rest }, fresh))
		const pool = partial ? view.positions : data.entries
		if (partial && matches.length) {
			const ids = new Set(pool.map((v) => v.id))
			if (matches.some((set) => [...set].some((id) => !ids.has(id))))
				return pending
		}
		const rows = pool
			.filter(
				(v) =>
					!!v.id &&
					(!q.iso || v.day === q.iso) &&
					(!q.date || v.day.slice(8) === q.date) &&
					(!q.year || v.day.startsWith(q.year)) &&
					(!q.month || v.day.slice(5, 7) === q.month) &&
					(!q.christmas || v.day.slice(8) === '25') &&
					(!r.from || v.day >= r.from) &&
					(!r.to || (!!v.day && v.day <= r.to)) &&
					(!r.onThisDay || v.day.slice(5) === anniversary) &&
					(!(q.video || r.kind === 'video') || v.type === 'video') &&
					(r.kind !== 'photo' || v.type !== 'video') &&
					(!select.person ||
						select.person.native ||
						v.people.some(
							(p) => token('person', String(p.id)) === select.person!.id,
						)) &&
					(!select.place ||
						select.place.native ||
						(!!v.place && token('place', v.place) === select.place.id)) &&
					(!select.subject ||
						select.subject.native ||
						v.tags.some(
							(t) => token('subject', 'tag' + t.id) === select.subject!.id,
						)) &&
					(!rest ||
						!row ||
						rest
							.split(/\s+/)
							.every((w) =>
								normalize(
									[
										v.place,
										...v.people.map((p) => p.name),
										...v.tags.map((t) => t.name),
									].join(' '),
								).includes(w),
							)) &&
					matches.every((ids) => ids.has(v.id)),
			)
			.sort((a, b) => b.time - a.time || a.offset - b.offset)
		const name =
			(
				r.text ??
				[
					...Object.values(select).map((c) => c.name),
					r.from,
					r.to,
					r.onThisDay ? 'On this day' : '',
					r.kind === 'video' ? 'Videos' : '',
				]
					.filter(Boolean)
					.join(' · ')
			).slice(0, 120) || 'Photos'
		const id = 'f1ad0001' + randomBytes(28).toString('hex')
		fresh()
		if (rows.length) {
			const result: Snapshot = {
				album,
				count: total,
				name,
				rows: rows.map((v) => [v.offset, v.id, v.day, v.type === 'video']),
			}
			await save(id, result, epoch)
			const files = (await readdir(root)).filter(virtual)
			if (files.length > 256) {
				const times = await Promise.all(
					files.map(async (key) => ({
						key,
						time: (await stat(root + '/' + key)).mtimeMs,
					})),
				)
				for (const { key } of times
					.sort((a, b) => a.time - b.time)
					.slice(0, -256)) {
					memory.delete(key)
					await rm(root + '/' + key, { force: true })
				}
			}
		}
		return { id, name, count: rows.length }
	}
	return { search, get, clear, begin, stop, status: () => service?.status() }
}
