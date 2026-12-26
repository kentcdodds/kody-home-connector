import { bytes, valid } from './limits.mjs'
import { parentPort, workerData } from 'node:worker_threads'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { serveItem } from './stream.mjs'
import { sonos, lan } from './sonos.mjs'
const { listen, rooms } = workerData
const outputs = new Map(rooms.map((room) => [room.id, sonos(room)]))
import { mediaReader } from './reader.mjs'
const streams = new Map()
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
		const result = serveItem(
			reader,
			peer,
			new Request('http://local.invalid' + req.url, {
				method: req.method,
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
			Atomics.store(flag, 0, data.length)
			Atomics.notify(flag, 0)
			return
		}
		const peer = rooms.find((r) => r.id === room).host
		const output = outputs.get(room)
		let result = true
		if (op === 'inspect') result = await output.inspect()
		else if (op === 'revoke') streams.delete(peer)
		else if (op === 'apply') {
			const cmd = args[2]
			if (cmd.stop) streams.delete(peer)
			else {
				if (!valid(cmd.stamp)) fail()
				streams.set(peer, cmd)
			}
			try {
				await output.apply(...args)
			} catch {
				streams.delete(peer)
				throw Error()
			}
		} else fail()
		const data = Buffer.from(JSON.stringify(result))
		new Uint8Array(buffer, 4).set(data)
		Atomics.store(flag, 0, data.length)
	} catch {
		Atomics.store(flag, 0, -1)
	}
	Atomics.notify(flag, 0)
})
