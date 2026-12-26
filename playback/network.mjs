import { bytes } from './limits.mjs'
import { parentPort, workerData } from 'node:worker_threads'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { serveItem } from './stream.mjs'
import { sonos, lan } from './sonos.mjs'
const { listen, rooms } = workerData
import { roomController } from './controller.mjs'
import { mediaReader } from './reader.mjs'
const streams = new Map()
const outputs = new Map(
	rooms.map((room) => [
		room.id,
		roomController(sonos(room), streams, room.host),
	]),
)
const reader = mediaReader(streams)
const fail = () => {
	throw Error()
}
const server = createServer(async (req, res) => {
	try {
		const peer = req.socket.remoteAddress
		if (
			!/^\/play-on\/stream\/[a-f0-9-]{36}$/.test(req.url) ||
			!streams.has(peer)
		)
			fail()
		const abort = new AbortController()
		res.once('close', () => abort.abort())
		const result = serveItem(
			reader,
			peer,
			new Request('http://local.invalid' + req.url, {
				method: req.method,
				signal: abort.signal,
				headers: req.headers,
			}),
		)
		res.writeHead(result.status, Object.fromEntries(result.headers))
		if (result.body) await pipeline(Readable.fromWeb(result.body), res)
		else res.end()
	} catch {
		if (!res.headersSent) res.writeHead(404)
		res.end()
	}
})
server.maxConnections = 12
server.listen(listen.port, lan(listen.host))
parentPort.on('message', async ({ buffer, room, op, args }) => {
	const flag = new Int32Array(buffer, 0, 1)
	try {
		if (op === 'refresh') {
			const reply = await fetch(
				'https://doddsos--dodds-family.kody.run/api/playback/renew',
				{
					method: 'POST',
					headers: { 'x-playback-lease': args[0] },
					credentials: 'omit',
					redirect: 'error',
					signal: AbortSignal.timeout(1800),
				},
			)
			if (reply.status !== 200 || reply.redirected) {
				void reply.body?.cancel().catch(() => {})
				fail()
			}
			const data = await bytes(reply)
			new Uint8Array(buffer, 4).set(data)
			Atomics.compareExchange(flag, 0, 0, data.length)
			Atomics.notify(flag, 0)
			return
		}
		const result = await outputs.get(room)(
			op,
			args,
			() => Atomics.load(flag, 0) !== -2,
		)
		const data = Buffer.from(JSON.stringify(result))
		new Uint8Array(buffer, 4).set(data)
		Atomics.compareExchange(flag, 0, 0, data.length)
	} catch {
		Atomics.compareExchange(flag, 0, 0, -1)
	}
	Atomics.notify(flag, 0)
})
