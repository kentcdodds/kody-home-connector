import { parentPort, workerData } from 'node:worker_threads'
import { networkInterfaces } from 'node:os'
import { readFile, writeFile, rename, rm } from 'node:fs/promises'
import {
	createDecipheriv,
	createPublicKey,
	generateKeyPair,
	privateDecrypt,
} from 'node:crypto'
import { promisify } from 'node:util'
import { z } from 'zod'
import { encryptSecret, decryptSecret } from '../../storage/encrypted-secret.ts'
import { gateway } from './gateway.ts'
import { library, type Binding } from './library.ts'
import { listen } from './tls.ts'

const { path, sharedSecret } = workerData
type State = {
	key: string
	binding?: Binding
	authority?: string
	enabled?: boolean
}
let state: State | undefined
let listener: Awaited<ReturnType<typeof listen>> | undefined
let service: ReturnType<typeof gateway> | undefined
let host = ''
async function save(next: State) {
	const value = encryptSecret({
		value: JSON.stringify(next),
		sharedSecret,
		missingSecretMessage: 'Storage unavailable',
	})
	await writeFile(path + '.new', value, { mode: 0o600, flag: 'w' })
	await rename(path + '.new', path)
	state = next
}
async function stop() {
	service = undefined
	const old = listener
	listener = undefined
	if (old) {
		old.server.closeAllConnections()
		await new Promise<void>((resolve) => old.server.close(() => resolve()))
	}
}
async function start() {
	if (!state?.binding || !state.authority) throw Error()
	const { binding, authority } = state
	const routes = await readFile('/proc/net/route', 'utf8')
	const iface = routes
		.split('\n')
		.find((line) => line.split(/\s+/)[1] === '00000000')
		?.split(/\s+/)[0]
	const address =
		iface &&
		networkInterfaces()[iface]?.find((i) => i.family === 'IPv4' && !i.internal)
			?.address
	if (!address || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address))
		throw Error()
	host = address
	const next = gateway({
		resolve: library(binding).resolve,
		async redeem(ticket) {
			const response = await fetch(authority, {
				method: 'POST',
				redirect: 'error',
				signal: AbortSignal.timeout(2000),
				headers: { 'x-home-album-read': ticket },
			})
			if (response.status >= 500) throw Error()
			if (
				response.status !== 200 ||
				!response.headers.get('content-type')?.startsWith('application/json')
			)
				return null
			return response.json()
		},
	})
	await stop()
	listener = await listen(host, next)
	service = next
}
try {
	const saved = await readFile(path, 'utf8')
	if (saved.startsWith('enc:v1:'))
		state = JSON.parse(decryptSecret(saved, sharedSecret) ?? 'null')
	if (state?.enabled) await start()
} catch {
	/* Missing, unreadable or unavailable means disabled. */
}

async function command(action: string, args: Record<string, string>) {
	if (action === 'disable') {
		await stop()
		await rm(path, { force: true })
		state = undefined
		return { enabled: false }
	}
	if (action === 'status')
		return { prepared: !!state, bound: !!state?.binding, enabled: !!listener }
	if (action === 'prepare' && !state) {
		const { privateKey } = await promisify(generateKeyPair)('rsa', {
			modulusLength: 3072,
		})
		await save({
			key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
		})
	}
	if (!state) throw Error()
	if (action === 'prepare' || action === 'public_key')
		return {
			publicKey: createPublicKey(state.key)
				.export({ type: 'spki', format: 'der' })
				.toString('base64'),
		}
	if (action === 'bind') {
		const [wrapped, iv, data, tag] = args
			.envelope!.split('.')
			.map((s) => Buffer.from(s, 'base64'))
		const key = privateDecrypt({ key: state.key, oaepHash: 'sha256' }, wrapped!)
		const decipher = createDecipheriv('aes-256-gcm', key, iv!)
		decipher.setAuthTag(tag!)
		const payload = JSON.parse(
			Buffer.concat([decipher.update(data!), decipher.final()]).toString(),
		)
		const binding = z
			.object({
				sid: z.string().regex(/^[A-Za-z0-9._~-]+$/),
				album: z.number().int().positive(),
				share: z.string().min(1).max(512),
			})
			.parse(payload)
		const authority = new URL(payload.authority)
		if (
			authority.protocol !== 'https:' ||
			authority.username ||
			authority.password ||
			authority.search ||
			authority.hash ||
			authority.pathname !== '/api/v1/photos/redeem'
		)
			throw Error()
		if (
			state.binding &&
			(state.binding.album !== binding.album ||
				state.binding.share !== binding.share ||
				state.authority !== authority.href)
		)
			throw Error()
		await save({ ...state, binding, authority: authority.href })
		if (state.enabled) await start()
		return { bound: true }
	}
	if (!state.binding) throw Error()
	if (action === 'probe') return library(state.binding).probe()
	if (action === 'enable') {
		await library(state.binding).probe()
		await start()
		try {
			await save({ ...state, enabled: true })
		} catch {
			await stop()
			throw Error()
		}
		return { enabled: true }
	}
	if (action === 'register' && listener && service) {
		const { pin } = listener
		const keys = await service.register(args.ticket!)
		return { tickets: keys.map((key) => key && [host, pin, key].join(',')) }
	}
	throw Error()
}
let queue = Promise.resolve()
parentPort!.on('message', ({ id, action, args }) => {
	const run = async () => {
		try {
			parentPort!.postMessage({ id, value: await command(action, args) })
		} catch {
			parentPort!.postMessage({ id })
		}
	}
	if (action === 'register') void run()
	else queue = queue.then(run)
})
