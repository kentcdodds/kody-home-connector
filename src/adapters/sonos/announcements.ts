import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import {
	defaultHomeLanListenHost,
	type HomeConnectorConfig,
} from '../../config.ts'
import type { HomeConnectorStorage } from '../../storage/index.ts'
import { sonosLibraries, sonosRecordings } from '../../storage/schema.ts'
import { encryptSecret, decryptSecret } from '../../storage/encrypted-secret.ts'
import { clipUri, type ClipResult, type ClipRequest } from './clips.ts'

import { liveActions, liveVoice } from './live-voice.ts'

const id = z.uuid()
const volume = z.number().int().min(1).max(70)
const settings = {
	name: z
		.string()
		.trim()
		.min(1)
		.max(48)
		.regex(/^[^\p{C}<>]+$/u),
	rooms: z
		.array(z.string().regex(/^[a-z][a-z0-9-]{0,47}$/))
		.min(1)
		.max(13)
		.refine((r) => new Set(r).size === r.length),
	volume,
}
const row = z.strictObject({
	id,
	...settings,
	ms: z.number().int().min(100).max(30000),
})
const library = z.strictObject({
	revision: z.number().int().nonnegative(),
	items: z.array(row).max(15),
})
const revision = library.shape.revision
const request = z.discriminatedUnion('action', [
	...liveActions,
	z.strictObject({ action: z.literal('live-capability') }),
	z.strictObject({ action: z.literal('list') }),
	z.strictObject({
		action: z.literal('part'),
		upload: id,
		part: z.number().int().min(0).max(6),
		data: z.string().min(4).max(192000),
	}),
	z.strictObject({
		action: z.literal('save'),
		revision,
		id: id.optional(),
		upload: id.optional(),
		...settings,
	}),
	z.strictObject({
		action: z.literal('order'),
		revision,
		order: z.array(id).max(15),
	}),
	z.strictObject({ action: z.literal('delete'), revision, id }),
	z.strictObject({ action: z.literal('undo'), revision, undo: id }),
	z.strictObject({
		action: z.literal('play'),
		playId: id,
		revision,
		id: id.optional(),
		upload: id.optional(),
		volume,
		playerId: z.string().min(1),
		host: z.ipv4(),
	}),
])
type Item = z.infer<typeof row>
type Play = (
	playerId: string,
	request: ClipRequest,
	host: string,
) => Promise<ClipResult>

// Only canonical 16 kHz mono signed PCM WAV. No metadata, extra chunks or
// trailing bytes. Sonos gets exactly the bytes checked here.
export function recording(data: string) {
	if (data.length > 1280060) throw Error()
	const b = Buffer.from(data, 'base64')
	if (
		b.length < 3244 ||
		b.length > 960044 ||
		b.length % 2 ||
		b.toString('base64') !== data ||
		b.toString('latin1', 0, 4) !== 'RIFF' ||
		b.readUInt32LE(4) !== b.length - 8 ||
		b.toString('latin1', 8, 16) !== 'WAVEfmt ' ||
		b.readUInt32LE(16) !== 16 ||
		b.readUInt16LE(20) !== 1 ||
		b.readUInt16LE(22) !== 1 ||
		b.readUInt32LE(24) !== 16000 ||
		b.readUInt32LE(28) !== 32000 ||
		b.readUInt16LE(32) !== 2 ||
		b.readUInt16LE(34) !== 16 ||
		b.toString('latin1', 36, 40) !== 'data' ||
		b.readUInt32LE(40) !== b.length - 44
	)
		throw Error()
	return b
}

export function createAnnouncements(
	config: HomeConnectorConfig,
	storage: HomeConnectorStorage,
	now = Date.now,
) {
	const live = liveVoice(
		'http://' + defaultHomeLanListenHost + ':' + config.port,
		now,
	)
	const key = { connector_id: config.homeConnectorId }
	const encrypt = (value: string) =>
		encryptSecret({
			value,
			sharedSecret: storage.sharedSecret,
			missingSecretMessage: 'Storage key required',
		})
	const decrypt = (value: string) => {
		const result = decryptSecret(value, storage.sharedSecret)
		if (!result || !value.startsWith('enc:v1:')) throw Error()
		return result
	}
	const attempts = new Map<string, { until: number }>()
	const uploads = new Map<string, { until: number; parts: string[] }>()
	const streams = new Map<
		string,
		{ until: number; host: string; bytes: Buffer }
	>()
	let deleted:
		| { until: number; token: string; item: Item; index: number; audio: string }
		| undefined
	function prune() {
		for (const cache of [uploads, streams, attempts])
			for (const [k, v] of cache) if (v.until <= now()) cache.delete(k)
		if (deleted && deleted.until <= now()) deleted = undefined
	}
	function expire(ms: number) {
		setTimeout(prune, ms + 5).unref()
	}
	function serve(req: IncomingMessage, res: ServerResponse) {
		if (live.serve(req, res)) return true
		if (!req.url?.startsWith('/private-voice/')) return false
		prune()
		const entry = streams.get(req.url)
		if (
			!entry ||
			entry.host !== req.socket.remoteAddress?.replace(/^::ffff:/, '') ||
			!['GET', 'HEAD'].includes(req.method ?? '')
		) {
			res.writeHead(404).end()
			return true
		}
		const { bytes } = entry
		const range = req.headers.range
		const match = range?.match(/^bytes=(\d+)-(\d*)$/)
		const start = Number(match?.[1] ?? 0),
			end = Math.min(bytes.length - 1, Number(match?.[2] || bytes.length - 1))
		if (range && (!match || start > end)) {
			res.writeHead(416, { 'Content-Range': 'bytes */' + bytes.length }).end()
			return true
		}
		res.writeHead(range ? 206 : 200, {
			'Content-Type': 'audio/wav',
			'Cache-Control': 'private, no-store',
			'Accept-Ranges': 'bytes',
			'Content-Length': end - start + 1,
			...(range
				? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length }
				: {}),
		})
		res.end(req.method === 'GET' ? bytes.subarray(start, end + 1) : undefined)
		return true
	}

	// Serialize local writers. A database transaction commits media and the
	// revision together. No player IO runs inside the transaction.
	let queue = Promise.resolve()
	async function run(payload: string, play: Play) {
		const op = request.parse(JSON.parse(payload))
		prune()
		if (op.action === 'live-capability') return { state: 'live-v1' }
		if (
			op.action === 'live-open' ||
			op.action === 'live-listen' ||
			op.action === 'live-data'
		)
			return live.call(op)
		if (op.action === 'part') {
			const upload = uploads.get(op.upload) ?? {
				until: now() + 90000,
				parts: [],
			}
			if (op.part !== upload.parts.length || (!op.part && uploads.size >= 8))
				throw Error()
			upload.parts.push(op.data)
			uploads.set(op.upload, upload)
			if (!op.part) expire(90000)
			return { state: 'staged' }
		}
		const work = queue.then(() =>
			storage.db.transaction(async (db) => {
				const prior = await db.find(sonosLibraries, key)
				const catalog = library.parse(
					prior
						? JSON.parse(decrypt(prior.manifest))
						: { revision: 0, items: [] },
				)
				if (op.action === 'list') return { state: 'ok', ...catalog }
				if (op.revision !== catalog.revision) return { state: 'changed' }
				const items = catalog.items
				const find = (target: string) => items.findIndex((x) => x.id === target)
				async function audio(target: string) {
					const stored = await db.find(sonosRecordings, { ...key, id: target })
					if (!stored || find(target) < 0) throw Error()
					return stored.audio
				}
				let undo: typeof deleted
				switch (op.action) {
					case 'play': {
						const attempt = op.playId + '/' + op.playerId
						if (attempts.has(attempt)) return { state: 'unknown' }
						if (!!op.id === !!op.upload) throw Error()
						const bytes = recording(
							op.id
								? decrypt(await audio(op.id))
								: (uploads.get(op.upload!)?.parts.join('') ?? ''),
						)
						if (streams.size >= 64) throw Error()
						const path =
							'/private-voice/' + randomBytes(32).toString('hex') + '.wav'
						const uri = clipUri.parse(
							new URL(
								'http://' + defaultHomeLanListenHost + ':' + config.port + path,
							).href,
						)
						attempts.set(attempt, { until: now() + 120000 })
						expire(120000)
						streams.set(path, { host: op.host, until: now() + 60000, bytes })
						expire(60000)
						return { state: 'stream', uri }
					}
					case 'save': {
						const index = op.id ? find(op.id) : items.length
						if (index < 0) throw Error()
						if (index >= 15) return { state: 'full' }
						const existing = items[index]
						const target = existing?.id ?? randomUUID()
						let ms = existing?.ms
						if (op.upload) {
							const data = uploads.get(op.upload)?.parts.join('')
							if (!data) throw Error()
							ms = Math.ceil((recording(data).length - 44) / 32)
							await db
								.query(sonosRecordings)
								.upsert({ ...key, id: target, audio: encrypt(data) })
						}
						items[index] = row.parse({
							id: target,
							name: op.name,
							rooms: op.rooms,
							volume: op.volume,
							ms,
						})
						break
					}
					case 'order': {
						if (
							op.order.length !== items.length ||
							new Set(op.order).size !== items.length
						)
							throw Error()
						catalog.items = op.order.map((target) =>
							row.parse(items[find(target)]),
						)
						break
					}
					case 'delete': {
						const index = find(op.id)
						const data = await audio(op.id)
						undo = {
							token: randomUUID(),
							until: now() + 15000,
							item: items[index],
							index,
							audio: data,
						}
						items.splice(index, 1)
						await db.delete(sonosRecordings, { ...key, id: op.id })
						break
					}
					case 'undo': {
						if (
							!deleted ||
							deleted.until <= now() ||
							deleted.token !== op.undo ||
							items.length >= 15
						)
							throw Error()
						items.splice(deleted.index, 0, deleted.item)
						await db.create(sonosRecordings, {
							...key,
							id: deleted.item.id,
							audio: deleted.audio,
						})
						break
					}
				}
				catalog.revision++
				await db.query(sonosLibraries).upsert({
					...key,
					manifest: encrypt(JSON.stringify(library.parse(catalog))),
				})
				return { state: 'ok', ...catalog, undo: undo?.token, removed: undo }
			}),
		)
		queue = work.then(
			() => {},
			() => {},
		)
		const result = await work
		if ('uri' in result && result.uri && op.action === 'play') {
			try {
				return await play(
					op.playerId,
					{ uri: result.uri, volume: op.volume },
					op.host,
				)
			} catch {
				return { state: 'unknown' }
			}
		}
		if ('removed' in result) {
			// Staged parts must survive a failed database commit until their expiry.
			if (op.action === 'save' && op.upload) uploads.delete(op.upload)
			deleted = result.removed
			if (deleted) expire(15000)
			return {
				state: result.state,
				items: result.items,
				revision: result.revision,
				undo: result.undo,
			}
		}
		return result
	}
	return {
		serve,
		async call(payload: string, play: Play) {
			try {
				return await run(payload, play)
			} catch {
				return { state: 'unavailable' }
			}
		},
	}
}
