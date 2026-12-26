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
	const writes = []
	const call = (room, op, generation, uri, cmd) => {
		if (op === 'refresh')
			return { player, assignment, items, expires: Date.now() + 8000 }
		if (op === 'inspect') return { ...live }
		if (op === 'revoke') return
		assert.equal(generation, live.generation)
		assert.equal(uri || '', live.uri)
		writes.push(cmd)
		if (cmd.stop) {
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
	return { db, start, playerRun, parent, writes, live, host, assignment, open }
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
test('SOAP refuses a late takeover, group, identity change and unknown Office recording status', async () => {
	const room = {
		id: 'den',
		host: '192.168.1.2',
		udn: 'uuid:TEST',
		household: 'test',
	}
	let uri = 'child',
		extra = '',
		identity = 'test',
		writes = 0
	const send = async (url, init) => {
		assert.equal(init.redirect, 'error')
		const action = init.headers?.SOAPACTION.split('#')[1].slice(0, -1)
		const replies = {
			undefined: '<UDN>uuid:TEST</UDN>',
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
				'<CurrentTransportState>PLAYING</CurrentTransportState>',
			GetVolume: '<CurrentVolume>8</CurrentVolume>',
			GetPositionInfo: '<RelTime>0:00:12</RelTime>',
		}
		if (action === 'Stop') {
			writes++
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
	room.id = 'office'
	await assert.rejects(stop())
	assert.equal(writes, 0)
	room.id = 'den'
	await stop()
	assert.equal(writes, 1)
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
