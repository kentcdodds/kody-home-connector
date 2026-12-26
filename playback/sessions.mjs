// Private NAS module. Only the authenticated service supplies principals and
// resolves opaque catalog IDs. No URL, title or adapter error crosses this API.
import { editUpcoming, initialize, shuffle, transition } from './queue.mjs'
import { elapsed } from './limits.mjs'
import { randomUUID } from 'node:crypto'

// Keep the UUID wire format. The high 90 random bits identify a session,
// the low 32 bits count edits. Pause and Stop alone accept earlier revisions.
function bump(s) {
	const n = parseInt(s.revision.slice(-8), 16) + 1
	requireTrue(n <= 0xffffffff)
	s.revision = s.revision.slice(0, -8) + n.toString(16).padStart(8, '0')
}
function sameSession(s, revision) {
	return (
		typeof revision === 'string' &&
		revision.length === 36 &&
		revision.slice(0, -8) === s.revision.slice(0, -8) &&
		/^[a-f0-9]{8}$/.test(revision.slice(-8)) &&
		revision <= s.revision
	)
}

const refuse = () => {
	throw new Error('Playback unavailable')
}
const requireTrue = (value) => {
	if (value !== true) refuse()
}
const integer = (n, max) => Number.isSafeInteger(n) && n >= 0 && n <= max
const id = (value) =>
	typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
// reserve() must atomically reserve through until across ALL playback paths,
// keyed by session, and settle previous intervals idempotently on observation.
// The receiver must compare generation, ownership and safety locally at apply.
// Both ports below are synchronous local state machines, never network calls.
export function playback(
	db,
	{ now, identify, rooms, catalog, allowance, output, permit, refresh },
) {
	db.exec(`
    CREATE TABLE IF NOT EXISTS play_returns(player TEXT PRIMARY KEY,state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS play_sessions(player TEXT PRIMARY KEY, room TEXT UNIQUE, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS play_positions(player TEXT, item TEXT, ms INTEGER, PRIMARY KEY(player,item));
  `)
	const sql = (s) => db.prepare(s)
	const parse = (row) => row && initialize(JSON.parse(row.state))
	const current = (player) =>
		parse(sql('SELECT state FROM play_sessions WHERE player=?').get(player))
	const position = (player, item) =>
		sql('SELECT ms FROM play_positions WHERE player=? AND item=?').get(
			player,
			item,
		)?.ms ?? 0
	function save(s) {
		sql(
			'INSERT INTO play_sessions VALUES(?,?,?) ON CONFLICT(player) DO UPDATE SET room=excluded.room,state=excluded.state',
		).run(s.player, s.room, JSON.stringify(s))
	}
	// Treat volume as an observation, never an implicit target. A manual
	// change supersedes both the last write and any planned fade or restore.
	function observeVolume(s, level) {
		if (s.volume !== undefined && level !== s.volume) {
			if (level === s.previousVolume) s.writtenVolume = level
			else {
				s.manualLevel = true
				delete s.originalVolume
				delete s.writtenVolume
				delete s.fadeBase
			}
		}
		delete s.previousVolume
		s.volume = level
	}
	function observe(s, o = output.inspect(s.room)) {
		requireTrue(
			o.owner === s.key && o.item === s.item && integer(o.ms, s.duration),
		)
		s.ms = o.ms
		s.playing = o.playing === true
		observeVolume(s, o.volume)
		sql('INSERT OR REPLACE INTO play_positions VALUES(?,?,?)').run(
			s.player,
			s.item,
			s.ms === s.duration ? 0 : s.ms,
		)
		allowance.observe(s.key, o.playedMs)
		return o
	}
	let cursor = 0
	// A failed close stays fenced in this process. On restart every persisted
	// row is untrusted until observed and stopped, even if closing was not saved.
	const stopping = new Set()
	function persistClose(s) {
		try {
			save(s)
		} catch {
			if (s.kind !== 'speaker') throw Error()
		}
	}
	function stop(s) {
		if (!s) return
		// Invalidate delivery before attempting I/O. Retain a fence on ambiguity.
		s.closing = true
		stopping.add(s.key)
		output.revoke?.(s.room)
		persistClose(s)
		const o = output.inspect(s.room)
		if (o.owner === s.key) {
			const speaker = s.kind === 'speaker'
			// A transition may have been fenced after reservation but before the
			// adapter switched. Only the previously confirmed item is also ours.
			if (s.pending && s.previous && o.item === s.previous.item) {
				Object.assign(s, s.previous)
				delete s.previous
			}
			requireTrue(o.item === s.item)
			try {
				observe(s, o)
			} catch {
				// A budget or progress failure must never suppress a confirmed stop.
				s.playing = false
			}
			if (speaker) {
				requireTrue(
					o.solo === true &&
						o.recording === false &&
						o.safe === true &&
						o.item === s.item &&
						typeof o.playing === 'boolean',
				)
			}
			// Pause retains the URI. Stop it explicitly before releasing ownership.
			const restore =
				s.originalVolume !== undefined &&
				s.writtenVolume === o.volume &&
				s.originalVolume !== o.volume
					? { from: o.volume, to: s.originalVolume }
					: undefined
			if (
				!speaker ||
				o.playing ||
				o.mode === 'PAUSED_PLAYBACK' ||
				(restore && o.mode === 'STOPPED')
			) {
				requireTrue(speaker || !s.stopSent)
				s.stopSent = true
				persistClose(s)
				output.stop(s.room, s.key, o.generation, s.item, restore, o.uri)
				const after = output.inspect(s.room)
				requireTrue(
					after.owner === null ||
						(id(after.owner) && after.owner !== s.key) ||
						(speaker &&
							after.owner === s.key &&
							after.item === s.item &&
							after.playing === false &&
							after.mode !== 'PAUSED_PLAYBACK' &&
							(!restore || after.volume !== restore.from)),
				)
			}
		} else requireTrue(o.owner === null || id(o.owner))
		// Drop local ownership metadata only. This never writes to a device.
		output.release?.(s.room, s.key, o.uri)
		allowance.close(s.key)
		if (!s.pending && s.revision) {
			const result = { ...view(s), playing: false, remaining: 0 }
			sql('INSERT OR REPLACE INTO play_returns VALUES(?,?)').run(
				s.player,
				JSON.stringify(result),
			)
		}
		sql('DELETE FROM play_sessions WHERE player=?').run(s.player)
		stopping.delete(s.key)
		return {
			item: s.item,
			ms: s.ms,
			playing: s.playing,
			owned: o.owner === s.key,
		}
	}
	function access(s, action = 'play', volume) {
		requireTrue(!stopping.has(s.key))
		const room = rooms().find((x) => x.id === s.room)
		requireTrue(!!room)
		const media = catalog(s.player, s.item)
		requireTrue(
			media?.approved === true &&
				integer(media.duration, Number.MAX_SAFE_INTEGER) &&
				media.duration > 0,
		)
		if (output.manualOnly && media.typeMime)
			requireTrue(
				[
					'audio/mpeg',
					'audio/mpeg3',
					'audio/mp3',
					'audio/mp4',
					'audio/x-m4a',
					'audio/x-m4b',
				].includes(media.typeMime),
			)
		if (media.kind === 'spotify') {
			const a = media.spotify
			requireTrue(
				a?.player === s.player &&
					id(a.account) &&
					a.connected === true &&
					a.bound === true &&
					a.premium === true &&
					a.explicitBlocked === true &&
					a.available === true &&
					a.privatePool === true &&
					a.explicit === false &&
					/^[a-zA-Z0-9]{22}$/.test(a.track) &&
					s.item === 'spotify_' + a.track &&
					(!s.account || s.account === a.account),
			)
			requireTrue(
				!sql('SELECT state FROM play_sessions')
					.all()
					.some((row) => {
						const other = parse(row)
						return other.key !== s.key && other.account === a.account
					}),
			)
		} else requireTrue(media.local === true)
		if (room.kind === 'tv') {
			requireTrue(
				media.kind === 'jellyfin' && ['movie', 'episode'].includes(media.type),
			)
		} else
			requireTrue(
				room.kind === 'speaker' &&
					['nas', 'rss', 'book', 'audio', 'spotify'].includes(media.kind),
			)
		const r = permit({
			player: s.player,
			room: s.room,
			kind: room.kind,
			source: media.kind,
			action,
			volume,
			now: now(),
		})
		requireTrue(
			r?.allowed === true &&
				integer(r.cap, 100) &&
				Number.isSafeInteger(r.until) &&
				r.until > now(),
		)
		const o = output.inspect(s.room)
		requireTrue(
			(room.kind !== 'tv' || o.bounded === true) &&
				o.recording === false &&
				o.safe === true,
		)
		if (room.kind === 'tv') {
			requireTrue(
				o.awake === true &&
					o.allowed === true &&
					o.foreground === true &&
					(o.owner === s.key
						? o.page === 'player'
						: ['watch', 'photos'].includes(o.page)),
			)
		} else requireTrue(o.solo === true && !o.terminal)
		requireTrue(
			o.owner === s.key ||
				(o.owner === null && o.idle === true && s.fresh === true),
		)
		return { r, media, o, kind: room.kind }
	}
	function dispatch(s, renew = false, action = 'play', volume) {
		const priorUntil = s.until
		const intent = renew
			? 'renew'
			: s.fresh
				? 'start'
				: action === 'adjust'
					? 'volume'
					: action
		const verb = action === 'adjust' ? 'play' : action
		const { r, media, o, kind } = access(s, verb, volume)
		const mayPlay = ['start', 'play', 'next', 'previous', 'select'].includes(
			intent,
		)
		if (output.manualOnly && !mayPlay && intent !== 'pause')
			s.playing = o.playing
		if (
			output.manualOnly &&
			['volume', 'renew', 'pause', 'cancelSleep'].includes(intent)
		)
			s.ms = o.ms
		const t = now()
		const end = Math.min(
			r.until,
			media.end ?? Infinity,
			s.sleepUntil ?? Infinity,
		)
		const deadline = Math.min(t + 4000, end ?? Infinity)
		const until = allowance.reserve(
			s.player,
			s.item,
			s.key,
			s.playing,
			deadline,
		)
		requireTrue(integer(until, deadline) && until > t)
		s.kind = kind
		s.account = media.kind === 'spotify' ? media.spotify.account : undefined
		s.cap = r.cap
		s.end = end
		s.until = until
		s.duration = media.duration
		requireTrue(integer(s.ms, s.duration) && integer(o.volume, 100))
		observeVolume(s, o.volume)
		if (intent === 'start') s.volume = Math.min(r.cap, o.volume)
		if (intent === 'volume') {
			if (action === 'adjust') requireTrue(volume <= o.volume)
			s.volume = Math.min(volume, r.cap)
			if (s.volume !== o.volume) delete s.manualLevel
		}
		const fading =
			kind === 'speaker' && !s.manualLevel && s.playing && end - t <= 3000
		if (
			intent === 'cancelSleep' &&
			!fading &&
			s.fadeBase !== undefined &&
			s.writtenVolume === o.volume &&
			!s.manualLevel &&
			end - t > 3000
		)
			s.volume = Math.min(s.fadeBase, r.cap)
		if (fading) {
			s.fadeBase ??= s.volume
			s.volume = Math.min(s.volume, Math.round((s.fadeBase * (end - t)) / 3000))
		} else delete s.fadeBase
		if (kind === 'speaker' && s.volume !== o.volume) {
			s.originalVolume ??= o.volume
			s.previousVolume = s.writtenVolume
			s.writtenVolume = s.volume
		}
		const latest = access({ ...s, fresh: o.owner === null }, verb, volume)
		requireTrue(
			latest.media.kind === media.kind &&
				(latest.r.cap >= s.volume ||
					(s.manualLevel && s.volume === o.volume)) &&
				latest.r.until >= until &&
				latest.o.generation === o.generation &&
				latest.o.volume === o.volume &&
				(!priorUntil || priorUntil > now()) &&
				now() < until,
		)
		delete s.fresh
		s.pending = true
		save(s)
		requireTrue((!priorUntil || priorUntil > now()) && now() < until)
		output.apply(s.room, o.generation, {
			renew,
			intent,
			priorUntil,
			observedMs: o.ms,
			fading,
			player: s.player,
			owner: s.key,
			item: s.item,
			ms: s.ms,
			playing: s.playing,
			volume: s.volume,
			until,
			fadeAt:
				kind === 'speaker' && end !== null && end <= until ? end - 3000 : null,
			...(s.account
				? { spotify: { player: s.player, track: media.spotify.track } }
				: { path: '/play-on/stream/' + s.ticket }),
		})
		const requestedMs = s.ms
		const readback = observe(s)
		requireTrue(!readback.previous)
		if (intent === 'pause') {
			requireTrue(
				readback.playing === false &&
					(!output.manualOnly ||
						['PAUSED_PLAYBACK', 'STOPPED', 'NO_MEDIA_PRESENT'].includes(
							readback.mode,
						)),
			)
		}
		if (output.manualOnly) {
			if (readback.terminal) {
				s.pending = false
				stop(s)
				return view(s)
			}
			const at = elapsed()
			const reposition = ['seek', 'chapter'].includes(intent) || !!s.previous
			if (
				!readback.playing ||
				intent === 'start' ||
				reposition ||
				s.progressAt === undefined
			) {
				// A delayed read can still report the old chapter. Anchor a
				// reposition to its target, not the first transport response.
				s.progressMs = reposition ? requestedMs : s.ms
				s.progressAt = at
			} else {
				const advance = s.ms - s.progressMs
				const age = at - s.progressAt
				// Require two seconds of net progress, allowing for Sonos'
				// whole-second readings but ignoring stale pre-seek samples.
				if (advance >= 2000 && advance <= age + 1500) {
					s.progressMs = s.ms
					s.progressAt = at
				} else if (age >= 15000) {
					s.pending = false
					s.endReason = 'stalled'
					stop(s)
					return view(s)
				}
			}
		}
		requireTrue(
			integer(readback.volume, s.manualLevel ? 100 : r.cap) &&
				readback.until === until,
		)
		delete s.previous
		s.pending = false
		save(s)
		return view(s)
	}
	function view(s) {
		return {
			...(s.endReason && { endReason: s.endReason }),
			remaining: Math.max(0, s.end - now()),
			cap: s.cap,
			room: s.room,
			item: s.item,
			ms: s.ms,
			playing: s.playing,
			volume: s.volume,
			index: s.index,
			queue: s.queue.slice(),
			repeat: s.repeat,
			undo: !!s.undo,
			shuffle: s.shuffle,
			...(s.shuffle && {
				original: s.original.map((key) => s.order.indexOf(key)),
			}),
			sleep: s.sleepEnd
				? -1
				: s.sleepUntil
					? Math.max(0, s.sleepUntil - now())
					: 0,
			revision: s.revision,
		}
	}
	function child(auth) {
		const p = identify(auth)
		requireTrue(p?.role === 'player' && id(p.id))
		return p.id
	}
	function parent(auth) {
		requireTrue(identify(auth)?.role === 'parent')
	}
	function byRoom(room) {
		return parse(sql('SELECT state FROM play_sessions WHERE room=?').get(room))
	}
	function active(player, revision) {
		const s = current(player)
		requireTrue(
			!!s &&
				!s.pending &&
				!s.closing &&
				!stopping.has(s.key) &&
				s.until > now() &&
				(!s.sleepUntil || s.sleepUntil > now()) &&
				s.revision === revision,
		)
		requireTrue(!observe(s).terminal)
		return s
	}
	function guard(s, action, volume) {
		try {
			return dispatch(s, false, action, volume)
		} catch {
			const held = current(s.player)
			if (held?.key === s.key) {
				try {
					stop(held)
				} catch {}
			}
			refuse()
		}
	}
	return {
		lastReturn(auth) {
			const player = child(auth)
			const stored = sql('SELECT state FROM play_returns WHERE player=?').get(
				player,
			)
			const row = stored && JSON.parse(stored.state)
			if (
				!row ||
				current(player) ||
				catalog(player, row.item)?.approved !== true
			)
				return null
			return row
		},
		resume(auth, item) {
			const player = child(auth)
			requireTrue(catalog(player, item)?.approved === true)
			return position(player, item)
		},
		listening(auth) {
			parent(auth)
			const items = []
			for (const row of sql('SELECT state FROM play_sessions').all()) {
				const s = parse(row)
				const room = rooms().find((x) => x.id === s.room)
				if (!room) continue
				const entry = {
					room: s.room,
					name: room.name,
					kind: room.kind,
					revision: s.revision,
				}
				try {
					const observed = observe(s)
					const item = catalog(s.player, s.item)
					items.push({
						...entry,
						state:
							s.closing || s.pending
								? 'unknown'
								: s.playing
									? 'playing'
									: 'paused',
						title: item?.approved === true ? item.title : undefined,
						volume: observed.volume,
						ms: s.ms,
					})
				} catch {
					items.push({ ...entry, state: 'unknown' })
				}
			}
			return { items }
		},
		manage(auth, { targets, volume }) {
			parent(auth)
			requireTrue(
				Array.isArray(targets) && targets.length > 0 && targets.length <= 64,
			)
			requireTrue(
				volume === undefined || (targets.length === 1 && integer(volume, 100)),
			)
			const matches = targets.map(({ room, revision }) => {
				requireTrue(typeof room === 'string' && room.trim().length > 0)
				const choices = rooms().filter((x) =>
					[x.id, x.name, ...(x.aliases ?? [])].some(
						(n) => n.toLowerCase() === room.trim().toLowerCase(),
					),
				)
				requireTrue(choices.length === 1)
				const s = byRoom(choices[0].id)
				requireTrue(
					!!s &&
						(volume === undefined
							? sameSession(s, revision)
							: revision === s.revision),
				)
				return s
			})
			requireTrue(new Set(matches.map((s) => s.key)).size === matches.length)
			return {
				results: matches.map((s) => {
					try {
						if (volume === undefined) {
							const owned = stop(s)?.owned
							return { room: s.room, state: owned ? 'stopped' : 'released' }
						}
						active(s.player, s.revision)
						const observed = observe(s)
						requireTrue(volume <= observed.volume)
						bump(s)
						const updated = guard(s, 'adjust', volume)
						return { room: s.room, state: 'changed', volume: updated.volume }
					} catch {
						return { room: s.room, state: 'unknown' }
					}
				}),
			}
		},
		destinations(auth, item) {
			const player = child(auth)
			return rooms()
				.filter(({ id: room }) => {
					try {
						access({
							room,
							item,
							player,
							fresh: true,
							key: current(player)?.key ?? '',
						})
						return true
					} catch {
						return false
					}
				})
				.map(({ id, name, kind }) => ({ id, name, kind }))
		},
		start(
			auth,
			{
				room,
				queue,
				index = 0,
				ms,
				playing = true,
				repeat = 'off',
				shuffle: mixed = false,
				original,
				sleep = 0,
			},
		) {
			const player = child(auth)
			requireTrue(
				!current(player) &&
					!byRoom(room) &&
					id(room) &&
					Array.isArray(queue) &&
					queue.length <= 200 &&
					queue.every(id) &&
					['off', 'one', 'queue'].includes(repeat) &&
					typeof mixed === 'boolean' &&
					(sleep === -1 || integer(sleep, 10800000)) &&
					(original === undefined ||
						(mixed &&
							Array.isArray(original) &&
							original.length === queue.length &&
							new Set(original).size === queue.length &&
							original.every((i) => integer(i, queue.length - 1)))) &&
					integer(index, queue.length - 1) &&
					typeof playing === 'boolean',
			)
			if (
				output.manualOnly &&
				rooms().some((r) => r.id === room && r.kind === 'speaker')
			)
				requireTrue(repeat === 'off' && !mixed)
			const item = queue[index]
			const session = initialize({
				repeat,
				sleepEnd: sleep === -1,
				sleepUntil: sleep > 0 ? now() + sleep : null,
				player,
				room,
				queue,
				index,
				item,
				ms: ms ?? position(player, item),
				playing,
				key: randomUUID(),
				ticket: randomUUID(),
				fresh: true,
				revision: randomUUID().slice(0, -8) + '00000000',
			})
			if (original) {
				session.original = original.slice()
				session.shuffle = true
			} else shuffle(session, mixed)
			return guard(session)
		},
		status(auth) {
			const player = child(auth),
				s = current(player)
			if (!s) return null
			const fresh = active(player, s.revision)
			const { r } = access(fresh)
			fresh.end = Math.min(r.until, fresh.sleepUntil ?? Infinity)
			fresh.cap = r.cap
			return view(fresh)
		},
		stopPlayer(auth, revision) {
			const player = child(auth)
			const s = current(player)
			requireTrue(
				!!s &&
					sameSession(s, revision) &&
					!s.pending &&
					!s.closing &&
					s.until > now(),
			)
			// Cancel the authenticated player's own revision before any I/O.
			// stop() still verifies ownership before a physical write.
			const result = stop(s)
			requireTrue(result.owned)
			sql('DELETE FROM play_returns WHERE player=?').run(player)
			return { ...view(s), ms: result.ms, playing: false }
		},
		pausePlayer(auth, revision) {
			const s = current(child(auth))
			requireTrue(!!s && sameSession(s, revision) && !s.pending && !s.closing)
			try {
				refresh?.(s.player)
				const latest = active(s.player, s.revision)
				latest.playing = false
				bump(latest)
				return guard(latest, 'pause')
			} catch {
				// A failed pause must never be followed by a playing renewal.
				if (!stopping.has(s.key) && current(s.player)?.key === s.key) stop(s)
				refuse()
			}
		},
		command(auth, revision, action, value) {
			const player = child(auth)
			if (action === 'stop') return this.stopPlayer(auth, revision)
			if (action === 'pause') return this.pausePlayer(auth, revision)
			refresh?.(player)
			const s = active(player, revision)
			if (output.manualOnly && s.kind === 'speaker')
				requireTrue(
					!['repeat', 'shuffle', 'edit', 'undo', 'select'].includes(action),
				)
			const { media, r } = access(s, action, value)
			if (action === 'tablet') {
				const { owned, ...result } = stop(s)
				requireTrue(owned)
				sql('DELETE FROM play_returns WHERE player=?').run(player)
				return result
			}
			if (['repeat', 'shuffle', 'sleep', 'edit', 'undo'].includes(action)) {
				if (action === 'edit') {
					requireTrue(editUpcoming(s, value))
				} else if (action === 'undo') {
					requireTrue(!!s.undo)
					for (const item of new Set(s.undo.queue)) access({ ...s, item })
					Object.assign(s, s.undo)
					delete s.undo
				} else if (action === 'repeat') {
					requireTrue(integer(value, 2))
					s.repeat = ['off', 'queue', 'one'][value]
				} else if (action === 'shuffle') {
					requireTrue(integer(value, 1))
					shuffle(s, value === 1)
					delete s.undo
				} else {
					requireTrue(value === -1 || integer(value, 180))
					const cancelFade =
						value === 0 &&
						s.sleepUntil &&
						s.sleepUntil === s.end &&
						s.fadeBase !== undefined &&
						s.writtenVolume === s.volume
					s.sleepEnd = value === -1
					s.sleepUntil = value > 0 ? now() + value * 60000 : null
					if (cancelFade) {
						bump(s)
						return guard(s, 'cancelSleep')
					}
				}
				const { r } = access(s, action)
				s.end = Math.min(r.until, s.sleepUntil ?? Infinity)
				bump(s)
				save(s)
				return view(s)
			}
			if (media.kind === 'jellyfin')
				requireTrue(
					['play', 'pause', 'seek', 'next', 'previous', 'select'].includes(
						action,
					),
				)
			switch (action) {
				case 'play':
					s.playing = true
					break
				case 'seek':
					requireTrue(integer(value, s.duration))
					s.ms = value
					break
				case 'chapter':
					requireTrue(integer(value, (media.chapters?.length ?? 0) - 1))
					s.ms = media.chapters[value]
					break
				case 'volume':
					requireTrue(integer(value, r.cap))
					break
				case 'next':
				case 'previous':
				case 'select': {
					requireTrue(transition(s, action, value, position))
					s.ticket = randomUUID()
					access(s)
					break
				}
				default:
					refuse()
			}
			bump(s)
			return guard(s, action, value)
		},
		// Bind peer via the adapter, never a request header. Reauthorize each
		// bounded read including on an already-open range request.
		info(room, ticket) {
			const s = byRoom(room)
			requireTrue(
				!!s &&
					s.ticket === ticket &&
					!s.closing &&
					!stopping.has(s.key) &&
					s.until > now() &&
					s.playing,
			)
			const { media, o } = access(s)
			requireTrue(
				o.owner === s.key &&
					o.item === s.item &&
					media.kind !== 'spotify' &&
					integer(media.size, Number.MAX_SAFE_INTEGER) &&
					media.size > 0,
			)
			requireTrue(
				[
					'audio/mpeg',
					'audio/mp4',
					'audio/aac',
					'audio/flac',
					'audio/ogg',
					'video/mp4',
					'video/webm',
				].includes(media.typeMime),
			)
			return { size: media.size, type: media.typeMime }
		},
		read(room, ticket, offset, length) {
			const s = byRoom(room)
			requireTrue(
				!!s &&
					s.ticket === ticket &&
					!s.closing &&
					!stopping.has(s.key) &&
					s.until > now() &&
					s.playing,
			)
			const { media, o } = access(s)
			requireTrue(
				o.owner === s.key &&
					o.item === s.item &&
					media.kind !== 'spotify' &&
					integer(offset, media.size - 1) &&
					integer(length, 65536) &&
					length > 0,
			)
			return media.read(offset, Math.min(length, media.size - offset))
		},
		tick(withinBudget = () => true) {
			const rows = sql('SELECT state FROM play_sessions ORDER BY player').all()
			for (let n = 0; n < rows.length && withinBudget(); n++) {
				const row = rows[cursor % rows.length]
				cursor = (cursor + 1) % rows.length
				const s = parse(row)
				try {
					if (
						s.pending ||
						stopping.has(s.key) ||
						s.closing ||
						s.until <= now() ||
						(s.sleepUntil && s.sleepUntil <= now())
					) {
						try {
							stop(s)
						} catch {}
						continue
					}
					const o = observe(s)
					if (
						o.terminal ||
						(o.ended && s.kind === 'speaker' && output.manualOnly)
					) {
						stop(s)
						continue
					}
					if (o.ended) {
						refresh?.(s.player)
						access(s)
						if (!transition(s, 'ended', undefined, position)) {
							try {
								stop(s)
							} catch {}
							continue
						}
						access(s)
						s.ticket = randomUUID()
						bump(s)
						s.playing = true
					}
					dispatch(s, !o.ended)
				} catch {
					try {
						stop(current(s.player))
					} catch {}
				}
			}
		},
	}
}
