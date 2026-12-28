import { expect, it } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { liveVoice } from './live-voice.ts'

it('serves live PCM to one peer after GET, gates ordering, silence, expiry and ranges', async () => {
	let time = 0
	const server = createServer((req, res) => {
		if (!live.serve(req, res)) res.writeHead(404).end()
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const info = server.address()
	if (!info || typeof info === 'string') throw Error()
	const live = liveVoice('http://127.0.0.1:' + info.port, () => time)
	const session = 'a'.repeat(64)
	const begin = async (host: string) => {
		const result = await live.call({ action: 'live-open', session, host })
		if (!result.uri) throw Error()
		return result.uri
	}
	try {
		const uri = await begin('127.0.0.1')
		const blocked = await begin('127.0.0.2')
		expect((await fetch(blocked)).status).toBe(404)
		expect((await fetch(uri, { method: 'HEAD' })).status).toBe(200)
		const data = Buffer.alloc(200, 1).toString('base64')
		const frame = {
			action: 'live-data',
			session,
			data,
			part: 0,
			end: false,
		} as const
		await expect(live.call(frame)).rejects.toThrow()
		const ready = live.call({ action: 'live-listen', session })
		const response = await fetch(uri)
		expect((await ready).state).toBe('listening')
		await expect(live.call({ ...frame, part: 1 })).rejects.toThrow()
		expect((await live.call(frame)).state).toBe('staged')
		await expect(live.call(frame)).rejects.toThrow()
		await live.call({ ...frame, part: 1, end: true, data: '' })
		await expect(live.call({ ...frame, part: 2 })).rejects.toThrow()
		const bytes = Buffer.from(await response.arrayBuffer())
		expect(bytes.length).toBe(44 + 88200 * 30)
		expect(bytes.readUInt32LE(24)).toBe(44100)
		expect(bytes.subarray(44, 244).equals(Buffer.alloc(200, 1))).toBe(true)
		expect(bytes.subarray(244).every((v) => !v)).toBe(true)
		const partial = await fetch(uri, { headers: { range: 'bytes=44-45' } })
		expect(partial.status).toBe(206)
		expect((await partial.arrayBuffer()).byteLength).toBe(2)
		time += 60000
		expect((await fetch(uri)).status).toBe(404)
	} finally {
		server.closeAllConnections()
		server.close()
	}
})
