import { albumApi } from './album-api.ts'
import { opaque, type Binding } from './library.ts'
import { manage, type Journal, handle } from './albums.ts'

type Step =
	| 'pairing'
	| 'recipient'
	| 'source'
	| 'create'
	| 'listed'
	| 'sharing'
	| 'readable'
	| 'picture'
	| 'rename'
	| 'remove'
	| 'add'
	| 'delete'
	| 'preservation'
	| 'none'
export async function albumProbe(
	binding: Binding,
	api: ReturnType<typeof albumApi>,
	input: 'team' | 'incoming',
	recipient?: number,
	view?: (album: string, offset: number) => Promise<unknown>,
) {
	let step: Step = 'pairing'
	let failed: Step = 'none'
	let code: number | undefined
	let detail: Record<string, unknown> | undefined
	const report = {
		paired: false,
		source: false,
		listed: false,
		privateViewer: false,
		readable: false,
		picture: false,
		renamed: false,
		removed: false,
		added: false,
		deleted: false,
		originalPresent: false,
	}
	try {
		const journal: Journal = { created: {}, receipts: {} }
		const actor = 'a'.repeat(64)
		const request = async (input: object, client = api) =>
			manage(
				binding,
				client,
				{ kind: 'album', actor, until: Date.now() + 19000, request: input },
				journal,
				async () => {},
				recipient,
			)
		const source =
			input === 'team'
				? opaque('home.team.v1', binding.album, binding.share)
				: opaque('home.album.v1', binding.album, binding.share)
		const first = async (album: string) => {
			const data = await request({ action: 'search', album, offset: 0 })
			if (!('photos' in data) || !data.photos) throw Error()
			return data.photos[0]?.photo
		}
		await request({ action: 'catalog' })
		report.paired = true
		step = 'source'
		const photo = await first(source)
		if (!photo) throw Error()
		report.source = true
		const name = 'Album probe ' + crypto.randomUUID()
		const me = await api.me()
		const prior = await api.albums(false)
		if (!me) throw Error()
		let created: number | undefined
		let made = ''
		const create = api.create
		// Static names, counts and types only. Never an identifier or a value.
		const describe = async (id: number, album: string) => {
			const incoming = await api.albums(true)
			const owned = (await api.albums(false)).filter((a) => a.id === id)
			return {
				incoming: incoming.filter((a) => a.id === id).length,
				owned: owned.length,
				count: owned[0]?.item_count,
				matching: [...incoming, ...owned].filter((a) => handle(a) === album)
					.length,
				...(owned[0] && (await api.shapes(id, owned[0].passphrase))),
			}
		}
		const probeApi = {
			...api,
			create: async (...args: Parameters<typeof create>) => {
				const a = await create(...args)
				if (
					a &&
					Number.isSafeInteger(a.id) &&
					a.id > 0 &&
					!prior.some((old) => old.id === a.id)
				)
					created = a.id
				return a
			},
		}
		try {
			step = 'create'
			const result = await request(
				{
					action: 'create',
					key: crypto.randomUUID(),
					name,
					photos: [photo],
				},
				probeApi,
			)
			if ('reason' in result && result.reason === 'recipient')
				step = 'recipient'
			if (!created) throw Error()
			step = 'listed'
			report.listed =
				!!created &&
				(await api.albums(false)).some(
					(a) =>
						a.id === created && a.owner_user_id === me && a.item_count === 1,
				)
			if (!report.listed) throw Error()
			step = 'sharing'
			if (!('album' in result) || !result.album || result.state !== 'confirmed')
				throw Error()
			report.privateViewer = true
			const album = result.album
			made = album
			step = 'readable'
			const member = await first(album)
			if (!member) throw Error()
			report.readable = true
			step = 'picture'
			report.picture = !!(await view?.(album, 0))
			if (!report.picture) throw Error()
			detail = await describe(created, album).catch(() => undefined)
			const change = async (data: object) => {
				const value = await request({
					...data,
					album,
					key: crypto.randomUUID(),
				})
				if (!('state' in value) || value.state !== 'confirmed') throw Error()
				return true
			}
			step = 'rename'
			report.renamed = await change({
				action: 'rename',
				name: name + ' edited',
			})
			step = 'remove'
			report.removed = await change({ action: 'remove', photos: [member] })
			step = 'add'
			report.added = await change({ action: 'add', photos: [photo] })
		} catch (error) {
			failed = step
			// Timeouts and aborts have their own `code`, which isn't DSM's.
			code = (error as { dsm?: number }).dsm ?? api.code()
			if (created && (step === 'readable' || step === 'picture'))
				// Cleanup below must run even when this extra reading fails.
				detail = await describe(created, made).catch(() => undefined)
		}
		try {
			step = 'delete'
			const current = (await api.albums(false)).find(
				(a) =>
					a.id === created &&
					a.type === 'normal' &&
					a.owner_user_id === me &&
					(a.name === name || a.name === name + ' edited'),
			)
			if (
				current &&
				created &&
				(await api.me()) === me &&
				(!report.privateViewer || journal.created[handle(current)])
			) {
				await api.delete(created)
				report.deleted = !(await api.albums(false)).some(
					(a) => a.id === created,
				)
			}
			if (!report.deleted) throw Error()
		} catch {
			if (failed === 'none') failed = step
		}
		step = 'preservation'
		const priorHash = photo.split('.')[2]
		const check = await request({ action: 'search', album: source, offset: 0 })
		report.originalPresent = !!(
			'photos' in check &&
			check.photos?.some((p) => p.photo.split('.')[2] === priorHash)
		)
		if (!report.originalPresent) throw Error()
	} catch {
		if (failed === 'none') failed = step
	}
	return {
		...report,
		failed,
		...(code !== undefined && { code }),
		...(detail && { detail }),
	}
}
