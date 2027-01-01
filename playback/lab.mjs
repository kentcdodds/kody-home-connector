// In-memory synthetic devices only. Never mount these routes in Home.
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
const end = Date.parse('2026-12-26T03:30:00Z')
import { playback } from './sessions.mjs'

const rooms = [
	{ id: 'den', name: 'Den', kind: 'speaker' },
	{ id: 'kitchen', name: 'Kitchen', kind: 'speaker' },
	{ id: 'study', name: 'Study', kind: 'speaker' },
	{ id: 'loft', name: 'Loft', kind: 'tv' },
	{ id: 'family', name: 'Family room', kind: 'tv' },
]
const audio = ['book', 'rss', 'nas']
const devices = new Map(
	rooms.map((r) => [
		r.id,
		{
			owner: null,
			solo: true,
			idle: true,
			safe: true,
			bounded: r.kind === 'tv',
			recording: false,
			volume: 18,
			generation: 1,
			awake: true,
			allowed: true,
			foreground: true,
			page: 'watch',
		},
	]),
)
let offset = Date.parse('2026-12-25T19:00:00Z') - Date.now()
const now = () => Date.now() + offset
function inspect(room) {
	const d = devices.get(room)
	const t = now()
	if (d.playing) {
		const delta = Math.max(0, (d.bounded ? Math.min(t, d.until) : t) - d.last)
		d.ms += delta
		d.playedMs += delta
		if (d.bounded && t >= d.until) d.playing = false
		if (d.ms >= 900000) {
			d.ms = 900000
			d.ended = true
			d.playing = false
		}
	}
	d.last = t
	return { ...d }
}
const service = playback(new DatabaseSync(':memory:'), {
	permit: ({ room }) => ({ allowed: room !== 'study', cap: 25, until: end }),
	now,
	identify: (id) => ({ id, role: id === 'parent' ? 'parent' : 'player' }),
	rooms: () => rooms,
	catalog: (player, item) => ({
		title: {
			book: 'The Lost Island',
			rss: 'Rainy Day Stories',
			nas: 'Ocean Sounds',
			jellyfin: 'The Little Lantern',
		}[item],
		approved: [...audio, 'jellyfin'].includes(item),
		kind: item,
		type: 'movie',
		duration: 900000,
		chapters: [0, 240000, 540000],
		local: true,
	}),
	allowance: { reserve: (p, i, k, b, end) => end, observe() {}, close() {} },
	output: {
		inspect,
		apply(room, generation, command) {
			const d = devices.get(room)
			if (generation !== d.generation) throw Error()
			if (!d.owner) d.playedMs = 0
			Object.assign(d, command, {
				page: 'player',
				idle: false,
				ended: false,
				generation: generation + 1,
			})
		},
		release(room, key) {
			const d = devices.get(room)
			if (d.owner === key && !d.playing)
				Object.assign(d, { owner: null, idle: true })
		},
		stop(room, key) {
			const d = devices.get(room)
			if (d.owner !== key) throw Error()
			Object.assign(d, {
				playing: false,
				idle: true,
				page: 'watch',
				owner: null,
				fadeAt: null,
			})
		},
	},
})

setInterval(() => service.tick(), 500).unref()
const local = new Map()
function player({ video, action, revision, value, index, ms, playing }) {
	const kind = video ? 'tv' : 'speaker',
		queue = video ? ['jellyfin'] : audio
	const available = {
		available: now() < end,
		remaining: end - now() <= 300000 ? Math.max(0, end - now()) : null,
	}
	const active = service.status('kid')
	if (active && !queue.includes(active.item)) throw Error()
	let state = active ?? local.get(kind) ?? { index, ms, playing }
	if (action === 'room' || action === 'stop') {
		if (active) {
			const result = service.command('kid', revision, 'tablet')
			state = {
				index: queue.indexOf(result.item),
				ms: result.ms,
				playing: action !== 'stop' && result.playing,
			}
		}
		if (value)
			state = service.start('kid', {
				room: value,
				queue,
				index: state.index,
				ms: state.ms,
				playing: state.playing,
			})
	} else if (action !== 'status') {
		if (!active) throw Error()
		state = service.command('kid', revision, action, Number(value))
	}
	if (!state.room) {
		if (!available.available)
			state = {
				index: state.index,
				ms: service.resume('kid', queue[state.index]),
				playing: false,
			}
		local.set(kind, state)
	}
	const list = service.destinations('kid', queue[state.index])
	return { state, rooms: list, cap: state.cap ?? 25, ...available }
}
function settings({ action, targets, volume }) {
	if (targets) return service.manage('parent', { targets, volume })
	if (action === 'warning' || action === 'cutoff') {
		for (const room of rooms) inspect(room.id)
		offset =
			Date.parse(
				action === 'warning' ? '2026-12-26T03:28:01Z' : '2026-12-26T03:30:00Z',
			) - Date.now()
		service.tick()
	}
	return service.listening('parent')
}
createServer(async (req, res) => {
	try {
		if (req.headers.host !== '127.0.0.1:18763') throw Error()
		if (
			req.method !== 'POST' ||
			(req.headers.origin && req.headers.origin !== 'http://127.0.0.1:18763')
		)
			throw Error()
		let text = ''
		for await (const chunk of req) {
			text += chunk
			if (text.length > 4096) throw Error()
		}
		const body = JSON.parse(text)
		const result = req.url === '/player' ? player(body) : settings(body)
		res.setHeader('Content-Type', 'application/json')
		res.end(JSON.stringify(result))
	} catch {
		res.writeHead(409).end()
	}
}).listen(18763, '127.0.0.1')
