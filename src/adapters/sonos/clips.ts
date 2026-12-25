import { isIPv4 } from 'node:net'
import WebSocket from 'ws'
import { z } from 'zod'

function lan(host: string) {
	return (
		isIPv4(host) &&
		/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(host) &&
		!/\.(0|255)$/.test(host)
	)
}
export const clipUri = z
	.string()
	.max(2048)
	.refine((value) => {
		try {
			const u = new URL(value)
			return (
				/^https?:\/\//.test(value) &&
				value.split('/')[2] === u.host &&
				lan(u.hostname) &&
				!u.username &&
				!u.password &&
				!u.hash
			)
		} catch {
			return false
		}
	})
export const clipId = z.string().min(1).max(256)
export type ClipRequest =
	| { uri: string; volume: number; name?: string }
	| { clipId: string }
export type ClipResult =
	| { state: 'accepted'; clipId: string }
	| { state: 'unsupported' | 'unreachable' | 'unknown' | 'rejected' }

function connect(url: string) {
	// Sonos serves self-signed certificates. Scope this exception to a stored
	// LAN destination and verify its advertised URL and UDN before any write.
	return new WebSocket(url, 'v1.api.smartspeaker.audio', {
		rejectUnauthorized: false,
		headers: { 'X-Sonos-Api-Key': '123e4567-e89b-12d3-a456-426655440000' },
		maxPayload: 1024 * 1024,
		followRedirects: false,
	})
}

export async function audioClip(
	host: string,
	udn: string,
	input: ClipRequest,
	open = connect,
	timeout = 4000,
): Promise<ClipResult> {
	const playerId = udn.replace(/^uuid:/, '')
	if (!lan(host) || !/^RINCON_[A-Za-z0-9]+$/.test(playerId))
		return { state: 'unreachable' }
	const url = 'wss://' + host + ':1443/websocket/api'
	return new Promise((resolve) => {
		const ws = open(url)
		let stage: 'identity' | 'groups' | 'write' = 'identity'
		let done = false
		function finish(result: ClipResult) {
			if (done) return
			done = true
			clearTimeout(timer)
			resolve(result)
			ws.terminate()
		}
		const lost = () =>
			finish({ state: stage === 'write' ? 'unknown' : 'unreachable' })
		const timer = setTimeout(lost, timeout)
		ws.on('error', lost).on('close', lost)
		// Like sonos-websocket, obtain the household from the empty command response.
		ws.once('open', () => ws.send('[{},{}]'))
		ws.on('message', (raw) => {
			if (done) return
			try {
				const [header, data] = JSON.parse(raw.toString())
				if (stage === 'identity') {
					if (typeof header.householdId !== 'string' || !header.householdId)
						return lost()
					stage = 'groups'
					ws.send(
						JSON.stringify([
							{
								namespace: 'groups:1',
								command: 'getGroups',
								householdId: header.householdId,
							},
							{},
						]),
					)
				} else if (stage === 'groups') {
					if (header.success !== true) return lost()
					const player = data.players.find(
						(p: { id: string; websocketUrl: string }) =>
							p.id === playerId && p.websocketUrl === url,
					)
					if (!player) return lost()
					if (
						!Array.isArray(player.capabilities) ||
						!player.capabilities.includes('AUDIO_CLIP')
					)
						return finish({ state: 'unsupported' })
					const cancel = 'clipId' in input
					// CUSTOM is output-only. A streamUrl implies a custom clip.
					const options = cancel
						? { id: input.clipId }
						: {
								name: input.name ?? 'Announcement',
								appId: 'codes.kody.home',
								streamUrl: input.uri,
								priority: 'LOW',
								volume: input.volume,
							}
					stage = 'write'
					ws.send(
						JSON.stringify([
							{
								namespace: 'audioClip:1',
								command: cancel ? 'cancelAudioClip' : 'loadAudioClip',
								playerId,
							},
							options,
						]),
					)
				} else {
					if (header.success === false)
						return finish({
							state:
								data?.errorCode === 'ERROR_NOT_CAPABLE'
									? 'unsupported'
									: 'rejected',
						})
					const id = 'clipId' in input ? input.clipId : data?.id
					if (header.success !== true || !clipId.safeParse(id).success)
						return lost()
					finish({ state: 'accepted', clipId: id })
				}
			} catch {
				lost()
			}
		})
	})
}
