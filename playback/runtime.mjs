import { deadline, valid, json, elapsed } from './limits.mjs'
import { bridge } from './bridge.mjs'
import { playback } from './sessions.mjs'
import { housePermit } from './permissions.mjs'
import { evaluateHouse } from './house-policy.ts'
import { receiver } from './output.mjs'
export function supervisor(db, config, call, send = fetch) {
	db.exec('PRAGMA max_page_count=16384')
	const snapshots = new Map()
	const renewing = new Set()
	db.exec(
		`CREATE TABLE IF NOT EXISTS listening_time(session TEXT PRIMARY KEY,player TEXT,item TEXT,observed INTEGER,until INTEGER,closed INTEGER)`,
	)
	function active(player) {
		const grant = snapshots.get(player)
		if (!grant || !valid(grant.stamp) || grant.expires <= Date.now()) {
			snapshots.delete(player)
			throw Error()
		}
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
			!valid(previous.stamp) ||
			fresh.player !== player ||
			fresh.assignment?.who?.device !== player ||
			!Number.isSafeInteger(fresh.expires) ||
			fresh.expires > Date.now() + 10000 ||
			fresh.expires <= Date.now() ||
			fresh.assignment.policy.revision < previous.assignment.policy.revision
		)
			throw Error()
		if (snapshots.get(player) === previous)
			snapshots.set(player, {
				...fresh,
				stamp: deadline(fresh.expires),
				lease: previous.lease,
			})
	}
	const service = playback(db, {
		refresh(player) {
			const previous = active(player)
			if (!previous.lease) throw Error()
			update(player, previous, call(null, 'refresh', previous.lease))
		},
		now: () => Date.now(),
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
	const dispatch = bridge(db, service, ({ action, expires }) => {
		const { player, request } = action
		if (request.action === 'start' && recovering.size) throw Error()
		if (current(player)) {
			if (request.action === 'start') throw Error()
			const previous = active(player)
			if (
				action.assignment.policy.revision >= previous.assignment.policy.revision
			)
				previous.assignment = action.assignment
		} else
			snapshots.set(player, { ...action, expires, stamp: deadline(expires) })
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
			if (reply.status !== 200 || reply.redirected) {
				void reply.body?.cancel().catch(() => {})
				throw Error()
			}
			const fresh = await json(reply)
			update(player, previous, fresh)
		} catch {
			if (snapshots.get(player) === previous) previous.expires = 0
		} finally {
			renewing.delete(player)
		}
	}
	const recovering = new Set(
		db
			.prepare('SELECT player FROM play_sessions')
			.all()
			.map((row) => row.player),
	)
	function run(grant) {
		call.bound?.(elapsed() + 4800)
		try {
			return dispatch(grant)
		} finally {
			call.bound?.(Infinity)
		}
	}
	function tick() {
		for (const [key, grant] of snapshots) {
			if (!valid(grant.stamp) || !current(key)) {
				snapshots.delete(key)
				continue
			}
			if (
				grant.lease &&
				!renewing.has(key) &&
				grant.stamp.limit - elapsed() < 6000 &&
				grant.expires > Date.now()
			)
				void refresh(key, grant)
		}
		const end = elapsed() + 3000
		call.bound?.(end)
		try {
			service.tick(() => elapsed() < end)
		} finally {
			call.bound?.(Infinity)
		}
		for (const key of recovering) if (!current(key)) recovering.delete(key)
		// Housekeeping runs after supervision and can never veto a stop.
		try {
			db.prepare(
				'DELETE FROM listening_time WHERE session IN (SELECT session FROM listening_time WHERE closed=1 AND until<? LIMIT 128)',
			).run(Date.now() - 7 * 86400000)
		} catch {}
	}
	// A process restart cannot inherit an online approval. Reconcile ownership
	// and stop by observation before accepting a new start.
	tick()
	return { run, tick }
}
