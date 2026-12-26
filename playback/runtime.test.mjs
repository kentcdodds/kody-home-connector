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
	return { start, playerRun, parent, writes, live, host, assignment, open }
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
