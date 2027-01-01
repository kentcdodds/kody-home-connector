import test from 'node:test'
import assert from 'node:assert/strict'
import { deadline } from './limits.mjs'
import { roomController } from './controller.mjs'
import { mediaReader } from './reader.mjs'
import { serveItem } from './stream.mjs'
import { mp3Time } from './pacing.mjs'
import { aacIndex } from './aac.mjs'
import { setTimeout as delay } from 'node:timers/promises'

// Synthetic Layer III frames, 48 kHz, 24 ms each. Intentionally mix bitrates.
function frame(slow) {
	const bytes = Buffer.alloc(slow ? 192 : 576)
	bytes.set([255, 251, slow ? 0x54 : 0xb4, 0])
	return bytes
}
test('VBR counts samples across partial headers instead of using average bytes', () => {
	const audio = Buffer.concat(
		Array.from({ length: 500 }, (_, i) => frame(i < 350)),
	)
	const cursor = {}
	let ms = 0
	for (let i = 0; i < audio.length; i += 4097)
		ms += mp3Time(audio.subarray(i, i + 4097), i, cursor)
	assert.equal(Math.round(ms), 12000)
	assert.throws(() => mp3Time(Buffer.alloc(65536), 0, {}))
	assert.ok(mp3Time(Buffer.alloc(3), 0, {}, true) >= 3)
})
const ints = (...values) => {
	const b = Buffer.alloc(4 * values.length)
	values.forEach((v, i) => b.writeUInt32BE(v, i * 4))
	return b
}
function box(type, ...contents) {
	const data = Buffer.concat(contents)
	return Buffer.concat([ints(data.length + 8), Buffer.from(type), data])
}
test('AAC uses packet offsets and sample durations, even for trailing metadata', async () => {
	const stbl = box(
		'stbl',
		box('stsd', ints(0, 1), box('mp4a')),
		box('stts', ints(0, 1, 3, 1024)),
		box('stsc', ints(0, 1, 1, 3, 1)),
		box('stsz', ints(0, 0, 3, 50, 200, 10)),
		box('stco', ints(0, 1, 8)),
	)
	const mdia = box(
		'mdia',
		box('hdlr', ints(0, 0), Buffer.from('soun')),
		box('mdhd', ints(0, 0, 0, 32000)),
		box('minf', stbl),
	)
	const data = Buffer.concat([
		box('mdat', Buffer.alloc(260)),
		box('moov', box('trak', mdia)),
	])
	const range = (a, n) => Buffer.from(data.subarray(a, a + n))
	const duration = await aacIndex(data.length, range)
	assert.equal(duration(0, 58), 32)
	assert.equal(duration(58, 201), 64)
	assert.equal(duration(268, data.length - 268), 0)
	await assert.rejects(aacIndex(data.length - 1, range))
})
test('one allowance covers rapid range requests, renewals and pauses until expiry', async (t) => {
	let time = Date.now()
	t.mock.method(Date, 'now', () => time)
	t.mock.method(process.hrtime, 'bigint', () => BigInt(time) * 1000000n)
	const streams = new Map()
	const ticket = crypto.randomUUID()
	const path = '/play-on/stream/' + ticket
	const data = Buffer.concat(Array(5000).fill(frame(true)))
	const media = {
		typeMime: 'audio/mpeg',
		size: data.length,
		url: 'https://mediarss.doddsfamily.us/unit',
	}
	const ctrl = roomController({ async apply() {} }, streams, 'peer')
	let previous
	async function grant(ms, playing = true, intent = 'renew') {
		const until = time + 4000
		await ctrl(
			'apply',
			[
				1,
				null,
				{
					media,
					path,
					ms,
					observedMs: ms,
					intent,
					playing,
					until,
					priorUntil: previous,
					stamp: deadline(until),
				},
			],
			() => true,
		)
		previous = until
	}
	await grant(0)
	const reader = mediaReader(streams, async (_url, { headers }) => {
		const [start, end] = headers.Range.slice(6).split('-').map(Number)
		return new Response(data.subarray(start, end + 1), {
			status: 206,
			headers: {
				'content-length': String(end - start + 1),
				'content-range': 'bytes ' + start + '-' + end + '/' + data.length,
			},
		})
	})
	let received = 0
	// Each range is exactly three seconds. All clients compete for 30 seconds.
	const reads = Array.from({ length: 14 }, async (_, i) => {
		const start = i * 24000
		const response = serveItem(
			reader,
			'peer',
			new Request('http://local.invalid' + path, {
				headers: { Range: 'bytes=' + start + '-' + (start + 23999) },
			}),
		)
		assert.equal(response.status, 206)
		const body = response.body.getReader()
		try {
			while (true) {
				const { done, value } = await body.read()
				if (done) return
				received += value.length
			}
		} catch {
			assert.ok(time >= previous)
		}
	})
	await delay(125)
	assert.ok(received <= 200000 && received > 182000)
	const paused = received
	time += 2000
	await grant(0, false)
	time += 2000
	await grant(0)
	await delay(125)
	assert.equal(received, paused)
	time += 3000
	await grant(3000)
	await delay(125)
	assert.ok(received > paused && received <= 224000)
	await grant(70000, true, 'seek')
	await grant(120000, true, 'seek')
	await delay(125)
	assert.ok(received > 224000 && received <= 264000)
	time += 4000
	await Promise.all(reads)
	assert.throws(() => reader.info('peer', ticket))
	await assert.rejects(grant(7000))
})

test('queued renewal must still own a live preceding lease after blocking I/O', async (t) => {
	let now = Date.now()
	t.mock.method(Date, 'now', () => now)
	t.mock.method(process.hrtime, 'bigint', () => BigInt(now) * 1000000n)
	const streams = new Map()
	const gate = Promise.withResolvers()
	let count = 0
	const run = roomController(
		{
			inspect: () => gate.promise,
			apply() {
				count++
			},
		},
		streams,
		'den',
	)
	const initial = now + 3000
	const apply = (until, priorUntil) =>
		run(
			'apply',
			[1, null, { path: 'one', until, stamp: deadline(until), priorUntil }],
			() => true,
		)
	await apply(initial)
	now += 2900
	const read = run('inspect', [], () => true)
	const renewal = apply(now + 4000, initial)
	now += 300
	gate.resolve()
	await read
	await assert.rejects(renewal)
	assert.equal(count, 1)
})
