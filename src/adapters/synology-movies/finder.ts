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
			person: z.array(row).nullish(),
			tag: z.array(row).nullish(),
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
		const ids = new Map<Facet, number>()
		for (const key of Object.keys(filters) as Facet[]) {
			const rows = await sample(key, key)
			const parsed = rows?.map((v) => row.safeParse(v).data ?? {})
			if (parsed) facets[key]!.usable = parsed.flatMap(choice).length
			const first = parsed?.map((v) => v.id).find(Boolean)
			if (first) ids.set(key, first)
		}
		const sort = { sort_by: 'takentime', sort_direction: 'desc' }
		const baseline = await sample('items', 'items', sort)
		await sample('keyword', 'keyword', { keyword: 'photo' })
		for (const [key, value] of ids) {
			const name = key + 'Filter'
			const rows = await sample(name, 'items', {
				...sort,
				[filters[key]]: value,
			})
			if (rows && baseline)
				facets[name]!.matching = rows.filter((v, i) => {
					const n = item.safeParse(v).data?.id
					return n && n === item.safeParse(baseline[i]).data?.id
				}).length
		}
		for (const field of ['address', 'person', 'tag']) {
			for (const key of ['items', 'share'] as const) {
				const name = key === 'items' ? field : 'share_' + field
				const rows = await sample(name, key, {
					...(key === 'share' ? { passphrase } : {}),
					additional: [field],
				})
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
	return { read, probe }
}
