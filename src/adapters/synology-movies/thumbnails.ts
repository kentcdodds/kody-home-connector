import { createHash } from 'node:crypto'
import { MissingPairing, MissingShare } from './library.ts'

const digest = (value: string) =>
	createHash('sha256').update(value).digest('hex')
const hash = /^[0-9a-f]{64}$/
const headers = {
	'cache-control': 'private, no-store',
	'x-content-type-options': 'nosniff',
}
const empty = (status: number) => new Response(null, { status, headers })
type Read = (
	album: string,
	offset: number,
) => Promise<{ bytes: Uint8Array; key: string } | null>

// The authority supplies only digests. Never accept a book, movie or still
// credential here. The listener's persisted state owns the last allowlist.
export function thumbnails(active: () => readonly string[], batch: () => Read) {
	let running = 0
	return async (req: Request) => {
		const match = /^Bearer ([a-f0-9]{64})$/.exec(
			req.headers.get('authorization') ?? '',
		)
		if (
			!match ||
			req.method !== 'GET' ||
			new URL(req.url).pathname !== '/thumbnails' ||
			new URL(req.url).search
		)
			return empty(403)
		const proof = digest(match[1]!)
		const allowed = () => active().includes(proof)
		if (!allowed()) return empty(403)
		const positions = (req.headers.get('x-positions') ?? '').split(',')
		if (
			positions.length > 12 ||
			positions.some((p) => !/^([a-f0-9]{64}):(0|[1-9]\d{0,5})$/.test(p))
		)
			return empty(400)
		if (running >= 2) return empty(429)
		running++
		try {
			const read = batch()
			const results: unknown[] = []
			let index = 0,
				denied = false
			async function worker() {
				while (
					index < positions.length &&
					!denied &&
					allowed() &&
					!req.signal.aborted
				) {
					const i = index++
					const [album, offset] = positions[i]!.split(':')
					try {
						const tile = await read(album!, Number(offset))
						if (tile && (!hash.test(tile.key) || tile.bytes.length > 131072))
							throw Error()
						results[i] = tile
							? {
									status: 'ok',
									key: tile.key,
									jpeg: Buffer.from(tile.bytes).toString('base64'),
								}
							: { status: 'empty' }
					} catch (e) {
						if (e instanceof MissingPairing) denied = true
						results[i] = {
							status: e instanceof MissingShare ? 'removed' : 'retry',
						}
					}
				}
			}
			await Promise.all(Array.from({ length: 3 }, worker))
			if (denied || !allowed() || req.signal.aborted) return empty(403)
			return Response.json({ tiles: results }, { headers })
		} finally {
			running--
		}
	}
}
