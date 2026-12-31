import { decoder } from './crop.ts'
import { thumbnails } from './thumbnails.ts'
import { resultStore } from './results.ts'
import { albumProbe } from './album-probe.ts'
import { manage, type Journal, type LookupTimes } from './albums.ts'
import { albumApi } from './album-api.ts'
import { parentPort, workerData } from 'node:worker_threads'
import { networkInterfaces } from 'node:os'
import { renameSync } from 'node:fs'
import { readFile, writeFile, rm } from 'node:fs/promises'
import {
	createDecipheriv,
	createPublicKey,
	generateKeyPair,
	privateDecrypt,
} from 'node:crypto'
import { promisify } from 'node:util'
import { z } from 'zod'
import { encryptSecret, decryptSecret } from '../../storage/encrypted-secret.ts'
import { localGrants } from './local-grants.ts'
import { gateway } from './gateway.ts'
import { library, opaque, type Binding } from './library.ts'
import { bookshelf } from './books.ts'
import { defaultInterface, listen, identity } from './tls.ts'

const { path, sharedSecret } = workerData
const results = resultStore(path, sharedSecret)
let shelf: ReturnType<typeof bookshelf> | undefined
let lastLookup: LookupTimes | undefined
function indexStatus() {
	const status = results.status()
	return status ? { ...status, lastLookup } : null
}
let dirtyGrants = false
let leases = 0
const registrations = new Set<Promise<void>>()
let probes = 0
function priority<T extends unknown[], R>(read: (...args: T) => Promise<R>) {
	return async (...args: T) => {
		leases++
		try {
			return await read(...args)
		} finally {
			leases--
		}
	}
}
type State = {
	key: string
	tls?: Awaited<ReturnType<typeof identity>>
	thumbnailGrants?: string[]
	journal?: Journal
	binding?: Binding
	authority?: string
	enabled?: boolean
}
let state: State | undefined
let listener: Awaited<ReturnType<typeof listen>> | undefined
let service: ReturnType<typeof gateway> | undefined
let host = ''
type Job = { signal: AbortSignal; deadline: number }
function check(job?: Job) {
	if (!job) return
	job.signal.throwIfAborted()
	if (Date.now() >= job.deadline) throw Error()
}
async function save(next: State, job: Job) {
	check(job)
	const value = encryptSecret({
		value: JSON.stringify(next),
		sharedSecret,
		missingSecretMessage: 'Storage unavailable',
	})
	try {
		await writeFile(path + '.new', value, {
			mode: 0o600,
			flag: 'w',
			signal: job.signal,
		})
		check(job)
		renameSync(path + '.new', path)
	} catch (error) {
		await rm(path + '.new', { force: true })
		throw error
	}
	state = next
}
async function stop() {
	lastLookup = undefined
	await results.stop()
	shelf?.close()
	shelf = undefined
	service = undefined
	const old = listener
	listener = undefined
	if (old) {
		old.server.closeAllConnections()
		await new Promise<void>((resolve) => old.server.close(() => resolve()))
	}
}
let journal: object | undefined
// Policy checks on local grants. Each one ends within two seconds.
const renewals = new Set<Promise<unknown>>()
async function start(job?: Job, enable = false) {
	check(job)
	if (!state?.binding || !state.authority) throw Error()
	const { binding, authority } = state
	const iface = defaultInterface(await readFile('/proc/net/route', 'utf8'))
	const address =
		iface &&
		networkInterfaces()[iface]?.find((i) => i.family === 'IPv4' && !i.internal)
			?.address
	if (!address || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address))
		throw Error()
	host = address
	const {
		resolve,
		photo,
		crop,
		thumbnails: batch,
	} = library(
		binding,
		fetch,
		Date.now,
		undefined,
		results.get,
		await decoder(workerData.ffmpeg),
	)
	await stop()
	// Let the old listener record a late refusal before reading the snapshot.
	await Promise.allSettled(renewals)
	await new Promise((resolve) => setImmediate(resolve))
	check(job)
	const saved = localGrants(path + '.albums', sharedSecret, state.key)
	async function exchange(ticket: string) {
		const response = await fetch(authority, {
			method: 'POST',
			redirect: 'error',
			signal: AbortSignal.timeout(2000),
			headers: { 'x-home-album-read': ticket, 'x-home-local-lease': '1' },
		})
		// Only an explicit refusal invalidates a local grant. Proxies,
		// overload and an older authority can return other error statuses.
		if (ticket.startsWith('hc1_')) {
			if (response.status === 410) return null
			if (
				response.status !== 200 ||
				!response.headers.get('content-type')?.startsWith('application/json')
			)
				throw Error()
			const status = await response.json()
			if (status?.kind !== 'extend' || status.next !== ticket) throw Error()
			return status
		}
		if (response.status >= 500) throw Error()
		if (
			response.status !== 200 ||
			!response.headers.get('content-type')?.startsWith('application/json')
		)
			return null
		return response.json()
	}
	// A refusal can arrive before startup finishes or while stopping. Only a
	// replacement listener or a disabled pairing ends this one's right to save.
	const writer = (journal = {})
	const next = gateway({
		journal: {
			load: saved.load,
			save(entries) {
				if (journal === writer) saved.save(entries)
			},
		},
		resolve: priority(resolve),
		photo: priority(photo),
		crop: crop && priority(crop),
		redeem(ticket) {
			const result = exchange(ticket)
			if (ticket.startsWith('hc1_')) {
				renewals.add(result)
				const done = () => renewals.delete(result)
				result.then(done, done)
			}
			return result
		},
	})
	check(job)
	if (!state.tls)
		await save(
			{ ...state, tls: await identity(host, job?.signal) },
			job ?? {
				signal: new AbortController().signal,
				deadline: Date.now() + 10000,
			},
		)
	listener = await listen(
		host,
		next,
		9443,
		job?.signal,
		state.tls,
		async (req, abort) =>
			shelf ? shelf.request(req, abort) : new Response(null, { status: 503 }),
		thumbnails(
			() => state?.thumbnailGrants ?? [],
			() => priority(batch()),
		),
	)
	if (workerData.booksRoot) {
		const current = listener
		const library = bookshelf(
			workerData.booksRoot,
			path + '.books',
			sharedSecret,
			workerData.ffmpeg,
		)
		void library.start().then(
			() => {
				if (listener === current) shelf = library
				else library.close()
			},
			() => library.close(),
		)
	}
	try {
		check(job)
		if (enable && job) await save({ ...state, enabled: true }, job)
		service = next
		await beginIndex(binding)
	} catch (error) {
		await stop()
		throw error
	}
}
try {
	const saved = await readFile(path, 'utf8')
	if (saved.startsWith('enc:v1:'))
		state = JSON.parse(decryptSecret(saved, sharedSecret) ?? 'null')
	if (state?.enabled) await start()
} catch {
	/* Missing, unreadable or unavailable means disabled. */
}

async function command(
	action: string,
	args: Record<string, string>,
	job: Job,
	queueMs: number,
) {
	check(job)
	if (action === 'disable') {
		journal = undefined
		await stop()
		await rm(path, { force: true })
		await rm(path + '.albums', { force: true })
		await rm(path + '.albums.new', { force: true })
		await rm(path + '.books', { force: true, recursive: true })
		await results.clear()
		// The recipient belongs to this pairing and must not outlive it.
		await rm(path + '.recipient', { force: true })
		state = undefined
		return { enabled: false }
	}
	if (action === 'status')
		return {
			prepared: !!state,
			bound: !!state?.binding,
			enabled: !!listener,
			...(state?.enabled && { index: indexStatus() }),
		}
	if (action === 'prepare' && !state) {
		const { privateKey } = await promisify(generateKeyPair)('rsa', {
			modulusLength: 3072,
		})
		await save(
			{
				key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
			},
			job,
		)
	}
	if (action === 'album_probe' && !state?.binding)
		return { failed: 'pairing', paired: false }
	if (!state) throw Error()
	if (action === 'prepare' || action === 'public_key')
		return {
			publicKey: createPublicKey(state.key)
				.export({ type: 'spki', format: 'der' })
				.toString('base64'),
		}
	if (action === 'bind' || action === 'book_feed') {
		const [wrapped, iv, data, tag] = args
			.envelope!.split('.')
			.map((s) => Buffer.from(s, 'base64'))
		const key = privateDecrypt({ key: state.key, oaepHash: 'sha256' }, wrapped!)
		const decipher = createDecipheriv('aes-256-gcm', key, iv!)
		decipher.setAuthTag(tag!)
		const payload = JSON.parse(
			Buffer.concat([decipher.update(data!), decipher.final()]).toString(),
		)
		if (action === 'book_feed') {
			if (!shelf || typeof payload?.url !== 'string') throw Error()
			await shelf.setFeed(payload.url)
			return { configured: true }
		}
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
		if (!state.binding) {
			await results.clear()
			await rm(path + '.recipient', { force: true })
		}
		await save({ ...state, binding, authority: authority.href }, job)
		if (state.enabled) await start(job)
		return { bound: true }
	}
	if (!state.binding) throw Error()

	if (action === 'find_probe') {
		const api = albumApi(state.binding, job.signal)
		const { album, share } = state.binding
		const matches = (await api.albums(true)).filter(
			(a) => a.id === album || a.passphrase === share,
		)
		if (
			matches.length !== 1 ||
			matches[0]?.id !== album ||
			matches[0].passphrase !== share
		)
			throw Error()
		const sample = await api.finder.probe(
			AbortSignal.any([
				job.signal,
				AbortSignal.timeout(Math.max(1, job.deadline - Date.now() - 5000)),
			]),
			share,
		)
		return { ...sample, index: indexStatus() }
	}
	if (action === 'album_probe') {
		const source = z.enum(['team', 'incoming']).parse(args.source)
		const recipient = await readFile(path + '.recipient', 'utf8').then(
			Number,
			() => undefined,
		)
		check(job)
		return albumProbe(
			state.binding,
			albumApi(state.binding, job.signal),
			source,
			recipient,
			library(state.binding, fetch, Date.now, job.signal).photo,
		)
	}
	if (action === 'album' && state.authority && state.enabled) {
		const started = performance.now()
		const response = await fetch(state.authority, {
			method: 'POST',
			redirect: 'error',
			signal: AbortSignal.any([job.signal, AbortSignal.timeout(4000)]),
			headers: { 'x-home-album-read': args.ticket! },
		})
		if (response.status !== 200) throw Error()
		const grant = await response.json()
		check(job)
		if (grant?.kind === 'thumbnails') {
			if (!listener) throw Error()
			const hashes = z
				.array(z.string().regex(/^[a-f0-9]{64}$/))
				.max(256)
				.parse(grant.active)
			// Stop revoked reads before waiting on storage. New grants become
			// usable only after the encrypted atomic replacement succeeds.
			const prior = state.thumbnailGrants ?? []
			if (dirtyGrants || JSON.stringify(prior) !== JSON.stringify(hashes)) {
				dirtyGrants = true
				state.thumbnailGrants = prior.filter((p) => hashes.includes(p))
				await save({ ...state, thumbnailGrants: hashes }, job)
				dirtyGrants = false
			}
			return { address: host, pin: listener.pin }
		}
		if (grant?.kind === 'books') {
			if (!shelf || !listener) throw Error()
			const result = await shelf.grant(grant)
			if ('key' in result)
				return { ticket: [host, listener.pin, result.key].join(',') }
			return result
		}
		if (!results.status()) await beginIndex(state.binding)
		const lookup = grant?.request?.action === 'lookup'
		const times = lookup
			? {
					queueMs,
					redeemMs: Math.round(performance.now() - started),
					pairMs: 0,
					searchMs: 0,
					nativeCalls: 0,
					nativeMs: 0,
				}
			: undefined
		const journal = lookup
			? { created: {}, receipts: {} }
			: structuredClone(state.journal ?? { created: {}, receipts: {} })
		const recipient = lookup
			? undefined
			: await readFile(path + '.recipient', 'utf8').then(
					Number,
					() => undefined,
				)
		const result = await manage(
			state.binding,
			albumApi(state.binding, job.signal),
			grant,
			journal,
			async (next) => save({ ...state!, journal: structuredClone(next) }, job),
			recipient,
			results,
			times,
		)
		if (times) lastLookup = times
		return result
	}
	if (action === 'probe' || action === 'enable') {
		const result = await library(
			state.binding,
			fetch,
			Date.now,
			job.signal,
		).probe()
		check(job)
		if (action === 'probe') return result
		await start(job, true)
		return { enabled: true }
	}
	if (action === 'register' && listener && service) {
		const current = listener
		const { pin } = current
		// An expired request must not spend its one-use grant.
		check(job)
		const keys = await service.register(args.ticket!)
		// Tickets belong to the listener that issued them.
		if (listener !== current) throw Error()
		return { tickets: keys.map((key) => key && [host, pin, key].join(',')) }
	}
	throw Error()
}
let queue = Promise.resolve()
// Registration normally runs independently to meet its short playback deadline.
// An operator probe is exclusive even with respect to in-flight registrations.

const active = new Map<number, AbortController>()
parentPort!.on('message', ({ id, action, args, deadline, cancel }) => {
	if (cancel) {
		active.get(id)?.abort()
		return
	}
	const controller = new AbortController()
	active.set(id, controller)
	const timer = setTimeout(
		() => controller.abort(),
		Math.max(0, deadline - Date.now()),
	)
	const enqueued = performance.now()
	const run = async () => {
		try {
			const value = await command(
				action,
				args,
				{
					signal: controller.signal,
					deadline,
				},
				Math.round(performance.now() - enqueued),
			)
			parentPort!.postMessage({ id, value })
		} catch {
			parentPort!.postMessage({ id })
		} finally {
			clearTimeout(timer)
			active.delete(id)
		}
	}
	if (action === 'album_probe') {
		probes++
		const prior = [...registrations]
		queue = queue.then(async () => {
			try {
				await Promise.all(prior)
				await run()
			} finally {
				probes--
			}
		})
	} else if (action === 'register' && !probes) {
		const job = run()
		registrations.add(job)
		void job.finally(() => registrations.delete(job))
	} else queue = queue.then(run)
})

async function beginIndex(binding: Binding) {
	await results.begin(
		opaque('home.team.v1', binding.album, binding.share),
		async (signal) => {
			const api = albumApi(binding, signal, fetch, 30000)
			const paired = (await api.albums(true)).filter(
				(a) => a.id === binding.album || a.passphrase === binding.share,
			)
			if (
				paired.length !== 1 ||
				paired[0]?.id !== binding.album ||
				paired[0]?.passphrase !== binding.share
			)
				throw Error()
			return api.finder.index()
		},
		() => leases > 0 || registrations.size > 0 || probes > 0,
	)
}
