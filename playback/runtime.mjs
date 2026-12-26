import { bridge } from './bridge.mjs'
import { playback } from './sessions.mjs'
import { housePermit } from './permissions.mjs'
import { evaluateHouse } from './house-policy.ts'
import { receiver } from './output.mjs'
export function supervisor(db, config, call, send = fetch) {
	const snapshots = new Map()
	const renewing = new Set()
	db.exec(
		`CREATE TABLE IF NOT EXISTS listening_time(session TEXT PRIMARY KEY,player TEXT,item TEXT,observed INTEGER,until INTEGER,closed INTEGER)`,
	)
	function active(player) {
		const grant = snapshots.get(player)
		if (!grant || grant.expires <= Date.now()) throw Error()
		return grant
	}
	function catalog(player, item) {
		const entry = active(player).items.find((entry) => entry.id === item)
		if (
			!entry ||
			!Number.isSafeInteger(entry.until) ||
			entry.until <= Date.now()
		)
			return null
		return entry
	}
	const output = receiver(db, config.listen, call, (cmd) =>
		catalog(cmd.player, cmd.item),
	)
	function update(player, previous, fresh) {
		if (
			fresh.player !== player ||
			fresh.assignment?.who?.device !== player ||
			!Number.isSafeInteger(fresh.expires) ||
			fresh.expires > Date.now() + 10000 ||
			fresh.expires <= Date.now() ||
			fresh.assignment.policy.revision < previous.assignment.policy.revision
		)
			throw Error()
		if (snapshots.get(player) === previous)
			snapshots.set(player, { ...fresh, lease: previous.lease })
	}
	const service = playback(db, {
		refresh(player) {
			const previous = active(player)
			if (!previous.lease) throw Error()
			update(player, previous, call(null, 'refresh', previous.lease))
		},
		now: Date.now,
		identify: (a) => a,
		rooms: () => config.rooms,
		permit: housePermit(evaluateHouse, (player) => active(player).assignment),
		catalog,
		allowance: {
			reserve(player, item, key, playing, deadline) {
				const until = Math.min(
					active(player).expires,
					catalog(player, item).until,
					deadline,
				)
				db.prepare(
					'INSERT INTO listening_time VALUES(?,?,?,0,?,0) ON CONFLICT(session) DO UPDATE SET item=excluded.item,until=excluded.until',
				).run(key, player, item, until)
				return until
			},
			observe(key, ms) {
				db.prepare(
					'UPDATE listening_time SET observed=max(observed,?) WHERE session=?',
				).run(ms, key)
			},
			close(key) {
				db.prepare('UPDATE listening_time SET closed=1 WHERE session=?').run(
					key,
				)
			},
		},
		output,
	})
	const current = (player) =>
		db.prepare('SELECT 1 FROM play_sessions WHERE player=?').get(player)
	const run = bridge(db, service, ({ action, expires }) => {
		const { player, request } = action
		if (current(player)) {
			if (request.action === 'start') throw Error()
			const previous = active(player)
			if (
				action.assignment.policy.revision >= previous.assignment.policy.revision
			)
				previous.assignment = action.assignment
		} else snapshots.set(player, { ...action, expires })
	})
	async function refresh(player, previous) {
		renewing.add(player)
		try {
			const reply = await send(
				'https://doddsos--dodds-family.kody.run/api/playback/renew',
				{
					method: 'POST',
					headers: { 'x-playback-lease': previous.lease },
					credentials: 'omit',
					redirect: 'error',
					signal: AbortSignal.timeout(2500),
				},
			)
			if (reply.status !== 200 || reply.redirected) throw Error()
			const fresh = await reply.json()
			update(player, previous, fresh)
		} catch {
			if (snapshots.get(player) === previous) previous.expires = 0
		} finally {
			renewing.delete(player)
		}
	}
	function tick() {
		for (const [key, grant] of snapshots) {
			if (!current(key)) {
				snapshots.delete(key)
				continue
			}
			if (
				grant.lease &&
				!renewing.has(key) &&
				grant.expires - Date.now() < 6000 &&
				grant.expires > Date.now()
			)
				void refresh(key, grant)
		}
		service.tick()
	}
	// A process restart cannot inherit an online approval. Reconcile ownership
	// and stop by observation before accepting a new start.
	tick()
	return { run, tick }
}
