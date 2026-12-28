import { spawn } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { connect, type TLSSocket } from 'node:tls'
import { once } from 'node:events'

// OpenSSL is already part of the runtime image. No key files or command-line secrets.
export type Identity = { key: string; cert: string }
export async function identity(): Promise<Identity> {
	const child = spawn(
		'openssl',
		[
			'req',
			'-x509',
			'-newkey',
			'rsa:2048',
			'-nodes',
			'-sha256',
			'-days',
			'3650',
			'-subj',
			'/CN=Remote ' + randomUUID(),
			'-keyout',
			'-',
			'-out',
			'-',
		],
		{ stdio: ['ignore', 'pipe', 'ignore'] },
	)
	let pem = ''
	child.stdout.on('data', (data) => {
		pem += data
	})
	if ((await once(child, 'close'))[0] !== 0) throw Error('Identity unavailable')
	const cert = pem.match(
		/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/,
	)?.[0]
	if (!cert) throw Error('Certificate unavailable')
	return { key: pem.replace(cert, '').trim(), cert }
}
export type Message = Record<number, number | string | Buffer | MessageFields>
interface MessageFields {
	[field: number]: number | string | Buffer | MessageFields
}
function vint(n: number) {
	const bytes = []
	do {
		bytes.push((n & 127) | (n > 127 ? 128 : 0))
		n >>>= 7
	} while (n)
	return Buffer.from(bytes)
}
export function encode(fields: Message): Buffer {
	const chunks: Buffer[] = []
	for (const [field, x] of Object.entries(fields)) {
		const tag = Number(field) * 8
		if (typeof x === 'number') chunks.push(vint(tag), vint(x))
		else {
			const data =
				typeof x === 'string'
					? Buffer.from(x)
					: Buffer.isBuffer(x)
						? x
						: encode(x)
			chunks.push(vint(tag + 2), vint(data.length), data)
		}
	}
	return Buffer.concat(chunks)
}
function read(data: Buffer, offset: number) {
	let value = 0
	for (let i = 0; i < 10; i++) {
		if (offset >= data.length) return
		const b = data[offset++]
		if (i < 5) value |= (b & 127) << (7 * i)
		if (!(b & 128)) return { value, offset }
	}
	throw Error('Invalid integer')
}
export class Fields {
	values = new Map<number, number | Buffer>()
	constructor(data: Buffer) {
		let i = 0
		const take = () => {
			const result = read(data, i)
			if (!result) throw Error('Short field')
			i = result.offset
			return result.value
		}
		while (i < data.length) {
			const tag = take(),
				id = tag >>> 3
			if (!id) throw Error('Missing field')
			switch (tag & 7) {
				case 0:
					this.values.set(id, take())
					break
				case 2: {
					const n = take()
					if (n < 0 || i + n > data.length) throw Error('Invalid length')
					this.values.set(id, data.subarray(i, i + n))
					i += n
					break
				}
				case 1:
					i += 8
					break
				case 5:
					i += 4
					break
				default:
					throw Error('Invalid field')
			}
			if (i > data.length) throw Error('Short field')
		}
	}
	num(id: number) {
		const n = this.values.get(id)
		return typeof n === 'number' ? n : 0
	}
	msg(id: number) {
		const b = this.values.get(id)
		return Buffer.isBuffer(b) ? new Fields(b) : undefined
	}
}
export function frames(socket: TLSSocket, receive: (message: Fields) => void) {
	let rest = Buffer.alloc(0)
	socket.on('data', (chunk: Buffer) => {
		try {
			rest = Buffer.concat([rest, chunk])
			while (rest.length) {
				const size = read(rest, 0)
				if (!size) return
				if (size.value < 1 || size.value > 65536) throw Error('Bad frame')
				const end = size.offset + size.value
				if (end > rest.length) return
				const fields = new Fields(rest.subarray(size.offset, end))
				rest = rest.subarray(end)
				receive(fields)
			}
		} catch {
			socket.destroy()
		}
	})
}
export function send(socket: TLSSocket, message: Message) {
	if (socket.destroyed || !socket.writable || socket.writableLength > 8192)
		throw Error('Not connected')
	const data = encode(message)
	socket.write(Buffer.concat([vint(data.length), data]))
}
export function open(host: string, port: number, id: Identity) {
	// Pairing authenticates via the visible code. Control verifies the exact DER pin
	// on secureConnect before installing the frame handler or writing any data.
	const socket = connect({
		host,
		port,
		...id,
		rejectUnauthorized: false,
		minVersion: 'TLSv1.2',
	})
	socket.setNoDelay(true)
	socket.setTimeout(3500, () => socket.destroy())
	socket.on('error', () => socket.destroy())
	return socket
}
export function pairingSecret(
	client: X509Certificate,
	server: X509Certificate,
	suffix: Buffer,
) {
	const hash = createHash('sha256')
	for (const certificate of [client, server]) {
		const { n, e } = certificate.publicKey.export({ format: 'jwk' })
		if (!n || !e) throw Error('Expected RSA')
		hash.update(Buffer.from(n, 'base64url')).update(Buffer.from(e, 'base64url'))
	}
	return hash.update(suffix).digest()
}
export function pairing(socket: TLSSocket, cert: string) {
	const challenge = Promise.withResolvers<string>(),
		done = Promise.withResolvers<string>()
	void done.promise.catch(() => {})
	let stage = 0,
		peer: X509Certificate
	const transmit = (fields: Message) =>
		send(socket, { 1: 2, 2: 200, ...fields })
	socket.once('secureConnect', () => {
		peer = socket.getPeerX509Certificate()!
		if (!peer) return socket.destroy()
		transmit({ 10: { 1: 'atvremote', 2: 'Home remote' } })
	})
	const deadline = setTimeout(() => socket.destroy(), 180000)
	socket.once('close', () => {
		clearTimeout(deadline)
		challenge.reject(Error('Pairing ended'))
		done.reject(Error('Pairing ended'))
	})
	const encoding = { 1: 3, 2: 6 }
	frames(socket, (m) => {
		if (m.num(2) !== 200 || !m.values.has([11, 20, 31, 41][stage]))
			return socket.destroy()
		switch (stage++) {
			case 0:
				transmit({ 20: { 1: encoding, 3: 1 } })
				break
			case 1:
				transmit({ 30: { 1: encoding, 2: 1 } })
				break
			case 2:
				socket.setTimeout(0)
				challenge.resolve(peer.fingerprint256)
				break
			case 3:
				if (submitted) done.resolve(peer.fingerprint256)
				socket.destroy()
		}
	})
	let submitted = false
	return {
		challenge: challenge.promise,
		async finish(code: string) {
			if (stage !== 3 || submitted || !/^[\da-f]{6}$/i.test(code))
				throw Error('No challenge')
			submitted = true
			const secret = pairingSecret(
				new X509Certificate(cert),
				peer,
				Buffer.from(code.slice(2), 'hex'),
			)
			if (secret[0] !== parseInt(code.slice(0, 2), 16))
				throw Error('Wrong code')
			socket.setTimeout(3500)
			transmit({ 40: { 1: secret } })
			return done.promise
		},
	}
}
export class Editor {
	id: number
	kind: string
	token = randomUUID()
	revision?: number
	start = 0
	end = 0
	hidden = false
	constructor(input: Fields) {
		const info = input.msg(1)
		this.id = info?.num(1) ?? 0
		const type = info?.num(2) ?? 0,
			v = type & 0xff0
		switch (type & 15) {
			case 1:
				this.kind = [128, 144, 224].includes(v)
					? 'private'
					: v === 16
						? 'url'
						: [32, 208].includes(v)
							? 'email'
							: ((info?.num(3) ?? 0) & 255) === 3
								? 'search'
								: 'text'
				break
			case 2:
				this.kind = v === 16 ? 'private' : type & 8192 ? 'decimal' : 'numeric'
				break
			case 3:
				this.kind = 'tel'
				break
			case 4:
				this.kind = 'text'
				break
			default:
				this.kind = 'private'
		}
		this.changed(input.msg(2))
	}
	changed(m?: Fields) {
		this.revision = m?.values.has(1) ? m.num(1) : undefined
		this.start = m?.num(3) ?? 0
		this.end = m?.num(4) ?? 0
	}
	update(m: Fields) {
		if (m.values.has(21)) {
			this.hidden = m.msg(21)?.num(1) !== 1
			if (this.hidden) this.token = randomUUID()
		} else if (m.values.has(22)) this.changed(m.msg(22)?.msg(2))
		else if (m.values.has(23)) {
			this.start = m.msg(23)?.num(2) ?? 0
			this.end = m.msg(23)?.num(3) ?? 0
		}
	}
	get editor() {
		return this.id > 0 &&
			this.kind !== 'private' &&
			!this.hidden &&
			this.revision !== undefined &&
			this.start >= 0 &&
			this.end >= 0
			? this.token
			: undefined
	}
	edit(id: string, value: string): Message {
		if (
			!id ||
			id !== this.editor ||
			!value ||
			value.length > 320 ||
			/[\p{Cc}\p{Cs}\u2028-\u202e\u2066-\u2069]/u.test(value)
		)
			throw Error('Editor changed')
		return {
			21: {
				1: this.id,
				2: this.revision!,
				3: {
					2: {
						1: Math.min(this.start, this.end),
						2: Math.max(this.start, this.end),
						3: value,
					},
				},
			},
		}
	}
}
