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
	return (room, op, ...args) => {
		const buffer = new SharedArrayBuffer(op === 'refresh' ? 1048580 : 4096),
			flag = new Int32Array(buffer, 0, 1)
		thread.postMessage({ buffer, room, op, args })
		if (
			Atomics.wait(
				flag,
				0,
				0,
				op === 'apply' ? 4400 : op === 'refresh' ? 2100 : 1100,
			) === 'timed-out'
		)
			throw Error()
		const n = Atomics.load(flag, 0)
		if (n <= 0) throw Error()
		return JSON.parse(Buffer.from(buffer, 4, n).toString())
	}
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
		const owned = [state, state?.previous].find((s) => s && s.uri === live.uri)
		if (!owned)
			return {
				...live,
				owner: live.idle ? null : 'occupied',
				safe: true,
				solo: true,
				recording: false,
			}
		const ended =
			live.mode === 'STOPPED' &&
			owned.playing &&
			owned.started &&
			owned.ms >= owned.duration - 3000
		const ms = ended
			? owned.duration
			: live.mode === 'STOPPED'
				? owned.ms
				: live.ms
		const playedMs =
			owned.playedMs +
			(owned.started && owned.playing ? Math.max(0, now() - owned.at) : 0)
		if (owned === state)
			save(room, { ...owned, ms, at: now(), playedMs, playing: live.playing })
		return {
			...live,
			owner: owned.owner,
			item: owned.item,
			until: owned.until,
			playedMs,
			ms,
			ended,
			solo: true,
			safe: true,
			recording: false,
		}
	}
	return {
		inspect,
		apply(room, generation, cmd) {
			const prior = saved(room)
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
				uri,
				media,
			})
			save(room, { ...state, started: true })
		},
		stop(room, key, generation, item) {
			const prior = saved(room)
			const match = [prior, prior?.previous].find(
				(s) => s && s.owner === key && s.item === item,
			)
			if (!match) throw Error()
			call(room, 'apply', generation, match.uri, {
				stop: true,
				until: now() + 1500,
			})
		},
		revoke(room) {
			call(room, 'revoke')
		},
		release(room) {
			call(room, 'revoke')
			db.prepare('DELETE FROM receivers WHERE room=?').run(room)
		},
	}
}
