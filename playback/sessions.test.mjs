import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { playback } from './sessions.mjs'

function lab(t) {
	const db = new DatabaseSync(':memory:')
	t.after(() => db.close())
	const state = {
		time: Date.parse('2026-12-25T19:00:01Z'),
		until: Date.parse('2026-12-26T03:30:00Z'),
		remaining: 30000,
		paused: false,
		denied: new Set(),
		offline: new Set(),
		used: 0,
	}
	const rooms = [
		{ id: 'den', name: 'Den', kind: 'speaker' },
		{ id: 'loft', name: 'Loft', kind: 'speaker' },
	]
	const devices = Object.fromEntries(
		rooms.map(({ id }) => [
			id,
			{
				owner: null,
				idle: true,
				safe: true,
				solo: true,
				bounded: true,
				recording: false,
				volume: 50,
				generation: 1,
				playedMs: 0,
			},
		]),
	)
	const ledger = new Map()
	const ports = {
		now: () => state.time,
		permit: () => ({
			allowed: state.enabled === true,
			cap: 25,
			until: state.until,
		}),
		identify: (who) => ({
			id: who,
			role: ['mom', 'dad'].includes(who) ? 'parent' : 'player',
		}),
		rooms: () => rooms,
		catalog: (player, item) =>
			state.denied.has(item)
				? null
				: {
						approved: player === 'kid',
						kind: item,
						local: !state.offline.has(item),
						duration: 900000,
						chapters: [0, 40000],
						size: 4,
						read: (offset, len) =>
							Buffer.from('data').subarray(offset, offset + len),
					},
		allowance: {
			reserve(player, item, key, playing, deadline) {
				return state.paused
					? 0
					: Math.min(deadline, state.time + state.remaining)
			},
			observe(key, ms) {
				const delta = ms - (ledger.get(key) ?? 0)
				state.used += delta
				state.remaining -= delta
				ledger.set(key, ms)
			},
			close(key) {
				ledger.delete(key)
			},
		},
		output: {
			inspect(room) {
				if (state.offline.has(room)) throw Error()
				return { ...devices[room] }
			},
			apply(room, generation, cmd) {
				const d = devices[room]
				assert.equal(generation, d.generation)
				if (!d.owner) d.playedMs = 0
				Object.assign(d, cmd, {
					idle: false,
					ended: false,
					generation: generation + 1,
				})
			},
			stop(room, key) {
				const d = devices[room]
				assert.equal(key, d.owner)
				Object.assign(d, { owner: null, playing: false, idle: true })
			},
		},
	}
	function advance(ms) {
		for (const d of Object.values(devices)) {
			if (d.playing) {
				const elapsed = d.bounded ? Math.min(ms, d.until - state.time) : ms
				d.ms += elapsed
				d.playedMs += elapsed
			}
			if (d.bounded && d.until <= state.time + ms) d.playing = false
		}
		state.time += ms
	}
	state.enabled = true
	const open = () => playback(db, ports)
	const api = open()
	const start = (queue = ['book'], ms = 100) =>
		api.start('kid', { room: 'den', queue, ms })
	return {
		db,
		api,
		open,
		start,
		advance,
		state,
		d: devices.den,
		rooms,
		devices,
		ports,
	}
}
test('opt in, parents, caps and hours', (t) => {
	const { api, start, d, state } = lab(t)
	state.enabled = false
	assert.deepEqual(api.destinations('kid', 'book'), [])
	assert.throws(() => start())
	state.enabled = true

	const s = start()
	assert.equal(d.volume, 25)
	assert.throws(() => api.command('kid', s.revision, 'volume', 26))
	assert.throws(() => api.manage('kid', { targets: [s] }))
	api.manage('dad', { targets: [s] })
	assert.equal(d.owner, null)
	state.time = Date.parse('2026-12-26T03:30:00Z')
	assert.throws(() => start())
})
test('book resume, queue, chapters, read scope and restart', (t) => {
	const { api, start, d, advance, open, state } = lab(t)
	let s = start(['book', 'nas', 'rss', 'audio'])
	const ticket = d.path.split('/').pop()
	assert.equal(api.read('den', ticket, 1, 8).toString(), 'ata')
	assert.throws(() => api.read('loft', ticket, 0, 4))
	assert.throws(() => api.read('den', ticket, 0, 65537))
	const send = (action, v) => (s = api.command('kid', s.revision, action, v))
	advance(2000)
	send('chapter', 1)
	assert.equal(d.ms, 40000)
	const old = s.revision
	send('pause')
	advance(1000)
	assert.throws(() => api.command('kid', old, 'play'))
	assert.throws(() => api.read('den', ticket, 0, 1))
	send('play')
	send('volume', 15)
	assert.equal(d.volume, 15)
	send('next')
	assert.equal(d.item, 'nas')
	assert.throws(() => api.read('den', ticket, 0, 1))
	send('previous')
	assert.equal(d.ms, 40000)
	send('select', 2)
	assert.equal(d.item, 'rss')
	d.ended = true
	api.tick()
	assert.equal(d.item, 'nas')
	d.ended = true
	api.tick()
	assert.equal(d.item, 'audio')
	s = open().status('kid')
	send('seek', 20000)
	advance(1000)
	assert.deepEqual(send('tablet'), { item: 'audio', ms: 21000, playing: true })
	assert.equal(state.used, 3000)
	assert.equal(api.start('kid', { room: 'den', queue: ['book'] }).ms, 40000)
})
test('independent failures, guard, grouping, busy and denied queue', (t) => {
	const { api, start, d, state } = lab(t)
	state.offline.add('loft')
	for (const [field, v] of Object.entries({
		solo: false,
		idle: false,
		safe: false,
		recording: true,
	})) {
		const before = d[field]
		d[field] = v
		assert.throws(() => start())
		d[field] = before
	}
	assert.throws(() => start(['spotify']))
	state.offline.add('rss')
	assert.throws(() => start(['rss']))
	const s = start(['nas', 'book'])
	state.denied.add('book')
	assert.throws(() => api.command('kid', s.revision, 'next'))
	assert.equal(d.item, 'nas')
	d.owner = 'adult'
	api.tick()
	assert.equal(d.owner, 'adult')
})
for (const failure of [
	'pause',
	'revoked',
	'budget',
	'isolated',
	'group',
	'recording',
])
	test('unattended cutoff ' + failure, (t) => {
		const { api, start, d, state, advance } = lab(t)
		state.remaining = 2500
		start()
		advance(1000)
		if (failure === 'pause') state.paused = true
		if (failure === 'revoked') state.denied.add('book')
		if (failure === 'group') d.solo = false
		if (failure === 'recording') d.recording = true
		if (failure === 'isolated') state.offline.add('den')
		api.tick()
		advance(8000)
		assert.equal(d.playing, false)
		state.offline.clear()
		api.tick()
		assert.equal(
			state.used,
			['budget', 'isolated', 'group', 'recording'].includes(failure)
				? 2500
				: 1000,
		)
	})
for (const type of ['movie', 'episode'])
	test('foreground Jellyfin ' + type, (t) => {
		const { open, ports, rooms, d, state, advance } = lab(t)
		rooms[0].kind = 'tv'
		const catalog = ports.catalog
		ports.catalog = (p, i) => ({ ...catalog(p, i), type })
		const api = open(),
			start = (queue) => api.start('kid', { room: 'den', queue, ms: 100 })
		const apply = ports.output.apply
		ports.output.apply = (...args) => {
			apply(...args)
			d.page = 'player'
		}
		Object.assign(d, {
			awake: true,
			allowed: true,
			foreground: true,
			page: 'photos',
		})
		for (const [field, v] of Object.entries({
			awake: false,
			allowed: false,
			foreground: false,
			page: 'art',
			idle: false,
		})) {
			const old = d[field]
			d[field] = v
			assert.throws(() => start(['jellyfin']))
			d[field] = old
		}
		assert.throws(() => start(['book']))
		state.offline.add('jellyfin')
		assert.throws(() => start(['jellyfin']))
		state.offline.clear()
		let s = start(['jellyfin'])
		assert.equal(d.playing, true)
		advance(1200)
		assert.equal(api.status('kid').ms, 1300)
		for (const a of ['pause', 'seek', 'play'])
			s = api.command('kid', s.revision, a, 32000)
		assert.equal(d.ms, 32000)
		assert.equal(
			api.read('den', d.path.split('/').pop(), 1, 2).toString(),
			'at',
		)
		api.command('kid', s.revision, 'stop')
		assert.equal(d.playing, false)
		d.page = 'watch'
		start(['jellyfin'])
		d.foreground = false
		api.tick()
		assert.equal(d.owner, null)
	})
for (const instant of [
	'2026-03-09T02:30:00Z',
	'2026-11-02T03:30:00Z',
	'2026-12-26T03:30:00Z',
])
	test('Denver 20:29:59 to 20:30:00 ' + instant, (t) => {
		const { api, start, d, state, advance, open } = lab(t)
		const end = Date.parse(instant)
		state.until = end
		state.time = end - 1000
		const s = start(['book', 'nas'])
		assert.equal(d.fadeAt, end - 3000)
		assert.equal(d.until, end)
		assert.equal(s.remaining, 1000)
		advance(1000)
		d.ended = true
		assert.throws(() => api.command('kid', s.revision, 'next'))
		assert.throws(() => api.command('kid', s.revision, 'pause'))
		assert.throws(() => start())
		open().tick()
		assert.equal(d.item, 'book')
		assert.equal(d.playing, false)
		assert.equal(api.resume('kid', 'book'), 1100)
		assert.equal(api.status('kid'), null)
	})
test('recheck permission extension, reduction and withdrawal after restart', (t) => {
	const { api, start, d, state, advance, open } = lab(t)
	state.time = state.until - 1000
	start()
	state.until += 900000
	api.tick()
	advance(1000)
	open().tick()
	assert.equal(d.playing, true)
	state.enabled = false
	api.tick()
	assert.equal(d.owner, null)
	assert.throws(() => start())
})
test('parent sees active sessions, alias resolution, no stale volume or ambiguous stop', (t) => {
	const { api, start, d, rooms, advance } = lab(t)
	const s = start()
	rooms[0].aliases = ['reading']
	assert.throws(() => api.listening('kid'))
	advance(600)
	assert.equal(api.listening('mom').items[0].ms, 700)
	assert.equal(
		api.manage('dad', { targets: [s], volume: 10 }).results[0].volume,
		10,
	)
	assert.equal(d.ms, 700)
	assert.throws(() => api.manage('mom', { targets: [s], volume: 9 }))
	const target = { room: 'Reading', revision: api.status('kid').revision }
	rooms[1].aliases = ['reading']
	assert.throws(() => api.manage('mom', { targets: [target] }))
	rooms[1].aliases = []
	assert.equal(
		api.manage('mom', { targets: [target] }).results[0].state,
		'stopped',
	)
	assert.equal(d.owner, null)
})

import { serveItem } from './stream.mjs'
test('stream single-item ranges, wrong peer, stop during in-flight NAS read and revocation', async (t) => {
	const { ports, open, d, state } = lab(t)
	const prior = ports.catalog
	let delay = false,
		complete
	ports.catalog = (p, i) => ({
		...prior(p, i),
		typeMime: 'audio/mp4',
		read: (at, n) =>
			delay
				? new Promise((done) => {
						complete = done
					})
				: prior(p, i).read(at, n),
	})
	const api = open()
	const s = api.start('kid', { room: 'den', queue: ['book'] })
	const req = (range, room = 'den', path = d.path) =>
		serveItem(
			api,
			room,
			new Request('https://fixture.invalid' + path, { headers: { range } }),
		)
	const slice = req('bytes=1-2')
	assert.equal(slice.status, 206)
	assert.equal(slice.headers.get('Content-Range'), 'bytes 1-2/4')
	assert.equal(await slice.text(), 'at')
	assert.equal(await req('bytes=-2').text(), 'ta')
	assert.equal(req('bytes=4-').status, 416)
	assert.equal(req('bytes=0-', 'loft').status, 404)
	assert.equal(req('bytes=0-', 'den', d.path + '?other=1').status, 404)
	state.denied.add('book')
	assert.equal(req('bytes=0-').status, 404)
	state.denied.clear()
	delay = true
	const pending = req('bytes=0-').arrayBuffer()
	await new Promise((resolve) => setImmediate(resolve))
	api.manage('dad', { targets: [s] })
	complete(Buffer.from('data'))
	await assert.rejects(pending, /Playback ended/)
	assert.equal(req('bytes=0-').status, 404)
})

import { playerTransport } from './transport.mjs'
test('authenticated tablet handoff keeps position and rejects expired and replayed intents after restart', (t) => {
	const { api, db, open, state, advance, d } = lab(t)
	const bind = (service) =>
		playerTransport(
			db,
			service,
			(proof) => ({ auth: 'kid', expires: proof }),
			() => state.time,
		)
	const submit = bind(api)
	const proof = state.time + 15000
	const start = {
		requestId: crypto.randomUUID(),
		action: 'start',
		destination: 'den',
		queue: ['book', 'rss'],
		value: 4300,
		playing: true,
	}
	assert.throws(() => submit(state.time, start))
	const { active } = submit(proof, start)
	advance(1200)
	const reboot = bind(open())
	assert.equal(
		reboot(proof, { action: 'status', item: 'book' }).active.ms,
		5500,
	)
	const back = reboot(proof, {
		action: 'tablet',
		requestId: crypto.randomUUID(),
		revision: active.revision,
	})
	assert.equal(back.returned.ms, 5500)
	assert.deepEqual(back.returned.queue, start.queue)
	assert.equal(back.active, null)
	assert.throws(() => reboot(proof, start), /Already submitted/)
	assert.equal(d.owner, null)
})

test('a tablet reconnecting after cutoff gets the last observed position once it can read the title', (t) => {
	const { api, db, state, start, advance, open } = lab(t)
	state.until = state.time + 2000
	start(['book'], 12345)
	advance(2000)
	api.tick()
	const read = playerTransport(
		db,
		open(),
		() => ({ auth: 'kid', expires: state.time + 5000 }),
		() => state.time,
	)
	const reply = read(null, { action: 'status', item: 'book' })
	assert.equal(reply.active, null)
	assert.equal(reply.returned.ms, 14345)
	assert.equal(reply.returned.playing, false)
	assert.equal(reply.remainingMs, 0)
	state.denied.add('book')
	assert.equal(read(null, { action: 'status', item: 'book' }).returned, null)
})

test('uncertain speaker stop reconciles only while still ours', (t) => {
	const { api, ports, start, open, d, advance } = lab(t)
	const s = start()
	let calls = 0
	ports.output.stop = () => {
		calls++
		throw Error()
	}
	assert.equal(api.manage('mom', { targets: [s] }).results[0].state, 'unknown')
	const reboot = open()
	reboot.tick()
	advance(5000)
	assert.equal(d.playing, false)
	d.owner = 'adult'
	d.playing = true
	reboot.tick()
	assert.equal(calls, 2)
	assert.equal(d.playing, true)
	assert.equal(reboot.status('kid'), null)
})
test('permission change during allowance reservation prevents first dispatch', (t) => {
	const { ports, state, start, d } = lab(t)
	const reserve = ports.allowance.reserve
	ports.allowance.reserve = (...args) => {
		state.enabled = false
		return reserve(...args)
	}
	assert.throws(() => start())
	assert.equal(d.owner, null)
	assert.equal(d.generation, 1)
})

test('ordinary Sonos fades, survives outage and reboot, never starts the next track', (t) => {
	const { state, d, start, advance, api, open } = lab(t)
	d.bounded = false
	state.time = state.until - 3000
	start(['book', 'rss'])
	advance(2000)
	api.tick()
	assert.equal(d.volume, 8)
	state.offline.add('den')
	advance(1000)
	api.tick()
	advance(1600)
	assert.equal(d.playing, true)
	assert.equal(d.item, 'book')
	state.offline.clear()
	open().tick()
	assert.equal(d.playing, false)
	assert.equal(api.resume('kid', 'book'), 4700)
})
test('lost parent stop while offline fences further playback, protects new owner', (t) => {
	const { state, d, start, advance, api, open } = lab(t)
	d.bounded = false
	const s = start()
	state.offline.add('den')
	assert.equal(api.manage('mom', { targets: [s] }).results[0].state, 'unknown')
	state.offline.clear()
	assert.throws(() => api.command('kid', s.revision, 'play'))
	d.owner = 'adult'
	advance(1000)
	open().tick()
	assert.equal(d.playing, true)
	assert.equal(d.owner, 'adult')
})
test('Spotify pins one approved track, one account and no stream path', (t) => {
	const { ports, open, d, advance } = lab(t)
	const track = 'A'.repeat(22)
	const item = 'spotify_' + track
	const approval = {
		account: 'shared',
		track,
		connected: true,
		bound: true,
		premium: true,
		explicitBlocked: true,
		available: true,
		privatePool: true,
		explicit: false,
	}
	ports.catalog = (player) => ({
		approved: true,
		kind: 'spotify',
		duration: 200000,
		spotify: { player, ...approval },
	})
	const api = open()
	const start = () =>
		api.start('kid', { room: 'den', queue: [item, item], ms: 1234 })
	for (const key of [
		'connected',
		'bound',
		'premium',
		'explicitBlocked',
		'available',
		'privatePool',
		'explicit',
	]) {
		const previous = approval[key]
		delete approval[key]
		assert.throws(start)
		approval[key] = previous
	}
	const s = start()
	assert.equal(d.path, undefined)
	assert.deepEqual(d.spotify, { player: 'kid', track })
	assert.throws(() => api.start('sibling', { room: 'loft', queue: [item] }))
	advance(1000)
	assert.equal(api.command('kid', s.revision, 'tablet').ms, 2234)
	start()
	d.ended = true
	approval.privatePool = false
	api.tick()
	assert.equal(d.playing, false)
})

test('stop still protects the previous track after an interrupted transition', (t) => {
	const { api, ports, start, d, state } = lab(t)
	const s = start(['nas', 'book'])
	const reserve = ports.allowance.reserve
	ports.allowance.reserve = (...args) => {
		state.enabled = false
		return reserve(...args)
	}
	assert.throws(() => api.command('kid', s.revision, 'next'))
	assert.equal(d.item, 'nas')
	assert.equal(d.playing, false)
	assert.equal(api.status('kid'), null)
})
test('a temporarily unavailable usage ledger cannot prevent speaker stop', (t) => {
	const { api, ports, start, d, state, advance } = lab(t)
	d.bounded = false
	state.time = state.until - 1000
	start()
	ports.allowance.observe = () => {
		throw Error()
	}
	advance(1000)
	api.tick()
	assert.equal(d.playing, false)
})

for (const kind of ['speaker', 'tv']) {
	function cycle(t) {
		const { ports, open, rooms, d, state, advance } = lab(t)
		rooms[0].kind = kind
		Object.assign(d, {
			bounded: kind === 'tv',
			awake: true,
			allowed: true,
			foreground: true,
			page: 'watch',
		})
		const apply = ports.output.apply
		ports.output.apply = (...args) => {
			apply(...args)
			d.page = 'player'
		}
		const catalog = ports.catalog
		ports.catalog = (p, i) =>
			state.denied.has(i)
				? null
				: {
						...catalog(p, i),
						kind: kind === 'tv' ? 'jellyfin' : 'book',
						type: 'episode',
					}
		const api = open()
		const queue = ['first', 'second', 'third', 'second', 'last']
		api.start('kid', { room: 'den', queue, ms: 4532 })
		const status = () => open().status('kid')
		const send = (a, v) => api.command('kid', status().revision, a, v)
		const finish = () => {
			d.ended = true
			d.playing = false
			open().tick()
		}
		return { d, state, advance, finish, send, status, queue }
	}
	test(
		kind +
			' modes leave renderer alone, shuffle restores surviving occurrences across restart',
		(t) => {
			const { d, send, status, queue } = cycle(t)
			const before = structuredClone(d)
			send('shuffle', 1)
			assert.equal(status().shuffle, true)
			assert.equal(status().queue[0], 'first')
			send('repeat', 2)
			assert.deepEqual(d, before)
			assert.deepEqual(send('shuffle', 0).queue, queue)
			send('shuffle', 1)
			send('select', status().queue.indexOf('third'))
			assert.deepEqual(send('shuffle', 0).queue, [
				'first',
				'third',
				'second',
				'second',
				'last',
			])
			assert.equal(status().index, 1)
			assert.equal(status().repeat, 'one')
		},
	)
	test(
		kind +
			' manual next bypasses one, previous restarts or goes back, queue wraps',
		(t) => {
			const { send, finish, status, advance, state } = cycle(t)
			send('repeat', 2)
			advance(1000)
			finish()
			assert.equal(state.used, 1000)
			assert.equal(status().ms, 0)
			assert.equal(send('next').item, 'second')
			send('seek', 3000)
			assert.equal(send('previous').item, 'second')
			assert.equal(status().ms, 0)
			assert.equal(send('previous').item, 'first')
			send('repeat', 1)
			for (let i = 0; i < 5; i++) finish()
			assert.equal(status().index, 0)
			assert.equal(status().ms, 0)
			send('repeat', 0)
			for (let i = 0; i < 5; i++) finish()
			assert.equal(status(), null)
		},
	)
	for (const reason of [
		'sleep',
		'timer',
		'hours',
		'approval',
		'permission',
		'budget',
	])
		test(kind + ' repeat loses to ' + reason, (t) => {
			const { send, finish, status, state, advance, d } = cycle(t)
			send('repeat', 2)
			if (reason === 'sleep') send('sleep', -1)
			if (reason === 'timer') {
				state.remaining = 120000
				send('sleep', 1)
				for (let i = 0; i < 19; i++) {
					advance(3000)
					send('play')
				}
				advance(3000)
			}
			if (reason === 'hours') state.until = state.time
			if (reason === 'approval') state.denied.add('first')
			if (reason === 'permission') state.enabled = false
			if (reason === 'budget') state.remaining = 0
			const generation = d.generation
			finish()
			assert.equal(status(), null)
			assert.equal(d.generation, generation)
		})
}

test('moving a shuffled queue preserves its permutation and timer without reshuffling', (t) => {
	const { api, open, d } = lab(t)
	const args = {
		room: 'den',
		queue: ['book', 'rss', 'nas'],
		repeat: 'queue',
		shuffle: true,
		sleep: 120000,
	}
	assert.throws(() => api.start('kid', { ...args, original: [0, 0, 1] }))
	const s = api.start('kid', { ...args, original: [0, 2, 1] })
	assert.deepEqual(s.queue, args.queue)
	assert.equal(s.sleep, 120000)
	const initial = d.generation
	const result = open().command('kid', s.revision, 'shuffle', 0)
	assert.deepEqual(result.queue, ['book', 'nas', 'rss'])
	assert.equal(result.repeat, 'queue')
	assert.equal(d.generation, initial)
})

test('room queue editor accepts only surviving occurrence indices and rechecks undo', (t) => {
	const { api, start, open, state, d } = lab(t)
	const s = start(['book', 'nas', 'rss', 'nas'])
	const send = (a, v) => api.command('kid', open().status('kid').revision, a, v)
	const generation = d.generation
	for (const invalid of [[1, 1], [0, 1], [1, 4], ['book'], null])
		assert.throws(() => send('edit', invalid))
	assert.deepEqual(send('edit', [3, 1]).queue, ['book', 'nas', 'nas'])
	assert.throws(() => api.command('kid', s.revision, 'edit', []))
	state.denied.add('rss')
	assert.throws(() => send('undo'))
	state.denied.clear()
	assert.deepEqual(send('undo').queue, s.queue)
	send('shuffle', 1)
	send('edit', [])
	assert.deepEqual(send('shuffle', 0).queue, ['book'])
	assert.equal(d.generation, generation)
})

test('queue resumes an unfinished book and restarts a completed occurrence', (t) => {
	const { api, start, d } = lab(t)
	const s = start(['book'], 23456)
	api.command('kid', s.revision, 'tablet')
	start(['nas', 'book', 'rss', 'book'])
	d.ended = true
	api.tick()
	assert.equal(d.item, 'book')
	assert.equal(d.ms, 23456)
	d.ms = 900000
	d.ended = true
	api.tick()
	assert.equal(d.item, 'rss')
	d.ended = true
	api.tick()
	assert.equal(d.item, 'book')
	assert.equal(d.ms, 0)
})
