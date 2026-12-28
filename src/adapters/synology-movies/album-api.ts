import type { Binding } from './library.ts'
import type { Geography } from './place.ts'

export type AlbumRow = {
	id: number
	name: string
	owner_user_id: number
	item_count: number
	type: string
	shared: boolean
	passphrase: string
	create_time: number
	additional?: {
		sharing_info?: {
			owner?: { name: string }
			privacy_type: string
			permission?: { id: number; db_id: number; type: string; role: string }[]
		}
	}
}
export type PhotoRow = {
	id: number
	type: string
	time: number
	additional?: Geography & { thumbnail?: { cache_key: string } }
}
type Reply = {
	list?: unknown[]
	album?: AlbumRow
	id?: number
	error_list?: unknown[]
	passphrase?: string
}

/** Browse.Item version 7 reports a photo with a short clip as `motion_photo`. */
export const isStill = (type: string) =>
	['photo', 'live', 'motion_photo'].includes(type)

export function dsmCode(reply: unknown) {
	const code = (reply as { error?: { code?: unknown } } | null)?.error?.code
	return Number.isSafeInteger(code) ? (code as number) : undefined
}

/** Every album, in pages. An endless or enormous list fails instead of truncating. */
export async function everyAlbum<T>(page: (offset: number) => Promise<T[]>) {
	const all: T[] = []
	for (let offset = 0; offset < 10000; offset += 1000) {
		const rows = await page(offset)
		all.push(...rows)
		if (rows.length < 1000) return all
	}
	throw Error()
}

// DSM form fields are JSON values. Keep this a closed set: no photo mutations.
export function albumApi(
	binding: Binding,
	signal: AbortSignal,
	transport = fetch,
) {
	// DSM's numeric error code only, for the operator probe.
	let code: number | undefined
	async function call(
		api: string,
		method: string,
		fields: Record<string, unknown>,
		version = 1,
	): Promise<Reply> {
		const body = new URLSearchParams({
			api: 'SYNO.Foto' + api,
			method,
			version: String(version),
		})
		for (const [key, value] of Object.entries(fields))
			body.set(key, JSON.stringify(value))
		const res = await transport('http://127.0.0.1:5000/webapi/entry.cgi', {
			method: 'POST',
			redirect: 'error',
			signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
			headers: { Cookie: 'id=' + binding.sid },
			body,
		})
		if (res.status !== 200 || res.redirected || !res.body) throw Error()
		let size = 0
		const chunks: Buffer[] = []
		const reader = res.body.getReader()
		for (;;) {
			const { done, value: bytes } = await reader.read()
			if (done) break
			if ((size += bytes.length) > 4000000) throw Error()
			chunks.push(Buffer.from(bytes))
		}
		const reply = JSON.parse(Buffer.concat(chunks).toString())
		const errors = reply.data?.error_list
		// Keep the last failure. Reads that follow it must not hide the cause.
		code = dsmCode(reply) ?? code
		if (
			reply.success !== true ||
			(errors !== undefined && (!Array.isArray(errors) || errors.length)) ||
			(['create', 'add_item'].includes(method) && !errors)
		)
			throw Error()
		return reply.data ?? {}
	}
	async function list<T>(reply: Promise<Reply>, max = 1000) {
		const rows = (await reply).list
		if (!Array.isArray(rows) || rows.length > max) throw Error()
		return rows as T[]
	}
	const album = '.Browse.Album',
		normal = '.Browse.NormalAlbum',
		share = '.Sharing.Passphrase'
	return {
		code: () => code,
		me: async () => (await call('.UserInfo', 'me', {})).id,
		albums: (incoming: boolean) =>
			everyAlbum((offset) =>
				list<AlbumRow>(
					call(
						album,
						'list',
						{
							category: incoming ? 'normal_share_with_me' : 'normal',
							additional: ['sharing_info'],
							offset,
							limit: 1000,
						},
						4,
					),
				),
			),
		users: () =>
			list<{ id: number; name: string; type: string }>(
				call('.Sharing.Misc', 'list_user_group', {
					team_space_sharable_list: false,
				}),
			),
		// DSM reads an owned album by its number and an incoming one by its share.
		items: (
			source: AlbumRow | undefined,
			offset: number,
			limit: number,
			owned = false,
		) =>
			list<PhotoRow>(
				call(
					source ? '.Browse.Item' : 'Team.Browse.Item',
					'list',
					{
						offset,
						limit,
						additional: ['thumbnail', 'address', 'gps'],
						...(source
							? owned
								? { album_id: source.id }
								: { passphrase: source.passphrase }
							: { sort_by: 'takentime', sort_direction: 'desc' }),
					},
					source && !owned ? 7 : 1,
				),
				limit,
			),
		// Every known way to ask for one album's first items, for the probe only.
		shapes: async (id: number, passphrase: string) => {
			const thumbnail = { additional: ['thumbnail'] }
			const out: Record<string, unknown> = {}
			for (const [name, version, fields] of [
				['number7', 7, { album_id: id, ...thumbnail }],
				['number1', 1, { album_id: id, ...thumbnail }],
				[
					'number7sorted',
					7,
					{
						album_id: id,
						sort_by: 'takentime',
						sort_direction: 'desc',
						...thumbnail,
					},
				],
				[
					'number7places',
					7,
					{ album_id: id, additional: ['thumbnail', 'address', 'gps'] },
				],
				['share7', 7, { passphrase, ...thumbnail }],
				['share1', 1, { passphrase, ...thumbnail }],
			] as const) {
				code = undefined
				const rows = await list<PhotoRow>(
					call(
						'.Browse.Item',
						'list',
						{ offset: 0, limit: 5, ...fields },
						version,
					),
				).catch(() => undefined)
				out[name] = rows
					? {
							rows: rows.length,
							// DSM's own word for the type, such as "photo".
							kind: /^[a-z_]{1,20}$/.test(rows[0]?.type ?? '')
								? rows[0]!.type
								: typeof rows[0]?.type,
							id: typeof rows[0]?.id,
							additional: typeof rows[0]?.additional,
							thumbnail: typeof rows[0]?.additional?.thumbnail,
							cache: typeof rows[0]?.additional?.thumbnail?.cache_key,
						}
					: { code: code ?? null }
			}
			code = undefined
			return out
		},
		create: async (name: string, item: number[]) =>
			(await call(normal, 'create', { name, item })).album,
		enable: async (album_id: number) =>
			(
				await call(share, 'set_shared', {
					policy: 'album',
					album_id,
					enabled: true,
				})
			).passphrase,
		invite: (passphrase: string, id: number) =>
			call(share, 'update', {
				passphrase,
				expiration: 0,
				permission: [
					{ action: 'update', role: 'view', member: { type: 'user', id } },
				],
			}),
		add: (id: number, item: number[]) => call(normal, 'add_item', { id, item }),
		remove: (id: number, item: number[]) =>
			call(normal, 'delete_item', { id, item }),
		rename: (id: number, name: string) => call(album, 'set_name', { id, name }),
		delete: (id: number) => call(album, 'delete', { id: [id] }),
	}
}
