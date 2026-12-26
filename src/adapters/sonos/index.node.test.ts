import { beforeEach, expect, test } from 'vitest'
import { installHomeConnectorMockServer } from '../../../mocks/test-server.ts'
import { loadHomeConnectorConfig } from '../../config.ts'
import { createAppState } from '../../state.ts'
import { createHomeConnectorStorage } from '../../storage/index.ts'
import { createSonosAdapter } from './index.ts'
import {
	getSonosSpotifyServiceCache,
	saveSonosSpotifyServiceCache,
} from './repository.ts'
import {
	resetMockSonosState,
	playMockSonosUri,
	setMockSonosRejectedSpotifyServices,
} from './mock-driver.ts'

function createConfig() {
	process.env.MOCKS = 'true'
	process.env.HOME_CONNECTOR_ID = 'default'
	process.env.HOME_CONNECTOR_SHARED_SECRET =
		'home-connector-secret-home-connector-secret'
	process.env.WORKER_BASE_URL = 'http://localhost:3742'
	process.env.SONOS_DISCOVERY_URL = 'http://sonos.mock.local/discovery'
	process.env.VENSTAR_SCAN_CIDRS = '192.168.10.40/32'
	process.env.HOME_CONNECTOR_DB_PATH = ':memory:'
	return loadHomeConnectorConfig()
}

installHomeConnectorMockServer()

beforeEach(async () => {
	resetMockSonosState()
})

test('sonos scan persists discovered players and diagnostics', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const sonos = createSonosAdapter({
		config,
		state,
		storage,
	})

	try {
		const players = await sonos.scan()
		const status = await sonos.getStatus()

		expect(players.length).toBeGreaterThan(0)
		expect(status.allPlayers.length).toBe(players.length)
		expect(status.diagnostics).not.toBeNull()
	} finally {
		await storage.close()
	}
})

test('sonos favorite playback and queue operations work in mock mode', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const sonos = createSonosAdapter({
		config,
		state,
		storage,
	})

	try {
		const players = await sonos.scan()
		const playerId = players[0]!.playerId
		await sonos.adoptPlayer(playerId)

		const favorite = await sonos.playFavorite({
			playerId,
			title: 'Relaxing Piano Broadway Mix',
		})
		const queue = await sonos.listQueue(playerId)
		const statusAfterPlay = await sonos.getPlayerStatus(playerId)
		await sonos.removeQueueTrack({
			playerId,
			position: 1,
		})
		const queueAfterRemove = await sonos.listQueue(playerId)

		expect(favorite.title).toBe('Relaxing Piano Broadway Mix')
		expect(queue.length).toBeGreaterThan(0)
		expect(statusAfterPlay.transportState).toBe('PLAYING')
		expect(queueAfterRemove.length).toBe(queue.length - 1)
	} finally {
		await storage.close()
	}
})

test('sonos enqueue uri supports bare Spotify playlist containers in mock mode', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const sonos = createSonosAdapter({
		config,
		state,
		storage,
	})

	try {
		const players = await sonos.scan()
		const playerId = players[0]!.playerId
		await sonos.adoptPlayer(playerId)

		await sonos.playFavorite({
			playerId,
			title: 'Relaxing Piano Broadway Mix',
		})
		await sonos.nextTrack(playerId)
		const result = await sonos.enqueueUri({
			playerId,
			uri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M',
			clearQueue: true,
			enqueueAsNext: true,
			playNow: true,
		})
		const queue = await sonos.listQueue(playerId)
		const statusAfterPlay = await sonos.getPlayerStatus(playerId)

		expect(result).toMatchObject({
			firstTrackNumberEnqueued: 1,
			numTracksAdded: 2,
			newQueueLength: 2,
		})
		expect(queue[0]?.uri).toContain(
			'x-rincon-cpcontainer:1006286cspotify%3Aplaylist%3A37i9dQZF1DXcBWIGoYBM5M',
		)
		expect(statusAfterPlay.transportState).toBe('PLAYING')
		expect(statusAfterPlay.trackTitle).toBe(
			'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M Track 1',
		)
	} finally {
		await storage.close()
	}
})

test('sonos enqueue uri supports bare Spotify artist, show, and episode URIs in mock mode', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const sonos = createSonosAdapter({
		config,
		state,
		storage,
	})

	try {
		const players = await sonos.scan()
		const playerId = players[0]!.playerId
		await sonos.adoptPlayer(playerId)

		const cases = [
			{
				uri: 'spotify:artist:0OdUWJ0sBjDrqHygGUXeCF',
				expected:
					'x-rincon-cpcontainer:100e206cspotify%3AartistTopTracks%3A0OdUWJ0sBjDrqHygGUXeCF?sid=12&flags=8300&sn=6',
				numTracksAdded: 2,
			},
			{
				uri: 'spotify:show:5CfCWKI5pZ28U0uOzXkDHe',
				expected:
					'x-rincon-cpcontainer:1006206cspotify%3Ashow%3A5CfCWKI5pZ28U0uOzXkDHe?sid=12&flags=8300&sn=6',
				numTracksAdded: 2,
			},
			{
				uri: 'spotify:episode:512ojhOuo1ktJprKbVcKyQ',
				expected:
					'x-sonos-spotify:spotify%3Aepisode%3A512ojhOuo1ktJprKbVcKyQ?sid=12&flags=8224&sn=6',
				numTracksAdded: 1,
			},
		]
		for (const entry of cases) {
			const result = await sonos.enqueueUri({
				playerId,
				uri: entry.uri,
				clearQueue: true,
			})
			const queue = await sonos.listQueue(playerId)
			expect(result.numTracksAdded).toBe(entry.numTracksAdded)
			expect(queue[0]?.uri).toContain(entry.expected)
			expect(queue[0]?.metadata).toContain('SA_RINCON3079_X_#Svc3079-mock')
		}
		await expect(
			sonos.enqueueUri({ playerId, uri: 'spotify:concert:abc' }),
		).rejects.toMatchObject({
			name: 'SonosCallerError',
			homeConnectorCaptureContext: {
				shouldCapture: false,
				tags: { sonos_caller_error: 'spotify_concert_unplayable' },
			},
		})
	} finally {
		await storage.close()
	}
})

test('sonos Spotify playback works without favorites via fallback, then cache', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const sonos = createSonosAdapter({
		config,
		state,
		storage,
	})

	try {
		const players = await sonos.scan()
		const playerId = players[0]!.playerId
		const householdId = players[0]!.householdId
		await sonos.adoptPlayer(playerId)
		for (const favorite of await sonos.listFavorites(playerId)) {
			await sonos.deleteFavorite({ playerId, favoriteId: favorite.favoriteId })
		}
		await sonos.clearQueue(playerId)
		await saveSonosSpotifyServiceCache(
			storage,
			config.homeConnectorId,
			'Sonos_OtherHousehold',
			{
				sid: '9',
				sn: '3',
				descToken: 'SA_RINCON2311_X_#Svc2311-mock',
				source: 'account',
			},
		)

		await sonos.enqueueUri({ playerId, uri: 'spotify:artist:abc' })
		const queueAfterFallback = await sonos.listQueue(playerId)
		const cachedAfterFallback = await getSonosSpotifyServiceCache(
			storage,
			config.homeConnectorId,
			householdId,
		)

		expect(queueAfterFallback[0]?.uri).toContain(
			'x-rincon-cpcontainer:100e206cspotify%3AartistTopTracks%3Aabc?sid=12&flags=8300&sn=6',
		)
		expect(queueAfterFallback[0]?.metadata).toContain(
			'SA_RINCON3079_X_#Svc3079-0-Token',
		)
		expect(cachedAfterFallback).toEqual({
			sid: '12',
			sn: '6',
			descToken: 'SA_RINCON3079_X_#Svc3079-0-Token',
			source: 'fallback',
		})

		await sonos.clearQueue(playerId)
		await sonos.enqueueUri({ playerId, uri: 'spotify:episode:abc' })
		const queueAfterCache = await sonos.listQueue(playerId)

		expect(queueAfterCache[0]?.uri).toBe(
			'x-sonos-spotify:spotify%3Aepisode%3Aabc?sid=12&flags=8224&sn=6',
		)
		expect(
			await getSonosSpotifyServiceCache(
				storage,
				config.homeConnectorId,
				householdId,
			),
		).toMatchObject({ source: 'cache' })
		expect(
			await getSonosSpotifyServiceCache(
				storage,
				config.homeConnectorId,
				'Sonos_OtherHousehold',
			),
		).toMatchObject({ sid: '9', sn: '3' })
	} finally {
		await storage.close()
	}
})

test('sonos Spotify playback skips service info that Sonos rejects', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const sonos = createSonosAdapter({
		config,
		state,
		storage,
	})

	try {
		const players = await sonos.scan()
		const playerId = players[0]!.playerId
		await sonos.adoptPlayer(playerId)
		await sonos.clearQueue(playerId)
		// The seeded Spotify favorite uses sid=12 sn=6; make that account stale.
		setMockSonosRejectedSpotifyServices(['12|6'])

		const result = await sonos.enqueueUri({
			playerId,
			uri: 'spotify:artist:abc',
		})
		const queue = await sonos.listQueue(playerId)

		expect(result.newQueueLength).toBe(queue.length)
		expect(queue.map((entry) => entry.uri)).toEqual([
			expect.stringContaining('?sid=12&flags=8300&sn=7'),
			expect.stringContaining('?sid=12&flags=8300&sn=7'),
		])
		expect(
			await getSonosSpotifyServiceCache(
				storage,
				config.homeConnectorId,
				players[0]!.householdId,
			),
		).toMatchObject({ sid: '12', sn: '7', source: 'fallback' })
	} finally {
		await storage.close()
	}
})

test('sonos Spotify playback rethrows the first rejection when every candidate fails', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const sonos = createSonosAdapter({
		config,
		state,
		storage,
	})

	try {
		const players = await sonos.scan()
		const playerId = players[0]!.playerId
		await sonos.adoptPlayer(playerId)
		await sonos.clearQueue(playerId)
		setMockSonosRejectedSpotifyServices(['12|6', '12|7', '9|6', '9|7'])

		await expect(
			sonos.enqueueUri({ playerId, uri: 'spotify:episode:abc' }),
		).rejects.toMatchObject({
			name: 'SonosSoapError',
			message: expect.stringContaining('sid=12 sn=6:'),
			homeConnectorCaptureContext: {
				tags: { sonos_failure_cause_class: 'http_error' },
			},
		})
		expect(await sonos.listQueue(playerId)).toEqual([])
		expect(
			await getSonosSpotifyServiceCache(
				storage,
				config.homeConnectorId,
				players[0]!.householdId,
			),
		).toBeNull()
	} finally {
		await storage.close()
	}
})

test('sonos create and delete favorite update mock favorites', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const sonos = createSonosAdapter({
		config,
		state,
		storage,
	})

	try {
		const players = await sonos.scan()
		const playerId = players[0]!.playerId
		await sonos.adoptPlayer(playerId)

		const favorite = await sonos.createFavorite({
			playerId,
			title: 'July Fourth Playlist',
			uri: 'x-rincon-cpcontainer:1006286cspotify%3Aplaylist%3Ajulyfourth?sid=12&flags=10348&sn=6',
			metadata:
				'<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"><item id="1006286cspotify%3Aplaylist%3Ajulyfourth" parentID="1006286cspotify%3Aplaylist%3Ajulyfourth" restricted="true"><dc:title>July Fourth Playlist</dc:title><upnp:class>object.container.playlistContainer</upnp:class><desc id="cdudn" nameSpace="urn:schemas-rinconnetworks-com:metadata-1-0/">SA_RINCON3079_X_#Svc3079-mock</desc></item></DIDL-Lite>',
			description: 'Spotify',
		})
		const favorites = await sonos.listFavorites(playerId)
		const originalSecondFavoriteId = favorites.find(
			(entry) => entry.title === 'Upbeat Dance Mix',
		)?.favoriteId
		await sonos.playFavorite({
			playerId,
			favoriteId: favorite.favoriteId,
		})
		const statusAfterPlay = await sonos.getPlayerStatus(playerId)
		await sonos.deleteFavorite({
			playerId,
			favoriteId: favorite.favoriteId,
		})
		const favoritesAfterDelete = await sonos.listFavorites(playerId)
		const secondFavoriteIdAfterDelete = favoritesAfterDelete.find(
			(entry) => entry.title === 'Upbeat Dance Mix',
		)?.favoriteId

		expect(favorite).toMatchObject({
			favoriteId: expect.stringMatching(/^FV:2\//),
			title: 'July Fourth Playlist',
		})
		expect(
			favorites.some((entry) => entry.favoriteId === favorite.favoriteId),
		).toBe(true)
		expect(statusAfterPlay.transportState).toBe('PLAYING')
		expect(
			favoritesAfterDelete.some(
				(entry) => entry.favoriteId === favorite.favoriteId,
			),
		).toBe(false)
		expect(secondFavoriteIdAfterDelete).toBe(originalSecondFavoriteId)
	} finally {
		await storage.close()
	}
})

test('sonos caller selection errors are marked as expected Sentry noise', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const sonos = createSonosAdapter({
		config,
		state,
		storage,
	})

	try {
		const players = await sonos.scan()
		for (const player of players) {
			await sonos.adoptPlayer(player.playerId)
		}

		const multiplePlayersError = await sonos
			.getPlayerStatus()
			.catch((error: unknown) => error)
		expect(multiplePlayersError).toMatchObject({
			name: 'SonosCallerError',
			message: 'Multiple Sonos players are available. Specify a playerId.',
			homeConnectorCaptureContext: {
				shouldCapture: false,
				tags: {
					connector_vendor: 'sonos',
					sonos_caller_error: 'multiple_players',
				},
			},
		})

		await expect(sonos.adoptPlayer('missing-player')).rejects.toThrowError(
			expect.objectContaining({
				name: 'SonosCallerError',
				message: 'Sonos player "missing-player" was not found.',
				homeConnectorCaptureContext: {
					shouldCapture: false,
					tags: {
						connector_vendor: 'sonos',
						sonos_caller_error: 'player_not_found',
					},
				},
			}),
		)
	} finally {
		await storage.close()
	}
})

test('sonos grouping and audio input commands work in mock mode', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const sonos = createSonosAdapter({
		config,
		state,
		storage,
	})

	try {
		const players = await sonos.scan()
		const sourcePlayerId = players[0]!.playerId
		const secondPlayerId = players[1]!.playerId
		await sonos.adoptPlayer(sourcePlayerId)
		await sonos.adoptPlayer(secondPlayerId)

		await sonos.groupPlayers({
			playerId: secondPlayerId,
			coordinatorPlayerId: sourcePlayerId,
		})
		const groupsAfterGroup = await sonos.listGroups(sourcePlayerId)
		await sonos.selectAudioInput(sourcePlayerId)
		const audioInput = await sonos.getAudioInput(sourcePlayerId)
		const statusAfterLineIn = await sonos.getPlayerStatus(sourcePlayerId)
		const tvInput = await sonos.selectTvInput(sourcePlayerId)
		const statusAfterTv = await sonos.getPlayerStatus(sourcePlayerId)
		await sonos.setLineInLevel(sourcePlayerId, 8, 8)
		await sonos.startLineInToGroup({
			sourcePlayerId,
			coordinatorPlayerId: sourcePlayerId,
		})
		await sonos.ungroupPlayer(secondPlayerId)
		const groupsAfterUngroup = await sonos.listGroups(sourcePlayerId)

		expect(groupsAfterGroup.some((group) => group.members.length === 2)).toBe(
			true,
		)
		expect(audioInput.supported).toBe(true)
		expect(audioInput.lineInUri).toContain('x-rincon-stream:')
		expect(audioInput.tvInputUri).toMatch(/x-sonos-htastream:.*:spdif/)
		expect(statusAfterLineIn.currentUri).toBe(audioInput.lineInUri)
		expect(tvInput.uri).toBe(audioInput.tvInputUri)
		expect(statusAfterTv.currentUri).toBe(audioInput.tvInputUri)
		expect(statusAfterTv.currentUri).not.toBe(statusAfterLineIn.currentUri)
		expect(
			groupsAfterUngroup.every((group) => group.members.length === 1),
		).toBe(true)
	} finally {
		await storage.close()
	}
})

test('player and group diagnostics omit private media references', async () => {
	const config = createConfig()
	const storage = await createHomeConnectorStorage(config)
	const sonos = createSonosAdapter({ config, state: createAppState(), storage })
	try {
		const playerId = (await sonos.scan())[0]!.playerId
		await sonos.adoptPlayer(playerId)
		for (const prefix of [
			'/play-on/stream/',
			'/private-voice/',
			'/ordinary/',
		]) {
			playMockSonosUri({
				playerId,
				uri: 'http://local.invalid' + prefix + 'fixture',
				title: prefix + 'fixture',
			})
			const player = await sonos.getPlayerStatus(playerId)
			const group = await sonos.getGroupStatus(player.group!.groupId, playerId)
			for (const status of [player, group])
				if (prefix === '/ordinary/') {
					expect(status.trackUri).toBe('http://local.invalid/ordinary/fixture')
					expect(status.trackTitle).toBe('/ordinary/fixture')
				} else expect(JSON.stringify(status).includes(prefix)).toBe(false)
		}
	} finally {
		await storage.close()
	}
})
