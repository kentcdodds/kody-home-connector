import { generateKeyPairSync, privateDecrypt, randomUUID } from 'node:crypto'
import type { HomeConnectorStorage } from '../../storage/index.ts'
import { connectorRuntimeSettings } from '../../storage/schema.ts'
import { decryptSecret, encryptSecret } from '../../storage/encrypted-secret.ts'

export async function deliver(token: string, payload: Record<string, unknown>) {
	const result = await fetch('https://api.kody.codes/v1/apps/fetch', {
		method: 'POST',
		redirect: 'error',
		signal: AbortSignal.timeout(15000),
		headers: {
			authorization: 'Bearer ' + token,
			'content-type': 'application/json',
		},
		body: JSON.stringify({
			app: '@kentcdodds/lutron',
			path: '/report',
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(payload),
		}),
	})
	if (!result.ok) {
		await result.body?.cancel()
		return result.status
	}
	const reply = (await result.json()) as { status?: number }
	return reply.status ?? 0
}

export function createReporter(
	storage: HomeConnectorStorage,
	connectorId: string,
) {
	const key = { connector_id: connectorId, setting_key: 'lutron.reporter' }
	let pair: ReturnType<typeof keys> | undefined
	function keys() {
		return generateKeyPairSync('rsa', { modulusLength: 3072 })
	}
	return {
		async configure(sealed?: string) {
			if (!sealed) {
				pair = keys()
				return {
					publicKey: pair.publicKey
						.export({ format: 'der', type: 'spki' })
						.toString('base64'),
				}
			}
			const current = pair
			pair = undefined
			if (!current) throw Error('Request a new provisioning key')
			let token: string
			try {
				token = privateDecrypt(
					{ key: current.privateKey, oaepHash: 'sha256' },
					Buffer.from(sealed, 'base64'),
				).toString()
			} catch {
				throw Error('Invalid sealed reporter')
			}
			if (
				!/^kody_at_[a-zA-Z0-9_-]+$/.test(token) ||
				(await deliver(token, {
					kind: 'levels',
					before: {},
					after: {},
					id: randomUUID(),
					at: Date.now(),
				}).catch(() => 0)) !== 204
			)
				throw Error('Reporter validation failed')
			const encrypted = encryptSecret({
				value: token,
				sharedSecret: storage.sharedSecret,
				missingSecretMessage: 'Missing connector encryption key',
			})
			await storage.db
				.query(connectorRuntimeSettings)
				.upsert({ ...key, value_json: JSON.stringify(encrypted) })
			return { configured: true }
		},
		async notify(payload: Record<string, unknown>) {
			const row = await storage.db.find(connectorRuntimeSettings, key)
			if (!row) return 0
			const token = decryptSecret(
				JSON.parse(row.value_json),
				storage.sharedSecret,
			)
			return token ? deliver(token, payload) : 0
		},
	}
}
