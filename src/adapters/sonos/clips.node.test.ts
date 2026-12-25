import { once } from 'node:events'
import { WebSocketServer, WebSocket } from 'ws'
import { expect, it } from 'vitest'
import { audioClip, clipUri } from './clips.ts'

const play = { uri: 'http://192.168.4.5:49377/message.wav', volume: 30 }
it.each([
	'success',
	'cancel',
	'unsupported',
	'timeout',
	'error',
	'wrong player',
	'drop',
])('clip: %s', async (mode) => {
	const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
	await once(server, 'listening')
	const address = server.address()
	if (typeof address !== 'object' || !address) throw Error()
	const commands: unknown[] = []
	const open = (url: string) => {
		server.on('connection', (ws) => {
			ws.on('message', (raw) => {
				const [header, options] = JSON.parse(raw.toString())
				if (!header.command)
					ws.send(
						JSON.stringify([{ success: false, householdId: 'house' }, {}]),
					)
				else if (header.command === 'getGroups')
					ws.send(
						JSON.stringify([
							{ success: true },
							{
								players: [
									{
										id:
											mode === 'wrong player' ? 'RINCON_OTHER' : 'RINCON_TEST',
										websocketUrl: url,
										capabilities: mode === 'unsupported' ? [] : ['AUDIO_CLIP'],
									},
								],
							},
						]),
					)
				else {
					commands.push([header, options])
					if (mode === 'drop') ws.terminate()
					else if (mode !== 'timeout')
						ws.send(
							JSON.stringify([
								{ success: mode !== 'error' },
								mode === 'cancel' ? {} : { id: 'clip' },
							]),
						)
				}
			})
		})
		return new WebSocket('ws://127.0.0.1:' + address.port)
	}
	try {
		const result = await audioClip(
			'192.168.4.6',
			'uuid:RINCON_TEST',
			mode === 'cancel' ? { clipId: 'clip' } : play,
			open,
			mode === 'timeout' ? 300 : 2000,
		)
		expect(result.state).toBe(
			(
				{
					unsupported: 'unsupported',
					timeout: 'unknown',
					drop: 'unknown',
					error: 'rejected',
					'wrong player': 'unreachable',
				} as Record<string, string>
			)[mode] ?? 'accepted',
		)
		expect(commands).toHaveLength(
			['unsupported', 'wrong player'].includes(mode) ? 0 : 1,
		)
		if (result.state === 'accepted') {
			expect(result.clipId).toBe('clip')
			expect(commands[0]).toEqual([
				{
					namespace: 'audioClip:1',
					command: mode === 'cancel' ? 'cancelAudioClip' : 'loadAudioClip',
					playerId: 'RINCON_TEST',
				},
				mode === 'cancel'
					? { id: 'clip' }
					: {
							name: 'Announcement',
							appId: 'codes.kody.home',
							streamUrl: play.uri,
							priority: 'LOW',
							volume: 30,
						},
			])
		}
	} finally {
		for (const client of server.clients) client.terminate()
		server.close()
	}
})
it('restricts clips to private literal addresses', () => {
	expect(clipUri.safeParse(play.uri).success).toBe(true)
	for (const uri of [
		'http://user@192.168.1.2',
		'http://127.0.0.1',
		'https://example.org',
		'http://169.254.169.254',
		'file:///tmp/test',
		'http://10.1',
		'http://8.8.8.8',
	])
		expect(clipUri.safeParse(uri).success).toBe(false)
})
