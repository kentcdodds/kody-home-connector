// Stops remain revision- and ownership-bound even when SQLite cannot write.
// The issuer has already redeemed a single-use ticket. Retain a short local
// receipt during storage outages. A restart fences all existing sessions.
export function receipts(db) {
	db.exec(
		'CREATE TABLE IF NOT EXISTS play_receipts(id TEXT PRIMARY KEY,expires INTEGER NOT NULL)',
	)
	const claim = db.prepare('INSERT OR IGNORE INTO play_receipts VALUES(?,?)')
	const purge = db.prepare('DELETE FROM play_receipts WHERE expires < ?')
	const held = new Map()
	return (requestId, expires, t, stop) => {
		const id = requestId.toLowerCase()
		for (const [key, end] of held) if (end < t) held.delete(key)
		if (held.has(id)) throw Error('Already submitted')
		let changes
		try {
			purge.run(t - 60000)
			changes = claim.run(id, expires).changes
		} catch (error) {
			if (!stop || db.prepare('SELECT 1 FROM play_receipts WHERE id=?').get(id))
				throw error
			held.set(id, expires)
			return
		}
		if (!changes) throw Error('Already submitted')
	}
}
// The Home host verifies the signed action, actor, body, expiry and nonce
// before entry. Never expose this function as an unauthenticated listener.
export function playerTransport(
	db,
	service,
	verify,
	now,
	claim = receipts(db),
) {
	function snapshot(auth, item, returned) {
		const active = service.status(auth)
		const ended = !active && !returned ? service.lastReturn(auth) : null
		return {
			rooms: service.destinations(auth, active?.item ?? item),
			active,
			returned: returned ?? ended,
			remainingMs: ended
				? 0
				: active && active.remaining <= 300000
					? active.remaining
					: null,
		}
	}
	return (proof, request) => {
		const t = now()
		const { auth, expires } = verify(proof, request, t)
		if (!Number.isSafeInteger(expires) || expires <= t || expires > t + 30000)
			throw Error('Refresh Home')
		const {
			action,
			requestId,
			revision,
			destination,
			queue,
			value,
			playing,
			item,
		} = request
		if (action === 'status') return snapshot(auth, item)
		if (
			typeof requestId !== 'string' ||
			!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
				requestId,
			)
		)
			throw Error('Invalid request')
		claim(requestId, expires, t, action === 'stop' || action === 'pause')
		if (action === 'start') {
			service.start(auth, {
				room: destination,
				queue,
				ms: value,
				playing,
				repeat: request.repeat,
				shuffle: request.shuffle,
				original: request.original,
				sleep: request.sleep,
				index: request.index,
			})
			return snapshot(auth, queue[0])
		}
		if (action === 'stop') {
			const result = service.stopPlayer(auth, revision)
			return snapshot(auth, result.item, { ...result, playing: false })
		}
		if (action === 'pause') {
			const paused = service.pausePlayer(auth, revision)
			return snapshot(auth, paused.item)
		}
		const before = service.status(auth)
		if (!before || before.revision !== revision) throw Error('Refresh playback')
		const result = service.command(auth, revision, action, value)
		const returned =
			action === 'tablet'
				? {
						...before,
						...result,
						playing: action === 'tablet' && result.playing,
					}
				: undefined
		return snapshot(auth, before.item, returned)
	}
}
