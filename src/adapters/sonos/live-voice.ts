import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'

const session = z.string().regex(/^[a-f0-9]{64}$/)
const peer = z.ipv4().refine((value) => {
	const [a, b] = value.split('.').map(Number)
	return (
		a === 10 ||
		(a === 172 && b !== undefined && b >= 16 && b <= 31) ||
		(a === 192 && b === 168)
	)
})
export const liveActions = [
	z.strictObject({ action: z.literal('live-open'), session, host: peer }),
	z.strictObject({ action: z.literal('live-listen'), session }),
	z.strictObject({
		action: z.literal('live-data'),
		session,
		part: z.int().min(0).max(150),
		data: z.string().max(192000),
		end: z.boolean(),
	}),
] as const

const rate = 88200
function wav() {
	const b = Buffer.alloc(44 + 30 * rate)
	b.write('RIFF')
	b.writeUInt32LE(b.length - 8, 4)
	b.write('WAVEfmt ', 8)
	b.writeUInt32LE(16, 16)
	b.writeUInt16LE(1, 20)
	b.writeUInt16LE(1, 22)
	b.writeUInt32LE(rate / 2, 24)
	b.writeUInt32LE(rate, 28)
	b.writeUInt16LE(2, 32)
	b.writeUInt16LE(16, 34)
	b.write('data', 36)
	b.writeUInt32LE(b.length - 44, 40)
	return b
}

// One finite PCM stream, with a separate unguessable path per speaker.
// No files or background readers. Stop exposes only the silent remainder.
class Stream {
	bytes = wav()
	size = 44
	part = 0
	started = false
	done = false
	paths = new Map<string, string>()
	readers = new Map<ServerResponse, () => void>()
	notify?: () => void
	readonly until: number
	constructor(until: number) {
		this.until = until
	}
	expire() {
		this.bytes.fill(0)
		this.done = true
		this.notify?.()
		for (const res of this.readers.keys()) res.destroy()
		this.readers.clear()
	}
}

export function liveVoice(origin: string, now: () => number) {
	const sessions = new Map<string, Stream>()
	function prune() {
		for (const [key, s] of sessions)
			if (now() >= s.until) {
				sessions.delete(key)
				s.expire()
			}
	}
	async function call(op: z.infer<(typeof liveActions)[number]>) {
		prune()
		let s = sessions.get(op.session)
		if (op.action === 'live-open') {
			if (!s) {
				if (sessions.size >= 4) throw Error()
				s = new Stream(now() + 60000)
				sessions.set(op.session, s)
				setTimeout(prune, 60005).unref()
			}
			if (
				s.done ||
				s.paths.size >= 13 ||
				[...s.paths.values()].includes(op.host)
			)
				throw Error()
			const path =
				'/private-voice/live-' + randomBytes(32).toString('hex') + '.wav'
			s.paths.set(path, op.host)
			return { state: 'stream', uri: origin + path }
		}
		if (!s || s.done) throw Error()
		if (op.action === 'live-listen') {
			const stream = s
			if (stream.notify) throw Error()
			if (!stream.started)
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 5000)
					stream.notify = () => {
						clearTimeout(timer)
						resolve()
					}
				})
			delete stream.notify
			return {
				state: stream.started && !stream.done ? 'listening' : 'unavailable',
			}
		}
		const data = Buffer.from(op.data, 'base64')
		if (
			!s.started ||
			op.part !== s.part ||
			(!op.end && !data.length) ||
			data.length % 2 ||
			data.toString('base64') !== op.data ||
			s.size + data.length > s.bytes.length
		)
			throw Error()
		data.copy(s.bytes, s.size)
		s.size += data.length
		s.part++
		if (op.end) {
			s.done = true
			s.size = s.bytes.length
		}
		for (const write of s.readers.values()) write()
		return { state: 'staged' }
	}
	function serve(req: IncomingMessage, res: ServerResponse) {
		if (!req.url?.startsWith('/private-voice/live-')) return false
		prune()
		const path = req.url
		const s = [...sessions.values()].find((v) => v.paths.has(path))
		if (
			!s ||
			s.paths.get(path) !== req.socket.remoteAddress?.replace(/^::ffff:/, '') ||
			!['GET', 'HEAD'].includes(req.method ?? '') ||
			s.readers.size >= 32
		) {
			res.writeHead(404).end()
			return true
		}
		const range = req.headers.range
		const match = range?.match(/^bytes=(\d+)-(\d*)$/)
		let offset = Number(match?.[1] ?? 0)
		const last = Math.min(
			s.bytes.length - 1,
			Number(match?.[2] || s.bytes.length - 1),
		)
		if (range && (!match || offset > last)) {
			res.writeHead(416, { 'Content-Range': 'bytes */' + s.bytes.length }).end()
			return true
		}
		res.writeHead(range ? 206 : 200, {
			'Content-Type': 'audio/wav',
			'Cache-Control': 'private, no-store',
			'Accept-Ranges': 'bytes',
			'Content-Length': last - offset + 1,
			...(range
				? {
						'Content-Range':
							'bytes ' + offset + '-' + last + '/' + s.bytes.length,
					}
				: {}),
		})
		if (req.method === 'HEAD') {
			res.end()
			return true
		}
		if (last >= 44) {
			s.started = true
			s.notify?.()
		}
		const write = () => {
			const end = Math.min(s.size, last + 1)
			if (end > offset) res.write(s.bytes.subarray(offset, end))
			offset = end > offset ? end : offset
			if (offset > last) {
				s.readers.delete(res)
				res.end()
			}
		}
		s.readers.set(res, write)
		res.once('close', () => s.readers.delete(res))
		write()
		return true
	}
	return { call, serve }
}
