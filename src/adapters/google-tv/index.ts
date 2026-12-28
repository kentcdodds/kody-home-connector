import {
	createHash,
	generateKeyPairSync,
	privateDecrypt,
	createDecipheriv,
	randomUUID,
} from 'node:crypto'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { TLSSocket } from 'node:tls'
import { discoverMdnsServices } from '../../mdns.ts'
import { type HomeConnectorStorage } from '../../storage/index.ts'
import { encryptSecret, decryptSecret } from '../../storage/encrypted-secret.ts'
import { connectorRuntimeSettings as settings } from '../../storage/schema.ts'
import {
	open,
	Editor,
	frames,
	identity,
	pairing,
	send,
	type Identity,
} from './protocol.ts'

const codes = new Map(
	Object.entries({
		up: 19,
		down: 20,
		left: 21,
		right: 22,
		ok: 23,
		back: 4,
		home: 3,
		'volume-up': 24,
		'volume-down': 25,
		mute: 164,
		play: 126,
		pause: 127,
		'play-pause': 85,
		forward: 90,
		rewind: 89,
		next: 87,
		previous: 88,
		wake: 26,
		delete: 67,
		enter: 66,
	}),
)
type Device = { device: string; name: string; address: string }
type Saved = Identity & { address: string; device: string; pin: string }
type Secret = { box: string; iv: string; data: string }
export type Request = {
	action: 'discover' | 'status' | 'pair' | 'finish' | 'forget' | 'send'
	tv?: string
	device?: string
	key?: string
	phase?: 'down' | 'keep' | 'up'
	hold?: string
	nonce?: string
	expires?: number
	sealed?: Secret
}
async function discover() {
	const services = await discoverMdnsServices({
		serviceType: '_androidtvremote2._tcp',
		timeoutMs: 1800,
	})
	const self = new Set(
		Object.values(networkInterfaces())
			.flat()
			.map((n) => n?.address),
	)
	return services
		.flatMap(({ instanceName: name, address, host, port }) => {
			if (
				!address ||
				!host ||
				!isIPv4(address) ||
				self.has(address) ||
				port !== 6466 ||
				!/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address)
			)
				return []
			return [
				{
					device: createHash('sha256')
						.update(host.toLowerCase() + '\0' + name)
						.digest('hex'),
					name: name.slice(0, 100),
					address,
				},
			]
		})
		.slice(0, 64)
}
type Pending = {
	attempt: string
	socket: TLSSocket
	finish: (code: string) => Promise<string>
	id: Identity
	device: Device
}
class Remote {
	state = 'available'
	saved?: Saved
	pending?: Pending
	claim?: { device: string; pin?: string }
	socket?: TLSSocket
	retry?: NodeJS.Timeout
	backoff = 1000
	editor?: Editor
	on = false
	wakeAfter = 0
	features = 615
	hold?: { id: string; code: number; timer: NodeJS.Timeout }
	ended = new Set<string>()
	ms: Record<string, number> = {}
	requests: number[] = []
	attempts: number[] = []
	status() {
		return {
			state: this.state,
			attempt: this.pending?.attempt,
			editor: this.editor?.editor,
			kind: this.editor?.kind,
			ms: this.ms,
			...(this.state === 'ready' ? { on: this.on } : {}),
		}
	}
	release() {
		const h = this.hold
		if (!h) return
		this.hold = undefined
		clearTimeout(h.timer)
		if (this.socket && !this.socket.destroyed) {
			try {
				send(this.socket, { 10: { 1: h.code, 2: 2 } })
			} catch {
				this.socket.destroy()
			}
		}
	}
	stop() {
		clearTimeout(this.retry)
		this.pending?.socket.destroy()
		this.pending = undefined
		this.release()
		this.socket?.end()
		this.socket = undefined
		this.editor = undefined
	}
	connect(scan: () => Promise<Device[]>, dial: typeof open) {
		const saved = this.saved
		if (!saved || this.socket) return
		this.state = 'connecting'
		const s = (this.socket = dial(saved.address, 6466, {
			key: saved.key,
			cert: saved.cert,
		}))
		s.once('close', () => {
			if (this.socket !== s) return
			this.socket = undefined
			this.release()
			this.editor = undefined
			if (this.state === 'repair') return
			this.state = 'connecting'
			this.retry = setTimeout(async () => {
				const match = (await scan().catch(() => [])).filter(
					(d) => d.device === saved.device,
				)
				if (this.saved !== saved || this.state !== 'connecting') return
				if (match.length === 1) saved.address = match[0].address
				this.connect(scan, dial)
			}, this.backoff)
			this.backoff = Math.min(60000, this.backoff * 2)
		})
		s.once('secureConnect', () => {
			if (s.getPeerX509Certificate()?.fingerprint256 !== saved.pin) {
				this.state = 'repair'
				s.destroy()
				return
			}
			this.features = 0
			frames(s, (m) => {
				const config = m.msg(1),
					ping = m.msg(8),
					start = m.msg(40),
					focus = m.msg(20)
				if (config) {
					this.features = config.num(1) & 615
					this.editor = undefined
					send(s, {
						1: {
							1: this.features,
							2: { 3: 1, 4: '1', 5: 'atvremote', 6: '1.0.0' },
						},
					})
				} else if (m.values.has(2)) send(s, { 2: { 1: this.features } })
				else if (ping) send(s, { 9: { 1: ping.num(1) } })
				else if (m.values.has(3)) this.editor = undefined
				else if (
					focus &&
					this.features & 4 &&
					(this.state !== 'ready' || this.on)
				)
					this.editor = new Editor(focus)
				else if (start && this.features & 2) {
					this.on = !!start.num(1)
					if (!this.on) this.editor = undefined
					this.state = 'ready'
					this.backoff = 1000
					s.setTimeout(16000)
				} else this.editor?.update(m)
			})
		})
	}
	command(req: Request, content?: { id: string; value: string }) {
		const s = this.socket,
			key = req.key ?? '',
			code = codes.get(key),
			phase = req.phase
		if (!s || s.destroyed || this.state !== 'ready') return false
		if (phase) {
			const id = req.hold
			if (
				!id ||
				!code ||
				![
					'up',
					'down',
					'left',
					'right',
					'ok',
					'volume-up',
					'volume-down',
					'forward',
					'rewind',
				].includes(key)
			)
				return false
			if (phase === 'down') {
				if (this.ended.has(id)) return false
				this.ended.add(id)
				if (this.ended.size > 256)
					this.ended.delete(this.ended.values().next().value!)
				this.release()
				send(s, { 10: { 1: code, 2: 1 } })
			} else if (this.hold?.id !== id || this.hold.code !== code) return false
			if (phase === 'up') this.release()
			else {
				clearTimeout(this.hold?.timer)
				this.hold = { id, code, timer: setTimeout(() => this.release(), 1100) }
			}
		} else if (key === 'text' && content && this.on && this.editor)
			send(s, this.editor.edit(content.id, content.value))
		else if (key === 'link' && content && this.features & 512) {
			const url = new URL(content.value)
			if (
				url.protocol !== 'https:' ||
				url.username ||
				url.password ||
				content.value.length > 2048
			)
				return false
			send(s, { 90: { 1: content.value } })
		} else if (code) {
			// Power wakes a sleeping TV but can start a dream on an awake TV.
			// Allow time for the service to report the transition.
			if (key === 'wake' && (this.on || performance.now() < this.wakeAfter))
				return true
			this.release()
			send(s, { 10: { 1: code, 2: 3 } })
			if (key === 'wake') this.wakeAfter = performance.now() + 2000
		} else return false
		return true
	}
}
export async function createGoogleTv(
	storage: HomeConnectorStorage,
	connectorId: string,
	scan = discover,
	dial = open,
) {
	const rooms = new Map<string, Remote>()
	const prefix = 'google-tv/'
	const row = (tv: string) => ({
		connector_id: connectorId,
		setting_key: prefix + tv,
	})
	const rows = await storage.db.findMany(settings, {
		where: { connector_id: connectorId },
	})
	for (const record of rows) {
		if (!record.setting_key.startsWith(prefix)) continue
		const tv = record.setting_key.slice(prefix.length),
			r = new Remote()
		rooms.set(tv, r)
		try {
			if (!record.value_json.startsWith('enc:v1:')) throw Error()
			const saved = JSON.parse(
				decryptSecret(record.value_json, storage.sharedSecret) ?? 'null',
			)
			if (saved?.tv !== tv) throw Error()
			r.saved = saved.identity
			r.connect(scan, dial)
		} catch {
			r.state = 'repair'
		}
	}
	const seen = new Map<string, number>()
	const envelope = generateKeyPairSync('rsa', { modulusLength: 2048 })
	const pub = envelope.publicKey
		.export({ type: 'spki', format: 'der' })
		.toString('base64')
	function unseal(req: Request) {
		const sealed = req.sealed!
		const raw = privateDecrypt(
			{ key: envelope.privateKey, oaepHash: 'sha256' },
			Buffer.from(sealed.box, 'base64'),
		)
		const cipher = createDecipheriv(
			'aes-256-gcm',
			raw,
			Buffer.from(sealed.iv, 'base64'),
		)
		const bytes = Buffer.from(sealed.data, 'base64')
		cipher.setAuthTag(bytes.subarray(-16))
		cipher.setAAD(
			Buffer.from('remote/' + req.tv + '/' + req.key + '/' + req.nonce + '/1'),
		)
		const value = JSON.parse(
			Buffer.concat([
				cipher.update(bytes.subarray(0, -16)),
				cipher.final(),
			]).toString(),
		)
		if (typeof value?.value !== 'string') throw Error()
		return value
	}
	const busy = new Set<string>()
	let last: Device[] = [],
		until = 0
	let finding: Promise<Device[]> | undefined
	async function devices() {
		if (until < Date.now()) {
			finding ??= scan().finally(() => {
				finding = undefined
			})
			last = await finding
			until = Date.now() + 15000
		}
		return last
	}
	async function run(req: Request): Promise<Record<string, unknown>> {
		const { action, tv, nonce, expires } = req
		if (action === 'discover')
			return {
				devices: (await devices()).map(({ device, name }) => ({
					device,
					name,
				})),
			}
		if (action === 'status')
			return {
				pub,
				rooms: Object.fromEntries(
					[...rooms]
						.filter(([id]) => !tv || tv === id)
						.map(([id, r]) => [id, r.status()]),
				),
			}
		const now = Date.now()
		if (
			!tv ||
			!nonce ||
			!expires ||
			expires <= now ||
			expires > now + 30000 ||
			seen.has(nonce) ||
			busy.has(tv)
		)
			return { sent: false }
		for (const [id, end] of seen) if (end <= now) seen.delete(id)
		if (seen.size >= 4096) return { sent: false }
		seen.set(nonce, expires)
		const r = rooms.get(tv) ?? new Remote()
		if (!rooms.has(tv) && action !== 'pair' && action !== 'forget')
			return { sent: false }
		if (action === 'send') {
			r.requests = r.requests.filter((t) => now - t < 1000)
			if (r.requests.length >= 16 && req.phase !== 'up') return { sent: false }
			r.requests.push(now)
			const sent = r.command(req, req.sealed ? unseal(req) : undefined)
			const ms = Date.now() - now
			if (sent && req.key && codes.has(req.key)) r.ms[req.key] = ms
			return { sent, ms }
		}
		busy.add(tv)
		try {
			if (action === 'forget') {
				await storage.db.delete(settings, row(tv))
				r.saved = undefined
				r.stop()
				rooms.delete(tv)
				return { sent: true }
			}
			if (action === 'pair') {
				if (
					!storage.sharedSecret ||
					r.pending ||
					(r.saved && r.state !== 'repair') ||
					(!rooms.has(tv) && rooms.size >= 64)
				)
					return { sent: false }
				r.attempts = r.attempts.filter((t) => now - t < 60000)
				if (r.attempts.length >= 3) return { sent: false }
				r.attempts.push(now)
				rooms.set(tv, r)
				const match = (await devices()).filter((d) => d.device === req.device)
				if (
					match.length !== 1 ||
					[...rooms.values()].some(
						(other) =>
							other !== r &&
							(other.saved?.device === req.device ||
								other.claim?.device === req.device),
					)
				)
					return { sent: false }
				r.stop()
				r.state = 'starting'
				r.claim = { device: match[0].device }
				const device = match[0],
					id = await identity()
				if (Date.now() >= expires) throw Error()
				const socket = dial(device.address, 6467, id)
				const challenge = pairing(socket, id.cert)
				const pin = await challenge.challenge
				if (
					[...rooms.values()].some(
						(other) =>
							other !== r &&
							(other.saved?.pin === pin || other.claim?.pin === pin),
					)
				) {
					socket.destroy()
					throw Error()
				}
				r.claim.pin = pin
				r.pending = {
					attempt: randomUUID(),
					socket,
					finish: challenge.finish,
					id,
					device,
				}
				r.state = 'code'
				socket.once('close', () => {
					if (r.pending?.socket === socket) {
						r.pending = undefined
						r.claim = undefined
						r.state = r.saved ? 'repair' : 'expired'
					}
				})
				return { sent: true, status: r.status() }
			}
			if (action !== 'finish' || !r.pending) return { sent: false }
			const content = unseal(req)
			const pending = r.pending
			if (content.id !== pending.attempt) return { sent: false }
			r.pending = undefined
			try {
				const pin = await pending.finish(content.value)
				const saved = {
					...pending.id,
					pin,
					device: pending.device.device,
					address: pending.device.address,
				}
				const encrypted = encryptSecret({
					value: JSON.stringify({ tv, identity: saved }),
					sharedSecret: storage.sharedSecret,
					missingSecretMessage: 'Storage unavailable',
				})
				await storage.db
					.query(settings)
					.upsert({ ...row(tv), value_json: encrypted })
				r.saved = saved
				r.connect(scan, dial)
				return { sent: true, status: r.status() }
			} finally {
				pending.socket.destroy()
			}
		} catch {
			if (action !== 'forget' && !r.pending)
				r.state = r.saved ? 'repair' : 'failed'
			return { sent: false }
		} finally {
			if (!r.pending) r.claim = undefined
			busy.delete(tv)
		}
	}
	return {
		async run(req: Request) {
			try {
				return await run(req)
			} catch {
				return { sent: false }
			}
		},
		close() {
			for (const r of rooms.values()) {
				r.state = 'unavailable'
				r.stop()
			}
		},
	}
}
