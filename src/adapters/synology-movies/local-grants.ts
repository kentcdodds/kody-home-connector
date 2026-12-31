import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { decryptSecret, encryptSecret } from '../../storage/encrypted-secret.ts'
import type { StillGrant } from './stills.ts'

export type Saved = [string, StillGrant][]
// Only the verifier of the TV's random album key survives a NAS restart.
// Bind the encrypted file to the current connector pairing. No stream,
// one-use proof, image or playback position is restored.
export function localGrants(
	file: string,
	sharedSecret: string,
	pairing: string,
) {
	const secret = sharedSecret + '/local-albums/' + pairing
	return {
		load(): Saved {
			try {
				const raw = readFileSync(file, 'utf8')
				if (!raw.startsWith('enc:v1:')) return []
				const entries = JSON.parse(decryptSecret(raw, secret) ?? '[]')
				return Array.isArray(entries) ? entries : []
			} catch {
				return []
			}
		},
		save(entries: Saved) {
			try {
				const value = encryptSecret({
					value: JSON.stringify(entries),
					sharedSecret: secret,
					missingSecretMessage: 'Storage unavailable',
				})
				writeFileSync(file + '.new', value, { mode: 0o600 })
				renameSync(file + '.new', file)
			} catch {
				// Do not keep a previous snapshot containing a revoked verifier.
				rmSync(file, { force: true })
			}
		},
	}
}
