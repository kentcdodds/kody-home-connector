import { latest, rectangle } from './crop.ts'
import { stills, type StillGrant } from './stills.ts'
import {
	MissingPairing,
	MissingShare,
	PastEnd,
	type library,
} from './library.ts'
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
type Local = {
	album: string
	offset: number
	fingerprint: string
	count: number
	until: () => number
	live: () => boolean
	removed: () => boolean
}
type Lease =
	| Local
	| (Page & {
			checkAt: number
			denied?: boolean
			pending?: Promise<void>
	  })
const key = () => randomBytes(32).toString('hex')
const digest = (token: string) =>
	createHash('sha256').update(token).digest('hex')
const headers = {
	'Cache-Control': 'private, no-store',
	'X-Content-Type-Options': 'nosniff',
}
const empty = (status: number) => new Response(null, { status, headers })
const gone = () =>
	new Response(null, {
		status: 410,
		headers: { ...headers, 'X-Album-Removed': '1' },
	})
// The NAS confirmed that the share is gone. Any other lost lease stays a 403.
const lost = (page?: Lease) =>
	page && 'live' in page && page.removed() ? gone() : empty(403)

export function gateway({
	redeem,
	resolve,
	photo,
	crop,
	now = Date.now,
	journal,
}: {
	redeem: (ticket: string) => Promise<Page | StillGrant | null>
	photo?: ReturnType<typeof library>['photo']
	crop?: ReturnType<typeof library>['crop']
	resolve: (
		album: string,
		offset: number,
		fingerprint: string,
		count?: number,
	) => Promise<Movie>
	now?: () => number
	journal?: Parameters<typeof stills>[3]
}) {
	const runCrop = latest()
	const photos = stills(
		photo,
		now,
		async (ticket) => {
			const result = await redeem(ticket)
			return result?.kind === 'extend' ? result : null
		},
		journal,
	)
	const tickets = new Map<
		string,
		{ page: Lease; index: number; deadline: number; owner?: string }
	>()
	const streams = new Map<
		string,
		{ page: Lease; file: Movie; deadline: number; idle: number }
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
	function expired(page: Lease) {
		return 'live' in page
			? now() >= page.until()
			: page.denied || now() >= page.until
	}
	async function check(page: Lease) {
		if ('live' in page) return page.live()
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
		const page = { ...grant, checkAt: now() + 15000 }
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
		let album: string | undefined
		try {
			if (pathname === '/photo' && req.method === 'GET') {
				const raw = req.headers.get('x-position') ?? ''
				const removed = () =>
					empty(req.headers.get('x-photo-removal') === '1' ? 410 : 403)
				const header = req.headers.get('x-photo-crop')
				if (header !== null) {
					const held = photos.authorize(id, raw)
					if (!held) return empty(403)
					const parsed = rectangle(header)
					if (!parsed) return empty(400)
					if (!crop) return empty(409)
					try {
						const bytes = await runCrop(req.signal, async (signal) => {
							if (held.until <= now()) return null
							return crop(held.album, Number(raw), { ...parsed, signal })
						})
						if (held.removed) return removed()
						if (held.refresh || held.until <= now()) return empty(403)
						if (!bytes) return empty(409)
						return new Response(Buffer.from(bytes), {
							headers: {
								...headers,
								'Content-Type': 'image/jpeg',
								'Content-Length': String(bytes.length),
								'X-Photo-Crop': header,
							},
						})
					} catch (error) {
						if (error instanceof MissingShare)
							photos.revoke(
								error instanceof MissingPairing ? undefined : held.album,
							)
						if (held.removed) return removed()
						if (held.refresh || held.until <= now()) return empty(403)
						if (error instanceof PastEnd) return empty(409)
						return empty(503)
					}
				}
				const frame = await photos.get(
					id,
					raw,
					req.headers.get('x-video-still') === '1',
				)
				if (frame === 'removed') return removed()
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
			if (pathname === '/ticket' && req.method === 'POST') {
				const raw = req.headers.get('x-position') ?? ''
				const fingerprint = req.headers.get('x-clip') ?? ''
				const held = photos.authorize(id, raw, true)
				if (
					!held ||
					!/^[a-f0-9]{64}$/.test(fingerprint) ||
					tickets.size >= 4096
				)
					return empty(403)
				// One reader's unused tickets cannot crowd out other readers.
				let unused = 0
				for (const ticket of tickets.values())
					if (ticket.owner === id && ++unused >= 64) return empty(429)
				// Retain the original lease by identity. A renewal shares its deadline,
				// a revocation kills every ticket and stream, even during a read.
				const page: Local = {
					album: held.album,
					offset: Number(raw),
					fingerprint,
					count: held.count,
					until: () => held.until,
					live: () => photos.authorize(id, raw, true) === held,
					removed: () => held.removed === true,
				}
				const token = issue(tickets, {
					page,
					index: 0,
					owner: id,
					// The shared lease is checked again when the ticket is used.
					deadline: now() + 15000,
				})
				return new Response(null, {
					status: 204,
					headers: { ...headers, 'X-Ticket': token },
				})
			}
			if (pathname === '/open' && req.method === 'POST') {
				const grant = tickets.get(id)
				tickets.delete(id)
				// A viewer can leave at any time. Expired access must not hold a slot.
				for (const [key, open] of streams)
					if (expired(open.page) || open.idle <= now()) streams.delete(key)
				if (
					!grant ||
					now() >= grant.deadline ||
					streams.size >= 256 ||
					!(await check(grant.page))
				)
					return empty(403)
				const { page, index } = grant
				album = page.album
				const file = await resolve(
					page.album,
					page.offset + index,
					'live' in page ? page.fingerprint : page.clips[index]!.slice(0, 64),
					'live' in page ? page.count : undefined,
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
					deadline: now() + ('live' in page ? 12 : 4) * 3600000,
					idle: 'live' in page ? now() + 45000 : Infinity,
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
				if (!stream || now() >= stream.idle || now() >= stream.deadline)
					return empty(403)
				// Check again before playing even if the decoder has buffered bytes.
				if (
					!('live' in stream.page) &&
					!stream.page.pending &&
					stream.page.checkAt < stream.page.until
				)
					stream.page.checkAt = now()
				if (await check(stream.page)) {
					if (!('live' in stream.page)) return empty(204)
					stream.idle = now() + 45000
					return new Response(null, {
						status: 204,
						headers: {
							...headers,
							'X-Lease-Ms': String(
								Math.min(45000, Math.max(0, stream.page.until() - now())),
							),
						},
					})
				}
				streams.delete(id)
				return lost(stream.page)
			}
			if (pathname !== '/range' || req.method !== 'GET') return empty(404)
			const stream = streams.get(id)
			if (
				!stream ||
				now() >= stream.idle ||
				now() >= stream.deadline ||
				!(await check(stream.page))
			) {
				streams.delete(id)
				return lost(stream?.page)
			}
			if ('live' in stream.page) stream.idle = now() + 45000
			const range = /^bytes=(\d{1,15})-(\d{1,15})$/.exec(
				req.headers.get('range') ?? '',
			)
			if (!range) return empty(416)
			const start = Number(range[1]),
				end = Number(range[2]),
				{ file } = stream
			if (start > end || end >= file.size || end - start >= 262144)
				return empty(416)
			album = stream.page.album
			const bytes = await file.read(start, end)
			if (bytes.length !== end - start + 1 || !(await check(stream.page))) {
				streams.delete(id)
				if ('live' in stream.page && stream.page.removed()) return gone()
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
		} catch (error) {
			// A transient file read does not invalidate the authorized stream.
			if (error instanceof MissingShare || error instanceof PastEnd)
				streams.delete(id)
			if (error instanceof MissingShare) {
				photos.revoke(error instanceof MissingPairing ? undefined : album)
				return gone()
			}
			if (error instanceof PastEnd) return empty(404)
			return empty(503)
		}
	}
	return { register, request }
}
