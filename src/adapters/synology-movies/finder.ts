import { z } from 'zod'
import type { AlbumRow } from './album-api.ts'
import { captionPlace } from './caption-place.ts'

const apis = {
	people: 'Team.Browse.Person',
	places: 'Team.Browse.Geocoding',
	concepts: 'Team.Browse.Concept',
	tags: 'Team.Browse.GeneralTag',
	items: 'Team.Browse.Item',
	keyword: 'Team.Search.Search',
	share: '.Browse.Item',
} as const
const filters = {
	people: 'person_id',
	places: 'geocoding_id',
	concepts: 'concept_id',
	tags: 'general_tag_id',
}
type Facet = keyof typeof filters
type Api = keyof typeof apis
const id = z.number().int().positive()
const label = z
	.string()
	.trim()
	.min(1)
	.max(120)
	.regex(/^[^\p{C}]+$/u)
const facet = z.enum(['people', 'places', 'concepts', 'tags'])
export const findRequest = z.strictObject({
	action: z.literal('find'),
	album: z.string().regex(/^[a-f0-9]{64}$/),
	offset: z.number().int().min(0).max(999999),
	query: z.discriminatedUnion('type', [
		z.strictObject({ type: z.literal('facet'), facet }),
		z.strictObject({ type: z.literal('filter'), facet, id }),
		z.strictObject({ type: z.literal('keyword'), text: label }),
		z.strictObject({
			type: z.literal('items'),
			additional: z
				.array(z.enum(['person', 'tag', 'address']))
				.max(3)
				.optional(),
		}),
	]),
})
type Call = (
	api: string,
	method: string,
	fields: Record<string, unknown>,
	version: number,
) => Promise<unknown>
const row = z.object({
	id: id.optional(),
	name: z.string().optional(),
	item_count: z.number().int().nonnegative().optional(),
})
const item = z.object({
	id,
	type: z.string(),
	time: z.number().optional(),
	additional: z
		.object({
			address: z
				.object({
					city: label.nullish(),
					town: label.nullish(),
					village: label.nullish(),
					county: label.nullish(),
					state: label.nullish(),
					country: label.nullish(),
				})
				.nullish()
				.catch(undefined),
			person: z
				.array(
					z.union([
						id.transform((id) => ({ id, name: '' })),
						z
							.object({
								id: id.optional(),
								person_id: id.optional(),
								name: z.string().nullish(),
							})
							.transform((p) => ({
								id: p.person_id ?? p.id,
								name: p.name ?? '',
							})),
					]),
				)
				.nullish()
				.catch(undefined),
			tag: z.array(row).nullish().catch(undefined),
		})
		.nullish(),
})
function choice(value: z.infer<typeof row>) {
	const name = label.safeParse(value.name)
	return value.id && name.success
		? [{ id: value.id, name: name.data, count: value.item_count }]
		: []
}
type Status = {
	available: boolean
	version?: number
	count?: number
	matching?: number
	usable?: number
	inRange?: number
	samePerson?: number
	code?: number
}
export function finder(
	call: Call,
	reset: () => void,
	code: () => number | undefined,
) {
	async function discover() {
		const info = z.record(z.string(), z.unknown()).parse(
			await call(
				'SYNO.API.Info',
				'query',
				{
					query: Object.values(apis)
						.map((a) => 'SYNO.Foto' + a)
						.join(','),
				},
				1,
			),
		)
		return (key: Api) =>
			z.object({ maxVersion: id }).safeParse(info['SYNO.Foto' + apis[key]]).data
				?.maxVersion
	}
	async function page(
		key: Api,
		version: number,
		offset: number,
		limit: number,
		fields: Record<string, unknown>,
	) {
		const result = await call(
			apis[key],
			key === 'keyword' ? 'list_item' : 'list',
			{ offset, limit, ...fields },
			version,
		)
		return z.object({ list: z.array(z.unknown()).max(limit) }).parse(result)
			.list
	}
	async function read(
		{ query: q, offset }: z.infer<typeof findRequest>,
		source: AlbumRow | undefined,
		owned: boolean,
		fresh: () => void,
	) {
		if (source && q.type !== 'items') throw Error()
		const key = source
			? 'share'
			: q.type === 'facet'
				? q.facet
				: q.type === 'keyword'
					? 'keyword'
					: 'items'
		const version = await discover().then(
			(get) => get(key),
			() => undefined,
		)
		if (!version) return { available: false }
		fresh()
		const fields = source
			? owned
				? { album_id: source.id }
				: { passphrase: source.passphrase }
			: { sort_by: 'takentime', sort_direction: 'desc' }
		const list = await page(
			key,
			version,
			offset,
			256,
			q.type === 'facet'
				? {}
				: q.type === 'keyword'
					? { keyword: q.text }
					: q.type === 'filter'
						? { ...fields, [filters[q.facet]]: q.id }
						: { ...fields, additional: q.additional ?? [] },
		).catch(() => undefined)
		if (!list) return { available: false }
		fresh()
		const next = list.length === 256 ? offset + 256 : 0
		if (q.type === 'facet')
			return {
				available: true,
				next,
				choices: list.flatMap((v) => choice(row.safeParse(v).data ?? {})),
			}
		return {
			available: true,
			next,
			items: list.map((v) => {
				const { id, type, time, additional: a } = item.parse(v)
				return {
					id,
					type,
					time,
					people: a?.person?.flatMap(choice),
					tags: a?.tag?.flatMap(choice),
					place: a?.address
						? captionPlace({
								address: Object.fromEntries(
									Object.entries(a.address).filter(([, value]) => value),
								),
							})
						: undefined,
				}
			}),
		}
	}
	// Never spread DSM results into diagnostics. Counts describe one bounded sample.
	async function probe(signal: AbortSignal, passphrase: string) {
		const facets: Record<string, Status> = {}
		reset()
		const version = await discover().catch(() => undefined)
		if (!version)
			return { facets: { discovery: { available: false, code: code() } } }
		async function sample(
			name: string,
			key: Api,
			fields: Record<string, unknown> = {},
		) {
			if (signal.aborted) return
			reset()
			const v = version!(key)
			const status: Status = (facets[name] = { available: false, version: v })
			if (!v) return
			try {
				const rows = await page(key, v, 0, 16, fields)
				status.available = true
				status.count = rows.length
				return rows
			} catch {
				status.code = code()
				return
			}
		}
		let second: number | undefined, personName: string | undefined
		const ids = new Map<Facet, number>()
		for (const key of Object.keys(filters) as Facet[]) {
			const rows = await sample(key, key)
			const parsed = rows?.map((v) => row.safeParse(v).data ?? {})
			if (parsed) facets[key]!.usable = parsed.flatMap(choice).length
			const first = parsed?.map((v) => v.id).find(Boolean)
			if (key === 'places')
				second = parsed?.find((r) => r.id && r.id !== first)?.id
			if (key === 'people') personName = parsed?.flatMap(choice)[0]?.name
			if (first) ids.set(key, first)
		}
		const sort = { sort_by: 'takentime', sort_direction: 'desc' }
		const baseline = await sample('items', 'items', sort)
		await sample('keyword', 'keyword', { keyword: 'photo' })
		if (personName)
			await sample('personKeyword', 'keyword', { keyword: personName })
		let firstPlace: unknown[] | undefined, firstPerson: unknown[] | undefined
		for (const [key, value] of ids) {
			const name = key + 'Filter'
			const rows = await sample(name, 'items', {
				...sort,
				[filters[key]]: value,
			})
			if (key === 'places') firstPlace = rows
			if (key === 'people') firstPerson = rows
			if (rows && baseline)
				facets[name]!.matching = rows.filter((v, i) => {
					const n = item.safeParse(v).data?.id
					return n && n === item.safeParse(baseline[i]).data?.id
				}).length
		}
		const person_id = ids.get('people'),
			geocoding_id = ids.get('places')
		async function compare(
			name: string,
			fields: Record<string, unknown>,
			against: unknown[] | undefined,
		) {
			const rows = await sample(name, 'items', { ...sort, ...fields })
			if (rows && against)
				facets[name]!.matching = rows.filter((r, i) => {
					const n = row.safeParse(r).data?.id
					return n && n === row.safeParse(against[i]).data?.id
				}).length
			if (name === 'personPlace' && rows && firstPerson)
				facets[name]!.samePerson = rows.filter((r, i) => {
					const n = row.safeParse(r).data?.id
					return n && n === row.safeParse(firstPerson?.[i]).data?.id
				}).length
			return rows
		}
		if (second)
			await compare('secondPlace', { geocoding_id: second }, firstPlace)
		if (person_id && geocoding_id)
			await compare('personPlace', { person_id, geocoding_id }, firstPlace)
		if (person_id) {
			const end_time = Math.floor(Date.now() / 1000) - 31536000
			const timed = await compare(
				'personTime',
				{ person_id, start_time: end_time - 31536000, end_time },
				firstPerson,
			)
			if (timed)
				facets.personTime!.inRange = timed.filter((v) => {
					const time = item.safeParse(v).data?.time
					return time && time >= end_time - 31536000 && time <= end_time
				}).length
			const v = version('items')
			if (v && !signal.aborted) {
				reset()
				try {
					const { count } = z
						.object({ count: z.number().int().nonnegative() })
						.parse(await call(apis.items, 'count', { person_id }, v))
					facets.personCount = { available: true, version: v, count }
				} catch {
					facets.personCount = { available: false, version: v, code: code() }
				}
			}
		}
		await sample('combinedMetadata', 'items', {
			additional: ['address', 'person', 'tag'],
		})
		for (const field of ['address', 'person', 'tag']) {
			for (const key of ['items', 'share'] as const) {
				const name = key === 'items' ? field : 'share_' + field
				const rows = await sample(name, key, {
					...(key === 'share' ? { passphrase } : {}),
					additional: [field],
				})
				if (rows && (field === 'person' || field === 'tag'))
					facets[name]!.usable = rows.filter((v) =>
						item
							.safeParse(v)
							.data?.additional?.[field]?.some((p) => p.id && p.name),
					).length
				if (rows)
					facets[name]!.count = rows.filter((v) => {
						const value = (v as { additional?: Record<string, unknown> } | null)
							?.additional?.[field]
						return Array.isArray(value) ? value.length > 0 : !!value
					}).length
			}
		}
		return { facets }
	}
	async function index() {
		let versions: ReturnType<typeof discover> | undefined
		const version = async (key: Api) => (await (versions ??= discover()))(key)
		return {
			async count() {
				const result = await call(
					apis.items,
					'count',
					{},
					(await version('items')) ?? 1,
				)
				return z
					.object({ count: z.number().int().min(0).max(1000000) })
					.parse(result).count
			},
			async directory(key: Facet, fresh: () => void) {
				const v = await version(key)
				if (!v) return []
				const result = []
				for (let offset = 0; offset < 10000; offset += 1000) {
					fresh()
					const rows = await page(key, v, offset, 1000, {})
					result.push(
						...rows.flatMap((v) => choice(row.safeParse(v).data ?? {})),
					)
					if (rows.length < 1000) break
				}
				return result
			},
			async rows(
				source: AlbumRow | undefined,
				owned: boolean,
				offset: number,
				limit: number,
				light = false,
				end?: number,
			) {
				const key = source ? 'share' : 'items'
				const v = await version(key)
				if (!v) throw Error()
				const scope = source
					? owned
						? { album_id: source.id }
						: { passphrase: source.passphrase }
					: { sort_by: 'takentime', sort_direction: 'desc' }
				const rows = await page(key, v, offset, limit, {
					...scope,
					...(end !== undefined && { end_time: end }),
					...(!light && { additional: ['person', 'address', 'tag'] }),
				})
				return rows.map((r) => {
					const parsed = item.safeParse(r)
					if (!parsed.success && source) throw Error()
					// Keep a tombstone so later positions never shift.
					const {
						id,
						type,
						time,
						additional: a,
					} = parsed.data ?? { id: 0, type: '', time: 0, additional: undefined }
					const address = a?.address
					return {
						id,
						type,
						time: time ?? 0,
						people:
							a?.person?.flatMap((p) =>
								p.id
									? [
											{
												id: p.id,
												name: p.name,
												count: undefined as number | undefined,
											},
										]
									: [],
							) ?? [],
						tags: a?.tag?.flatMap(choice) ?? [],
						place: address
							? captionPlace({
									address: Object.fromEntries(
										Object.entries(address).filter(([, v]) => v),
									),
								})
							: null,
					}
				})
			},
			async matches(
				query:
					| { text: string }
					| { facet: Facet; id: number }
					| {
							facets: { facet: Facet; id: number }[]
							from?: number
							to?: number
					  },
				fresh: () => void,
				yieldPage?: () => Promise<void>,
			) {
				const key = 'text' in query ? 'keyword' : 'items'
				const v = await version(key)
				if (!v) throw Error()
				const fields =
					'text' in query
						? { keyword: query.text }
						: 'facets' in query
							? {
									...Object.fromEntries(
										query.facets.map((f) => [filters[f.facet], f.id]),
									),
									...(query.from !== undefined && { start_time: query.from }),
									...(query.to !== undefined && { end_time: query.to }),
								}
							: { [filters[query.facet]]: query.id }
				const ids = new Set<number>()
				for (let offset = 0; offset < 100000; offset += 1000) {
					await yieldPage?.()
					fresh()
					const rows = await page(key, v, offset, 1000, fields)
					for (const r of rows) ids.add(id.parse(row.parse(r).id))
					if (rows.length < 1000) return ids
				}
				throw Error()
			},
		}
	}
	return { read, probe, index }
}
