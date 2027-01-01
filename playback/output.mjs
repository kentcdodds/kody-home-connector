import { deadline, elapsed } from './limits.mjs'
import { Worker } from 'node:worker_threads'
import { lan } from './sonos.mjs'
export function network(config) {
	if (!config.rooms.length)
		return () => {
			throw Error()
		}
	const { rooms, listen } = config
	if (
		!Number.isInteger(listen.port) ||
		listen.port < 1024 ||
		listen.port > 65535 ||
		rooms.length > 64
	)
		throw Error()
	lan(listen.host)
	for (const key of ['id', 'host', 'udn'])
		if (new Set(rooms.map((r) => r[key])).size !== rooms.length) throw Error()
	for (const room of rooms) {
		lan(room.host)
		if (
			room.kind !== 'speaker' ||
			!room.udn ||
			!room.household ||
			!room.name ||
			!room.id
		)
			throw Error()
	}
	const thread = new Worker(new URL('./network.mjs', import.meta.url), {
		workerData: config,
		resourceLimits: { maxOldGenerationSizeMb: 32 },
	})
	// Only the isolated supervisor waits. LAN reads continue independently.
	let passEnd = Infinity
	function rpc(room, op, ...args) {
		const wait = Math.min(
			passEnd - elapsed(),
			op === 'apply' ? 4400 : op === 'refresh' ? 2100 : 1100,
		)
		if (wait <= 0 && op !== 'revoke') throw Error()
		const buffer = new SharedArrayBuffer(op === 'refresh' ? 1048580 : 4096),
			flag = new Int32Array(buffer, 0, 1)
		thread.postMessage({ buffer, room, op, args })
		if (Atomics.wait(flag, 0, 0, Math.max(0, wait)) === 'timed-out') {
			// A worker late to resume can still see the cancellation synchronously.
			Atomics.store(flag, 0, -2)
			throw Error()
		}
		const n = Atomics.load(flag, 0)
		if (n <= 0) throw Error()
		return JSON.parse(Buffer.from(buffer, 4, n).toString())
	}
	rpc.bound = (end) => {
		passEnd = end
	}
	return rpc
}
export function receiver(db, listen, call, resolve, now = Date.now) {
	db.exec(
		'CREATE TABLE IF NOT EXISTS receivers(room TEXT PRIMARY KEY,state TEXT NOT NULL)',
	)
	const saved = (room) =>
		JSON.parse(
			db.prepare('SELECT state FROM receivers WHERE room=?').get(room)?.state ??
				'null',
		)
	const save = (room, s) =>
		db
			.prepare('INSERT OR REPLACE INTO receivers VALUES(?,?)')
			.run(room, JSON.stringify(s))
	function inspect(room) {
		const live = call(room, 'inspect')
		const state = saved(room)
		if (state?.revoked) {
			const idle =
				live.idle ||
				(state.uri === live.uri && live.mode === 'STOPPED' && !live.playing)
			return {
				...live,
				idle,
				owner: idle ? null : 'occupied',
				safe: true,
				solo: true,
				recording: false,
			}
		}
		const owned = [state, state?.previous].find((s) => s && s.uri === live.uri)
		if (!owned || owned.revoked)
			return {
				...live,
				owner: live.idle ? null : 'occupied',
				safe: true,
				solo: true,
				recording: false,
			}
		const terminal = live.mode === 'STOPPED' || live.mode === 'NO_MEDIA_PRESENT'
		const ms = terminal ? owned.ms : live.ms
		const playedMs =
			owned.playedMs +
			(owned.started && owned.playing ? Math.max(0, now() - owned.at) : 0)
		if (owned === state) {
			// Readback must remain available during storage failure. Persisting an
			// actual change of intent is still mandatory before starting or renewing.
			try {
				save(room, {
					...owned,
					previous: undefined,
					ms,
					at: now(),
					playedMs,
					playing: live.playing,
				})
			} catch {}
		}
		return {
			...live,
			owner: owned.owner,
			previous: owned !== state,
			item: owned.item,
			until: owned.until,
			playedMs,
			ms,
			terminal,
			solo: true,
			safe: true,
			recording: false,
		}
	}
	return {
		manualOnly: true,
		inspect,
		apply(room, generation, cmd) {
			let prior = saved(room)
			if (prior?.revoked && call(room, 'inspect').idle) prior = null
			const media = resolve(cmd)
			if (!media?.url || !cmd.path || cmd.until <= now()) throw Error()
			const uri = 'http://' + listen.host + ':' + listen.port + cmd.path
			const state = {
				owner: cmd.owner,
				item: cmd.item,
				ms: cmd.ms,
				duration: media.duration,
				at: now(),
				playing: cmd.playing,
				playedMs: prior?.playedMs ?? 0,
				until: cmd.until,
				uri,
			}
			save(room, { ...state, previous: prior })
			call(room, 'apply', generation, prior?.uri ?? null, {
				...cmd,
				stamp: deadline(cmd.until),
				replacing: !!prior?.revoked,
				uri,
				media,
			})
			// Keep both candidate URIs until inspection confirms the transition.
			save(room, { ...state, started: true, previous: prior })
		},
		stop(room, key, generation, item, restore, uri) {
			const prior = saved(room)
			const match = [prior, prior?.previous].find(
				(s) => s && s.owner === key && s.item === item && s.uri === uri,
			)
			if (!match) throw Error()
			call(room, 'apply', generation, match.uri, {
				stop: true,
				restore,
				until: now() + 1500,
			})
		},
		revoke(room) {
			call(room, 'revoke')
		},
		release(room, key, uri) {
			call(room, 'revoke')
			const prior = saved(room)
			const match = [prior, prior?.previous].find(
				(s) => s && s.uri === uri && (s.owner === key || s.revoked),
			)
			if (match) save(room, { uri: match.uri, revoked: true })
			else db.prepare('DELETE FROM receivers WHERE room=?').run(room)
		},
	}
}
