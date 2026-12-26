import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { supervisor } from './runtime.mjs'
import { sonos } from './sonos.mjs'

function lab(t) {
	const db = new DatabaseSync(':memory:')
	t.after(() => db.close())
	const room = { id: 'den', name: 'Den', kind: 'speaker' }
	const config = {
		rooms: [room],
		listen: { host: 'local.invalid', port: 4500 },
	}
	const player = 'player-' + 'a'.repeat(64)
	const assignment = {
		who: { device: player },
		policy: {
			revision: 1,
			groups: {},
			targets: [{ id: 'den', room: 'den', type: 'speaker' }],
			rules: [
				{
					id: 'test',
					who: { device: player },
					effect: 'allow',
					actions: ['play', 'pause', 'volume'],
					maxVolume: 12,
				},
			],
		},
	}
	const items = ['book', 'rss'].map((id) => ({
		id,
		kind: id,
		approved: true,
		local: true,
		duration: 70000,
		until: Date.now() + 8000,
		url: 'https://mediarss.doddsfamily.us/test',
	}))
	const live = {
		mode: 'STOPPED',
		volume: 20,
		ms: 0,
		idle: true,
		uri: '',
		playing: false,
		generation: 1,
	}
	const faults = { offline: false, timeout: false }
	const writes = []
	const call = (room, op, generation, uri, cmd) => {
		if (op === 'refresh')
			return { player, assignment, items, expires: Date.now() + 8000 }
		if (faults.offline && op !== 'revoke') throw Error()
		if (op === 'inspect') {
			faults.onInspect?.()
			return { ...live }
		}
		if (op === 'revoke') return
		assert.equal(generation, live.generation)
		assert.equal(uri || '', live.uri)
		if (faults.timeout) {
			faults.timeout = false
			throw Error()
		}
		writes.push(cmd)
		if (cmd.stop) {
			if (cmd.restore && cmd.restore.from === live.volume)
				live.volume = cmd.restore.to
			live.mode = 'STOPPED'
			live.playing = false
			return
		}
		Object.assign(live, {
			uri: cmd.uri,
			idle: false,
			playing: cmd.playing,
			volume: cmd.volume,
			mode: cmd.playing ? 'PLAYING' : 'PAUSED_PLAYBACK',
			ms: cmd.ms,
		})
	}
	const open = () =>
		supervisor(db, config, call, () => {
			if (faults.pending) return new Promise(() => {})
			throw Error()
		})
	const host = open()
	const playerRun = (request) =>
		host.run({
			issuer: 'os',
			expires: Date.now() + 8000,
			action: {
				kind: 'player',
				player,
				assignment,
				items,
				lease: crypto.randomUUID(),
				request: { requestId: crypto.randomUUID(), ...request },
			},
		})
	const start = () =>
		playerRun({
			action: 'start',
			destination: 'den',
			queue: ['book', 'rss'],
			value: 12000,
			playing: true,
		})
	const parent = (action) =>
		host.run({ issuer: 'home', expires: Date.now() + 8000, action })
	return {
		db,
		start,
		playerRun,
		parent,
		writes,
		live,
		host,
		assignment,
		open,
		faults,
	}
}
test('hosted book handoff, volume cap, pause, next podcast, parent stop', (t) => {
	const { start, playerRun, parent, writes, live } = lab(t)
	const { active } = start()
	assert.equal(active.volume, 12)
	assert.equal(active.ms, 12000)
	assert.equal(writes.length, 1)
	const paused = playerRun({ action: 'pause', revision: active.revision })
	assert.equal(paused.active.playing, false)
	const next = playerRun({ action: 'next', revision: paused.active.revision })
	assert.equal(next.active.item, 'rss')
	const { items } = parent({ kind: 'listening' })
	assert.equal(items.length, 1)
	const result = parent({
		kind: 'manage',
		requestId: crypto.randomUUID(),
		change: { targets: items },
	})
	assert.equal(result.results[0].state, 'stopped')
	assert.equal(live.playing, false)
})
test('policy loss or restart stops only the same child URI', (t) => {
	for (const reason of ['policy', 'restart', 'adult']) {
		const { start, open, writes, live, host, assignment } = lab(t)
		start()
		if (reason === 'adult') live.uri = 'adult'
		assignment.policy.rules = []
		if (reason === 'restart') open()
		else host.tick()
		assert.equal(writes.length, reason === 'adult' ? 1 : 2)
		assert.equal(live.playing, reason === 'adult')
	}
})
test('SOAP refuses a late takeover, group and identity change', async (t) => {
	const room = {
		id: 'den',
		host: '192.168.1.2',
		udn: 'uuid:TEST',
		household: 'test',
	}
	let position = '0:00:12',
		onSeek = () => {},
		plays = 0,
		mode = 'PLAYING',
		volume = 8,
		afterStop = () => {},
		device = '<root><device><UDN>uuid:TEST</UDN></device></root>',
		checks = 0,
		stopAt = Infinity,
		uri = 'child',
		extra = '',
		identity = 'test',
		writes = 0
	const send = async (url, init) => {
		assert.equal(init.redirect, 'error')
		const action = init.headers?.SOAPACTION.split('#')[1].slice(0, -1)
		const replies = {
			undefined: device,
			GetHouseholdID:
				'<CurrentHouseholdID>' + identity + '</CurrentHouseholdID>',
			GetZoneGroupState:
				'<ZoneGroupState>' +
				(
					'<ZoneGroups><ZoneGroup Coordinator="TEST"><ZoneGroupMember UUID="TEST"/>' +
					extra +
					'</ZoneGroup></ZoneGroups>'
				)
					.replaceAll('<', '&lt;')
					.replaceAll('>', '&gt;') +
				'</ZoneGroupState>',
			GetMediaInfo: '<CurrentURI>' + uri + '</CurrentURI>',
			GetTransportInfo:
				'<CurrentTransportState>' +
				(action === 'GetTransportInfo' && ++checks >= stopAt
					? 'STOPPED'
					: mode) +
				'</CurrentTransportState>',
			GetVolume: '<CurrentVolume>' + volume + '</CurrentVolume>',
			GetPositionInfo: '<RelTime>' + position + '</RelTime>',
		}
		if (action === 'SetAVTransportURI') {
			uri = 'child'
			mode = 'STOPPED'
			position = '0:00:00'
			return new Response('ok')
		}
		if (['Stop', 'Play', 'Seek', 'SetVolume'].includes(action)) {
			if (action === 'Play') plays++
			if (action === 'Seek') onSeek()
			writes++
			if (action === 'Stop') afterStop()
			if (action === 'SetVolume')
				volume = Number(init.body.match(/<DesiredVolume>([0-9]+)</)[1])
			return new Response('ok')
		}
		return new Response(replies[action])
	}
	const driver = sonos(room, send)
	const { generation } = await driver.inspect()
	const stop = () =>
		driver.apply(generation, 'child', { stop: true, until: Date.now() + 1000 })
	uri = 'adult'
	await assert.rejects(stop())
	uri = 'child'
	extra = '<ZoneGroupMember UUID="OTHER"/>'
	await assert.rejects(stop())
	extra = ''
	identity = 'changed'
	await assert.rejects(stop())
	identity = 'test'
	assert.equal(writes, 0)
	await stop()
	assert.equal(writes, 1)
	await t.test(
		'external Stop after initial inspection cancels all writes',
		async () => {
			checks = 0
			stopAt = 2
			await assert.rejects(
				driver.apply(generation, 'child', {
					uri: 'child',
					ms: 12000,
					playing: true,
					volume: 7,
					until: Date.now() + 3000,
				}),
			)
			assert.equal(writes, 1)
		},
	)
	stopAt = Infinity
	await t.test('cancelled generation cannot write', async () => {
		await assert.rejects(
			driver.apply(
				generation,
				'child',
				{
					uri: 'child',
					ms: 12000,
					playing: true,
					volume: 7,
					until: Date.now() + 3000,
				},
				() => false,
			),
		)
		assert.equal(writes, 1)
	})
	await t.test(
		'a physical Stop midway through seeking cannot issue Play',
		async () => {
			checks = 0
			stopAt = 3
			await assert.rejects(
				driver.apply(generation, 'child', {
					uri: 'child',
					ms: 43000,
					playing: true,
					volume: 8,
					until: Date.now() + 3000,
				}),
			)
			assert.equal(writes, 1)
			stopAt = Infinity
		},
	)
	for (const change of ['none', 'adult', 'level'])
		await t.test(
			'paused stop restores only unchanged volume: ' + change,
			async () => {
				mode = 'PAUSED_PLAYBACK'
				uri = 'child'
				volume = 0
				const before = writes
				const initial = await driver.inspect()
				afterStop = () => {
					mode = 'STOPPED'
					if (change === 'adult') uri = 'adult'
					if (change === 'level') volume = 5
				}
				const result = driver.apply(initial.generation, 'child', {
					stop: true,
					restore: { from: 0, to: 8 },
					until: Date.now() + 2000,
				})
				if (change === 'none') await result
				else await assert.rejects(result)
				assert.equal(writes - before, change === 'none' ? 2 : 1)
				assert.equal(volume, change === 'none' ? 8 : change === 'adult' ? 0 : 5)
			},
		)
	await t.test(
		'only explicit play intent can resume a paused receiver',
		async () => {
			mode = 'PAUSED_PLAYBACK'
			uri = 'child'
			volume = 8
			for (const intent of ['volume', 'seek', 'renew', 'play']) {
				const g = (await driver.inspect()).generation
				await driver.apply(g, uri, {
					uri,
					ms: 12000,
					volume: 6,
					playing: true,
					intent,
					renew: intent === 'renew',
					until: Date.now() + 3000,
				})
				assert.equal(plays, intent === 'play' ? 1 : 0)
			}
		},
	)
	await t.test(
		'a reset during the initial seek cancels explicit start',
		async () => {
			for (const reset of [true, false]) {
				uri = ''
				mode = 'STOPPED'
				volume = 8
				plays = 0
				onSeek = () => {
					position = reset ? '0:00:00' : '0:00:12'
				}
				const g = (await driver.inspect()).generation
				const result = driver.apply(g, null, {
					uri: 'child',
					ms: 12000,
					volume: 8,
					playing: true,
					intent: 'start',
					until: Date.now() + 3000,
				})
				if (reset) await assert.rejects(result)
				else await result
				assert.equal(plays, reset ? 0 : 1)
			}
		},
	)
	await t.test('only the root device UDN proves identity', async () => {
		device =
			'<root><device><UDN>uuid:TEST</UDN><deviceList><device><UDN>uuid:MEDIA</UDN></device></deviceList></device></root>'
		await driver.inspect()
		device = device
			.replace('uuid:TEST', 'uuid:OTHER')
			.replace('uuid:MEDIA', 'uuid:TEST')
		await assert.rejects(driver.inspect())
	})
})

import { mediaReader } from './reader.mjs'
test('reader pins the NAS origin, approved range and socket, then fences an open ticket', async () => {
	const streams = new Map()
	const media = {
		url: 'https://mediarss.doddsfamily.us/test',
		size: 40,
		typeMime: 'audio/mpeg',
	}
	const state = {
		media,
		until: Date.now() + 5000,
		path: '/play-on/stream/test',
	}
	streams.set('speaker', state)
	let calls = 0
	const reader = mediaReader(streams, async (url, init) => {
		calls++
		assert.equal(url.href, media.url)
		assert.equal(init.redirect, 'error')
		assert.equal(init.headers.Range, 'bytes=5-8')
		return new Response('test', {
			status: 206,
			headers: { 'content-range': 'bytes 5-8/40', 'content-length': '4' },
		})
	})
	assert.equal(
		new TextDecoder().decode(await reader.read('speaker', 'test', 5, 4)),
		'test',
	)
	await assert.rejects(reader.read('other', 'test', 5, 4))
	await assert.rejects(reader.read('speaker', 'different', 5, 4))
	media.url = 'https://example.invalid/unapproved'
	await assert.rejects(reader.read('speaker', 'test', 5, 4))
	streams.clear()
	assert.throws(() => reader.info('speaker', 'test'))
	assert.equal(calls, 1)
})

test('one hour clock rollback invalidates the current session and stream', (t) => {
	const { start, host, live } = lab(t)
	start()
	const before = Date.now()
	const streams = new Map([
		[
			'den',
			{ until: before + 4000, path: '/play-on/stream/id', media: { size: 4 } },
		],
	])
	const reader = mediaReader(streams)
	reader.info('den', 'id')
	t.mock.method(Date, 'now', () => before - 3600000)
	host.tick()
	assert.equal(live.playing, false)
	assert.throws(() => reader.info('den', 'id'))
})
for (const poll of [false, true])
	test('external stop at 68/70 is terminal, parent poll ' + poll, (t) => {
		const { start, host, live, parent, writes } = lab(t)
		start()
		live.ms = 68000
		host.tick()
		live.playing = false
		live.mode = 'STOPPED'
		const count = writes.length
		if (poll) parent({ kind: 'listening' })
		host.tick()
		assert.equal(writes.length, count)
		assert.equal(parent({ kind: 'listening' }).items.length, 0)
	})
test('parent stop permits a second handoff only over the same stopped URI', (t) => {
	const { start, live, parent } = lab(t)
	start()
	parent({
		kind: 'manage',
		requestId: crypto.randomUUID(),
		change: { targets: parent({ kind: 'listening' }).items },
	})
	const revoked = live.uri
	live.uri = 'other'
	assert.throws(start)
	live.uri = revoked
	live.mode = 'PLAYING'
	live.playing = true
	assert.throws(start)
	live.mode = 'STOPPED'
	live.playing = false
	assert.equal(start().active.playing, true)
	assert.notEqual(live.uri, revoked)
})
test('closed listening rows expire and database growth is capped', (t) => {
	const { db, host } = lab(t)
	db.exec("INSERT INTO listening_time VALUES('old','kid','book',1,1,1)")
	host.tick()
	assert.equal(
		db.prepare('SELECT count(*) AS n FROM listening_time').get().n,
		0,
	)
	assert.ok(db.prepare('PRAGMA max_page_count').get().max_page_count <= 16384)
})
test('oversize speaker responses cancel before draining', async () => {
	let cancelled = 0
	const send = async () =>
		new Response(
			new ReadableStream(
				{
					pull(c) {
						if (this.sent) c.close()
						else {
							this.sent = true
							c.enqueue(new Uint8Array(1048577))
						}
					},
					cancel() {
						cancelled++
					},
				},
				{ highWaterMark: 0 },
			),
		)
	const output = sonos(
		{ id: 'den', host: '192.168.1.2', udn: 'uuid:TEST', household: 'test' },
		send,
	)
	await assert.rejects(output.inspect())
	assert.ok(cancelled > 0)
})
test('failed retention cannot veto a policy stop', (t) => {
	const { db, start, assignment, host, live } = lab(t)
	start()
	db.exec(`INSERT INTO listening_time VALUES('old','kid','book',1,1,1);
 CREATE TRIGGER keep_history BEFORE DELETE ON listening_time BEGIN SELECT RAISE(ABORT,'failure'); END`)
	assignment.policy.rules = []
	host.tick()
	assert.equal(live.playing, false)
	assert.equal(db.prepare('SELECT count(*) AS n FROM play_sessions').get().n, 0)
})
test('speaker pilot rejects a repeat command and a stale play after an external stop', (t) => {
	const { start, playerRun, live } = lab(t)
	const { active } = start()
	assert.throws(() =>
		playerRun({ action: 'repeat', revision: active.revision, value: 1 }),
	)
	live.mode = 'STOPPED'
	live.playing = false
	assert.throws(() => playerRun({ action: 'play', revision: active.revision }))
})
test('no renewal or automatic repeat after a rollback even when the clock is restored', (t) => {
	const { start, host, live, db } = lab(t)
	start()
	const before = Date.now()
	const mocked = t.mock.method(Date, 'now', () => before - 3600000)
	host.tick()
	mocked.mock.restore()
	host.tick()
	assert.equal(live.playing, false)
	assert.equal(db.prepare('SELECT count(*) AS n FROM play_sessions').get().n, 0)
})

function parentStop(parent) {
	return parent({
		kind: 'manage',
		requestId: crypto.randomUUID(),
		change: { targets: parent({ kind: 'listening' }).items },
	})
}
test('SQLite cannot veto an emergency stop even with all writes disabled', (t) => {
	const { db, start, live, host, assignment } = lab(t)
	start()
	db.exec('PRAGMA query_only=ON')
	assignment.policy.rules = []
	host.tick()
	assert.equal(live.playing, false)
	db.exec('PRAGMA query_only=OFF')
	host.tick()
	assert.equal(db.prepare('SELECT count(*) AS n FROM play_sessions').get().n, 0)
})
test('authenticated parent Stop with unavailable receipt storage', (t) => {
	const { db, start, live, parent } = lab(t)
	start()
	db.exec('PRAGMA query_only=ON')
	try {
		parentStop(parent)
	} catch {}
	assert.equal(live.playing, false)
})
test('paused Stop clears transport for the next handoff', (t) => {
	const { start, live, parent, playerRun } = lab(t)
	playerRun({ action: 'pause', revision: start().active.revision })
	parentStop(parent)
	assert.equal(live.mode, 'STOPPED')
	assert.ok(start().active.playing)
})
test('the trusted placement controls Office clearance, even with another target id', (t) => {
	const { start, assignment, host, live } = lab(t)
	assignment.policy.targets[0].room = 'Office'
	assignment.policy.rules[0].room = 'Office'
	assert.throws(start)
	assignment.office = {
		subscribed: true,
		recording: false,
		until: Date.now() + 3500,
	}
	assert.ok(start().active.playing)
	assignment.office.recording = true
	host.tick()
	assert.equal(live.playing, false)
})
for (const changed of [true, false])
	test('fade restoration respects changed volume ' + changed, (t) => {
		const { start, host, live, assignment } = lab(t)
		const now = Date.now()
		t.mock.method(Date, 'now', () => now)
		assignment.policy.rules[0].expiresAt = now + 100
		start()
		assert.equal(live.volume, 0)
		if (changed) live.volume = 4
		assignment.policy.rules = []
		host.tick()
		assert.equal(live.volume, changed ? 4 : 12)
	})

import { roomController } from './controller.mjs'
import { deadline } from './limits.mjs'
test('delayed admission is fenced before mutation and cannot remove a successor', async () => {
	for (const reason of ['timeout', 'revocation']) {
		const entered = Promise.withResolvers()
		const resume = Promise.withResolvers()
		const writes = []
		const streams = new Map()
		const run = roomController(
			{
				async apply(_g, _previous, cmd, current) {
					if (cmd.id === 1) {
						entered.resolve()
						await resume.promise
					}
					if (current()) writes.push(cmd.id)
				},
			},
			streams,
			'den',
		)
		let alive = true
		const apply = (id) =>
			run(
				'apply',
				[1, null, { id, stamp: deadline(Date.now() + 2000) }],
				() => id !== 1 || alive,
			)
		const delayed = apply(1)
		await entered.promise
		if (reason === 'timeout') alive = false
		else await run('revoke', [], () => true)
		const next = apply(2)
		assert.equal(streams.get('den')?.current() ?? false, false)
		resume.resolve()
		await assert.rejects(delayed)
		await next
		assert.deepEqual(writes, [2])
		assert.equal(streams.get('den').id, 2)
	}
})
test('tablet stop with a read-only database cannot be vetoed by receipt or progress writes', (t) => {
	const { start, live, playerRun, db } = lab(t)
	const { active } = start()
	db.exec('PRAGMA query_only=ON')
	try {
		playerRun({ action: 'stop', revision: active.revision })
	} catch {}
	assert.equal(live.playing, false)
})
test('seeded interleavings never restart stopped audio or change a takeover', (t) => {
	let seed = 73193,
		now = Date.now()
	const pick = (n) =>
		((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) >>> 8) % n
	t.mock.method(Date, 'now', () => now)
	const seen = new Set()
	for (let iteration = 0; iteration < 128; iteration++) {
		const x = lab(t)
		let host = x.host
		const end = now + 800
		x.assignment.policy.rules[0].expiresAt = end
		x.start()
		let terminal = false,
			adult = false
		for (let step = 0; step < 12; step++) {
			now += 100
			const event = pick(10)
			seen.add(event)
			const before = x.writes.length
			if (event === 0) x.faults.offline = true
			if (event === 1) x.faults.offline = false
			if (event === 2) x.db.exec('PRAGMA query_only=ON')
			if (event === 3) x.db.exec('PRAGMA query_only=OFF')
			if (event === 4) x.faults.timeout = true
			if (event === 5 && !adult) {
				x.live.mode = 'STOPPED'
				x.live.playing = false
				terminal = true
			}
			if (event === 6 && step > 1) {
				x.live.uri = 'adult'
				x.live.mode = 'PLAYING'
				x.live.playing = true
				adult = true
			}
			if (event === 7) {
				x.db.exec('PRAGMA query_only=OFF')
				host = x.open()
			}
			if (event === 8) x.assignment.policy.rules = []
			if (now >= end) {
				// The physical cutoff is observable only while the receiver is reachable.
				x.faults.offline = false
				x.faults.timeout = false
			}
			host.tick()
			if (adult) {
				assert.equal(x.writes.length, before)
				assert.equal(x.live.playing, true)
			} else {
				if (terminal || now >= end) assert.equal(x.live.playing, false)
				if (!x.live.playing) terminal = true
			}
		}
	}
	assert.equal(seen.size, 10)
})

for (const action of ['stop', 'pause'])
	test(action + ' survives the first failed observation', (t) => {
		const { start, playerRun, faults, host, live, writes } = lab(t)
		const { active } = start()
		faults.offline = true
		assert.throws(() => playerRun({ action, revision: active.revision }))
		faults.offline = false
		for (let i = 0; i < 10; i++) host.tick()
		assert.equal(live.playing, false)
		assert.equal(writes.filter((w) => w.renew).length, 0)
	})
test('a renewal cannot replace a lease that expired during inspection', (t) => {
	const { start, host, faults, writes, live } = lab(t)
	let at = Date.now()
	t.mock.method(Date, 'now', () => at)
	t.mock.method(process.hrtime, 'bigint', () => BigInt(at) * 1000000n)
	start()
	faults.pending = true
	const expires = writes[0].until
	at = expires - 100
	faults.onInspect = () => {
		at += 300
		delete faults.onInspect
	}
	host.tick()
	assert.equal(live.playing, false)
	assert.equal(writes.filter((w) => w.renew).length, 0)
})
test('an already stopped receiver at the unchanged fade level is restored', (t) => {
	const { start, assignment, live, host } = lab(t)
	const at = Date.now()
	t.mock.method(Date, 'now', () => at)
	assignment.policy.rules[0].expiresAt = at + 100
	start()
	assert.equal(live.volume, 0)
	live.mode = 'STOPPED'
	live.playing = false
	host.tick()
	assert.equal(live.volume, 12)
})
