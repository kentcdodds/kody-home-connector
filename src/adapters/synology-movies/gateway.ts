import { stills, type StillGrant } from './stills.ts'
import type { library } from './library.ts'
import { randomBytes, createHash } from 'node:crypto'

export type Page = {
	kind: 'movie' | 'renew'
	album: string
	offset: number
	clips: (string | null)[]
	next: string
	until: number
}
export type Movie = {
	size: number
	read: (start: number, end: number) => Promise<Uint8Array>
}
type Lease = Page & {
	checkAt: number
	denied?: boolean
	pending?: Promise<void>
}
const key = () => randomBytes(32).toString('hex')
const digest = (token: string) =>
	createHash('sha256').update(token).digest('hex')
const headers = {
	'Cache-Control': 'private, no-store',
	'X-Content-Type-Options': 'nosniff',
}
const empty = (status: number) => new Response(null, { status, headers })

export function gateway({
	redeem,
	resolve,
	photo,
	now = Date.now,
}: {
	redeem: (ticket: string) => Promise<Page | StillGrant | null>
	photo?: ReturnType<typeof library>['photo']
	resolve: (
		album: string,
		offset: number,
		fingerprint: string,
	) => Promise<Movie>
	now?: () => number
}) {
	const photos = stills(photo, now, async (ticket) => {
		const result = await redeem(ticket)
		return result?.kind === 'extend' ? result : null
	})
	const tickets = new Map<
		string,
		{ page: Lease; index: number; deadline: number }
	>()
	const streams = new Map<
		string,
		{ page: Lease; file: Movie; deadline: number }
	>()
	function issue<T extends { deadline: number }>(
		map: Map<string, T>,
		entry: T,
	) {
		const token = key(),
			id = digest(token)
		map.set(id, entry)
		setTimeout(
			() => map.delete(id),
			Math.max(0, entry.deadline - now()),
		).unref()
		return token
	}
	async function check(page: Lease) {
		if (page.denied || now() >= page.until) return false
		if (!page.pending && now() < page.checkAt) return true
		// Share one redemption across concurrent reads. Never replay a lost proof.
		page.pending ??= (async () => {
			const deadline = page.until
			page.checkAt = deadline
			try {
				const update = await redeem(page.next)
				if (
					!update ||
					update.kind !== 'renew' ||
					update.album !== page.album ||
					update.offset !== page.offset ||
					JSON.stringify(update.clips) !== JSON.stringify(page.clips) ||
					!Number.isFinite(update.until) ||
					now() >= deadline
				)
					page.denied = true
				else {
					Object.assign(page, update)
					page.checkAt = now() + 15000
				}
			} catch {
				/* Offline access ends at the last verified deadline. */
			}
		})().finally(() => {
			delete page.pending
		})
		await page.pending
		return !page.denied && now() < page.until
	}
	async function register(ticket: string) {
		if (!/^hr1_[a-f0-9]{64}$/.test(ticket) || tickets.size >= 4096)
			throw Error()
		const grant = await redeem(ticket)
		if (grant?.kind === 'stills') {
			const token = key()
			photos.register(digest(token), grant)
			return [token]
		}
		if (
			!grant ||
			grant.kind !== 'movie' ||
			!Array.isArray(grant.clips) ||
			grant.clips.length > 18 ||
			!Number.isFinite(grant.until) ||
			grant.until <= now()
		)
			throw Error()
		const page: Lease = { ...grant, checkAt: now() + 15000 }
		return page.clips.map((clip, index) =>
			clip === null
				? null
				: issue(tickets, {
						page,
						index,
						deadline: Math.min(page.until, now() + 60000),
					}),
		)
	}
	async function request(req: Request) {
		const auth = /^Bearer ([a-f0-9]{64})$/.exec(
			req.headers.get('authorization') ?? '',
		)
		if (!auth || req.headers.has('cookie') || req.headers.has('origin'))
			return empty(403)
		const id = digest(auth[1]!)
		const { pathname, search } = new URL(req.url)
		if (search) return empty(403)
		try {
			if (pathname === '/photo' && req.method === 'GET') {
				const frame = await photos.get(
					id,
					req.headers.get('x-position') ?? '',
					req.headers.get('x-video-still') === '1',
				)
				if (frame === 'removed')
					return empty(req.headers.get('x-photo-removal') === '1' ? 410 : 403)
				if (frame === undefined) return empty(403)
				if (frame === null) return empty(204)
				return new Response(Buffer.from(frame.bytes), {
					headers: {
						...headers,
						...frame.headers,
						'Content-Type': 'image/jpeg',
						'Content-Length': String(frame.bytes.length),
					},
				})
			}
			if (pathname === '/open' && req.method === 'POST') {
				const grant = tickets.get(id)
				tickets.delete(id)
				// A viewer can leave at any time. Expired access must not hold a slot.
				for (const [key, open] of streams)
					if (open.page.denied || now() >= open.page.until) streams.delete(key)
				if (
					!grant ||
					now() >= grant.deadline ||
					streams.size >= 256 ||
					!(await check(grant.page))
				)
					return empty(403)
				const { page, index } = grant
				const file = await resolve(
					page.album,
					page.offset + index,
					page.clips[index]!.slice(0, 64),
				)
				if (
					!Number.isSafeInteger(file.size) ||
					file.size <= 0 ||
					!(await check(page))
				)
					return empty(410)
				const token = issue(streams, {
					page,
					file,
					deadline: now() + 4 * 3600000,
				})
				return new Response(null, {
					status: 204,
					headers: {
						...headers,
						'X-Playback': token,
						'X-Length': String(file.size),
					},
				})
			}
			if (pathname === '/renew' && req.method === 'POST') {
				const stream = streams.get(id)
				if (!stream || now() >= stream.deadline) return empty(403)
				// Check again before playing even if the decoder has buffered bytes.
				if (!stream.page.pending && stream.page.checkAt < stream.page.until)
					stream.page.checkAt = now()
				if (await check(stream.page)) return empty(204)
				streams.delete(id)
				return empty(403)
			}
			if (pathname !== '/range' || req.method !== 'GET') return empty(404)
			const stream = streams.get(id)
			if (!stream || now() >= stream.deadline || !(await check(stream.page))) {
				streams.delete(id)
				return empty(403)
			}
			const range = /^bytes=(\d{1,15})-(\d{1,15})$/.exec(
				req.headers.get('range') ?? '',
			)
			if (!range) return empty(416)
			const start = Number(range[1]),
				end = Number(range[2]),
				{ file } = stream
			if (start > end || end >= file.size || end - start >= 262144)
				return empty(416)
			const bytes = await file.read(start, end)
			if (bytes.length !== end - start + 1 || !(await check(stream.page))) {
				streams.delete(id)
				return empty(410)
			}
			return new Response(Buffer.from(bytes), {
				status: 206,
				headers: {
					...headers,
					'Content-Type': 'application/octet-stream',
					'Accept-Ranges': 'bytes',
					'Content-Range': `bytes ${start}-${end}/${file.size}`,
					'Content-Length': String(bytes.length),
				},
			})
		} catch {
			streams.delete(id)
			return empty(503)
		}
	}
	return { register, request }
}
