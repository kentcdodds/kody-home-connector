import { createAnnouncements } from './announcements.ts'
import { audioClip, type ClipRequest, type ClipResult } from './clips.ts'
import { type HomeConnectorConfig } from '../../config.ts'
import { type HomeConnectorErrorCaptureContext } from '../../sentry.ts'
import { type HomeConnectorState } from '../../state.ts'
import { type HomeConnectorStorage } from '../../storage/index.ts'
import {
	getMockSonosAudioInput,
	getMockSonosGroupStatus,
	getMockSonosPlayerStatus,
	listMockSonosFavorites,
	listMockSonosGroups,
	listMockSonosLibraryEntries,
	listMockSonosQueue,
	listMockSonosSavedQueues,
	pauseMockSonos,
	playMockSonos,
	playMockSonosFavorite,
	playMockSonosSavedQueue,
	playMockSonosUri,
	previousMockSonosTrack,
	searchMockSonosFavorites,
	searchMockSonosLocalLibrary,
	searchMockSonosSavedQueues,
	selectMockSonosAudioInput,
	selectMockSonosTvInput,
	setMockSonosBass,
	setMockSonosLineInLevel,
	setMockSonosLoudness,
	setMockSonosMute,
	setMockSonosPlayMode,
	setMockSonosTreble,
	setMockSonosVolume,
	startMockSonosLineInToGroup,
	stopMockSonos,
	stopMockSonosLineInToGroup,
	groupMockSonosPlayers,
	adjustMockSonosVolume,
	clearMockSonosQueue,
	createMockSonosFavorite,
	deleteMockSonosFavorite,
	enqueueMockSonosFavorite,
	enqueueMockSonosUri,
	enqueueMockSonosSavedQueue,
	nextMockSonosTrack,
	removeMockSonosQueueTrack,
	seekMockSonosTrack,
	ungroupMockSonosPlayer,
} from './mock-driver.ts'
import {
	adoptSonosPlayer,
	getSonosSpotifyServiceCache,
	listSonosPlayers,
	requireSonosPlayer,
	saveSonosSpotifyServiceCache,
	upsertDiscoveredSonosPlayers,
} from './repository.ts'
import {
	addSonosUriToQueueLive,
	browseAllSonosContent,
	clearSonosQueueLive,
	createSonosFavoriteLive,
	deleteSonosFavoriteLive,
	enqueueSonosEntryIntoQueueLive,
	getSonosAudioInputLive,
	getSonosBassLive,
	getSonosGroupsLive,
	getSonosLoudnessLive,
	getSonosMediaInfoLive,
	getSonosMuteLive,
	getSonosPlaybackMetadataLive,
	getSonosPositionInfoLive,
	getSonosTransportInfoLive,
	getSonosTrebleLive,
	getSonosVolumeLive,
	groupSonosPlayerLive,
	listSonosFavoritesLive,
	listSonosLibraryEntriesLive,
	listSonosMusicServiceAccountsLive,
	listSonosQueueLive,
	listSonosSavedQueuesLive,
	nextSonosTrackLive,
	pauseSonosLive,
	playSonosLive,
	previousSonosTrackLive,
	removeSonosQueueTrackLive,
	removeSonosQueueTrackRangeLive,
	searchSonosLocalLibraryLive,
	selectSonosAudioInputLive,
	selectSonosTvInputLive,
	setSonosBassLive,
	setSonosLineInLevelLive,
	setSonosLoudnessLive,
	setSonosMuteLive,
	setSonosPlayModeLive,
	setSonosRelativeVolumeLive,
	setSonosTransportUriLive,
	setSonosTrebleLive,
	setSonosVolumeLive,
	startSonosLineInToGroupLive,
	stopSonosLineInToGroupLive,
	stopSonosLive,
	stripSonosUuidPrefix,
	seekSonosTrackLive,
	seekSonosQueueTrackLive,
	ungroupSonosPlayerLive,
} from './soap-client.ts'
import { scanSonosPlayers } from './discovery.ts'
import {
	assertPlayableSpotifyContent,
	buildSonosSpotifyUri,
	createSpotifyMetadataUnavailableError,
	createSpotifyServiceCandidateResolver,
	isSpotifyContentUri,
	parseSpotifyUri,
	type SpotifyMetadataEntry,
	type SpotifyServiceCandidate,
} from './spotify.ts'
import {
	type SonosCreatedFavorite,
	type SonosDidlEntry,
	type SonosFavorite,
	type SonosGroup,
	type SonosLibraryCategory,
	type SonosPersistedPlayer,
	type SonosQueueEnqueueResult,
	type SonosSavedQueue,
} from './types.ts'
import { buildSonosTvInputUri } from './input-uris.ts'

function isMockSonosHost(host: string) {
	return host.endsWith('.mock.local')
}

function createSonosCallerError(
	message: string,
	code: string,
): Error & {
	homeConnectorCaptureContext: HomeConnectorErrorCaptureContext
} {
	const error = new Error(message) as Error & {
		homeConnectorCaptureContext: HomeConnectorErrorCaptureContext
	}
	error.name = 'SonosCallerError'
	error.homeConnectorCaptureContext = {
		shouldCapture: false,
		tags: {
			connector_vendor: 'sonos',
			sonos_caller_error: code,
		},
	}
	return error
}

/** Sonos rejected the URI (UPnP fault), e.g. because the account is wrong. */
function isSonosUriRejection(error: unknown) {
	const tags = (
		error as {
			homeConnectorCaptureContext?: HomeConnectorErrorCaptureContext
		} | null
	)?.homeConnectorCaptureContext?.tags
	return (
		tags?.sonos_failure_cause_class === 'http_error' &&
		Boolean(tags.sonos_upnp_error)
	)
}

function normalizeQuery(value: string) {
	return value.trim().toLowerCase()
}

function matchByIdOrTitle<
	T extends { title: string | null } & Record<string, unknown>,
>(
	entries: Array<T>,
	input: {
		idField: string
		id?: string
		title?: string
	},
) {
	if (input.id) {
		const match = entries.find(
			(entry) => String(entry[input.idField] ?? '') === input.id,
		)
		if (match) return match
	}
	if (input.title) {
		const normalizedTitle = normalizeQuery(input.title)
		const exact = entries.find(
			(entry) => normalizeQuery(entry.title ?? '') === normalizedTitle,
		)
		if (exact) return exact
		const fuzzy = entries.find((entry) =>
			normalizeQuery(entry.title ?? '').includes(normalizedTitle),
		)
		if (fuzzy) return fuzzy
	}
	return null
}

// The receiver can echo its URL into track metadata as well as URI fields.
function publicStatus<
	T extends {
		currentUri: string | null
		trackUri: string | null
		trackTitle: string | null
		trackAlbum: string | null
		trackArtist: string | null
	},
>(status: T): T {
	if (
		[
			status.currentUri,
			status.trackUri,
			status.trackTitle,
			status.trackAlbum,
			status.trackArtist,
		].some(
			(value) => value && /\/(?:play-on\/stream|private-voice)\//i.test(value),
		)
	) {
		return {
			...status,
			currentUri: null,
			trackUri: null,
			trackTitle: null,
			trackArtist: null,
			trackAlbum: null,
		}
	}
	return status
}

export function createSonosAdapter(input: {
	config: HomeConnectorConfig
	state: HomeConnectorState
	storage: HomeConnectorStorage
}) {
	function getKnownPlayers() {
		return listSonosPlayers(input.storage, input.config.homeConnectorId)
	}

	async function getAdoptedPlayers() {
		return (await getKnownPlayers()).filter((player) => player.adopted)
	}

	async function resolvePlayer(playerId?: string) {
		if (playerId) {
			return requireSonosPlayer(
				input.storage,
				input.config.homeConnectorId,
				playerId,
			)
		}
		const adoptedPlayers = await getAdoptedPlayers()
		if (adoptedPlayers.length === 1) return adoptedPlayers[0]
		const allPlayers = await getKnownPlayers()
		if (allPlayers.length === 1) return allPlayers[0]
		if (adoptedPlayers.length > 1 || allPlayers.length > 1) {
			throw createSonosCallerError(
				'Multiple Sonos players are available. Specify a playerId.',
				'multiple_players',
			)
		}
		throw createSonosCallerError(
			'No Sonos players are currently known. Run sonos_scan_players first.',
			'no_players',
		)
	}

	async function resolveHouseholdPlayer(playerId?: string) {
		if (playerId) {
			const player = await resolvePlayer(playerId)
			if (player.adopted) return player
			const adoptedPlayers = await getAdoptedPlayers()
			if (player.householdId) {
				return (
					adoptedPlayers.find(
						(entry) => entry.householdId === player.householdId,
					) ?? player
				)
			}
			return adoptedPlayers[0] ?? player
		}
		const adoptedPlayers = await getAdoptedPlayers()
		if (adoptedPlayers[0]) return adoptedPlayers[0]
		const allPlayers = await getKnownPlayers()
		if (allPlayers[0]) return allPlayers[0]
		throw createSonosCallerError(
			'No Sonos players are currently known. Run sonos_scan_players first.',
			'no_players',
		)
	}

	async function listGroups(playerId?: string) {
		const householdPlayer = await resolveHouseholdPlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(householdPlayer.host)) {
			return listMockSonosGroups()
		}
		return await getSonosGroupsLive({
			host: householdPlayer.host,
			players: await getKnownPlayers(),
		})
	}

	async function listPlayersWithGroups() {
		const players = await getKnownPlayers()
		const groups =
			players.length === 0 ? [] : await listGroups(players[0]?.playerId)
		const groupByPlayerId = new Map<string, SonosGroup>()
		for (const group of groups) {
			for (const member of group.members) {
				groupByPlayerId.set(member.playerId, group)
			}
		}
		return players.map((player) => ({
			...player,
			groupId: groupByPlayerId.get(player.playerId)?.groupId ?? null,
			coordinatorPlayerId:
				groupByPlayerId.get(player.playerId)?.coordinatorPlayerId ?? null,
		}))
	}

	async function getPlayerStatus(playerId?: string) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			return getMockSonosPlayerStatus(player.playerId)
		}
		const [
			groups,
			transport,
			media,
			position,
			volume,
			muted,
			bass,
			treble,
			loudness,
			audioInput,
		] = await Promise.all([
			listGroups(player.playerId),
			getSonosTransportInfoLive(player.host),
			getSonosMediaInfoLive(player.host),
			getSonosPositionInfoLive(player.host),
			getSonosVolumeLive(player.host),
			getSonosMuteLive(player.host),
			getSonosBassLive(player.host),
			getSonosTrebleLive(player.host),
			getSonosLoudnessLive(player.host),
			getSonosAudioInputLive({
				host: player.host,
				player,
			}),
		])
		return {
			player,
			group:
				groups.find((group) =>
					group.members.some((member) => member.playerId === player.playerId),
				) ?? null,
			transportState: transport.transportState,
			transportStatus: transport.transportStatus,
			currentUri: media.currentUri,
			trackUri: position.trackUri,
			trackTitle: position.trackTitle,
			trackArtist: position.trackArtist,
			trackAlbum: position.trackAlbum,
			trackPosition: position.trackPosition,
			queueLength: media.queueLength,
			volume,
			muted,
			bass,
			treble,
			loudness,
			audioInput,
		}
	}

	async function getGroupStatus(groupId: string, playerId?: string) {
		const groups = await listGroups(playerId)
		const group = groups.find((entry) => entry.groupId === groupId)
		if (!group) {
			throw createSonosCallerError(
				`Sonos group "${groupId}" was not found.`,
				'group_not_found',
			)
		}
		if (
			input.config.mocksEnabled &&
			group.coordinatorPlayerId &&
			isMockSonosHost((await resolvePlayer(group.coordinatorPlayerId)).host)
		) {
			return getMockSonosGroupStatus(groupId)
		}
		const coordinator = await resolvePlayer(
			group.coordinatorPlayerId ?? undefined,
		)
		const [transport, media, position] = await Promise.all([
			getSonosTransportInfoLive(coordinator.host),
			getSonosMediaInfoLive(coordinator.host),
			getSonosPositionInfoLive(coordinator.host),
		])
		return {
			group,
			transportState: transport.transportState,
			transportStatus: transport.transportStatus,
			currentUri: media.currentUri,
			trackUri: position.trackUri,
			trackTitle: position.trackTitle,
			trackArtist: position.trackArtist,
			trackAlbum: position.trackAlbum,
			trackPosition: position.trackPosition,
			queueLength: media.queueLength,
		}
	}

	async function listFavorites(playerId?: string) {
		const householdPlayer = await resolveHouseholdPlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(householdPlayer.host)) {
			return listMockSonosFavorites()
		}
		return await listSonosFavoritesLive(householdPlayer.host)
	}

	async function searchFavorites(query: string, playerId?: string) {
		if (!query.trim()) {
			return await listFavorites(playerId)
		}
		const householdPlayer = await resolveHouseholdPlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(householdPlayer.host)) {
			return searchMockSonosFavorites(query)
		}
		return (await listFavorites(playerId)).filter((entry) =>
			normalizeQuery(entry.title ?? '').includes(normalizeQuery(query)),
		)
	}

	async function listSavedQueues(playerId?: string) {
		const householdPlayer = await resolveHouseholdPlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(householdPlayer.host)) {
			return listMockSonosSavedQueues()
		}
		return await listSonosSavedQueuesLive(householdPlayer.host)
	}

	async function searchSavedQueues(query: string, playerId?: string) {
		if (!query.trim()) {
			return await listSavedQueues(playerId)
		}
		const householdPlayer = await resolveHouseholdPlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(householdPlayer.host)) {
			return searchMockSonosSavedQueues(query)
		}
		return (await listSavedQueues(playerId)).filter((entry) =>
			normalizeQuery(entry.title ?? '').includes(normalizeQuery(query)),
		)
	}

	async function listQueue(playerId?: string) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			return listMockSonosQueue(player.playerId)
		}
		return await listSonosQueueLive({
			host: player.host,
			player,
		})
	}

	async function clearQueue(playerId?: string) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			clearMockSonosQueue(player.playerId)
			return
		}
		const queuePlayer = await resolvePlaybackCoordinator(player)
		await clearSonosQueueLive(queuePlayer.host)
	}

	async function removeQueueTrack(inputArgs: {
		playerId?: string
		queueItemId?: string
		position?: number
	}) {
		const player = await resolvePlayer(inputArgs.playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			removeMockSonosQueueTrack({
				playerId: player.playerId,
				queueItemId: inputArgs.queueItemId,
				position: inputArgs.position,
			})
			return
		}
		let queueItemId = inputArgs.queueItemId
		const queuePlayer = await resolvePlaybackCoordinator(player)
		if (!queueItemId && typeof inputArgs.position === 'number') {
			const queue = await listQueue(queuePlayer.playerId)
			queueItemId =
				queue.find((track) => track.position === inputArgs.position)
					?.queueItemId ?? undefined
		}
		if (!queueItemId) {
			throw createSonosCallerError(
				'Specify a queueItemId or a valid 1-based queue position.',
				'queue_item_required',
			)
		}
		await removeSonosQueueTrackLive(queuePlayer.host, queueItemId)
	}

	async function resolveFavorite(inputArgs: {
		playerId?: string
		favoriteId?: string
		title?: string
	}) {
		const favorites = await listFavorites(inputArgs.playerId)
		const favorite = matchByIdOrTitle(favorites, {
			idField: 'favoriteId',
			id: inputArgs.favoriteId,
			title: inputArgs.title,
		})
		if (!favorite) {
			throw createSonosCallerError(
				'Sonos favorite was not found.',
				'favorite_not_found',
			)
		}
		return favorite as SonosFavorite
	}

	async function resolveSavedQueue(inputArgs: {
		playerId?: string
		savedQueueId?: string
		title?: string
	}) {
		const savedQueues = await listSavedQueues(inputArgs.playerId)
		const savedQueue = matchByIdOrTitle(savedQueues, {
			idField: 'savedQueueId',
			id: inputArgs.savedQueueId,
			title: inputArgs.title,
		})
		if (!savedQueue) {
			throw createSonosCallerError(
				'Sonos saved queue was not found.',
				'saved_queue_not_found',
			)
		}
		return savedQueue as SonosSavedQueue
	}

	async function enqueueLiveEntry(
		player: SonosPersistedPlayer,
		entry: SonosDidlEntry,
	) {
		try {
			return await enqueueSonosEntryIntoQueueLive({
				host: player.host,
				entry,
			})
		} catch (error) {
			if (!entry.id) throw error
			const childEntries = await browseAllSonosContent({
				host: player.host,
				objectId: entry.id,
			})
			let added = 0
			for (const childEntry of childEntries) {
				if (!childEntry.uri) continue
				const result = await addSonosUriToQueueLive({
					host: player.host,
					uri: childEntry.uri,
					metadata: childEntry.metadata,
				})
				added += result.numTracksAdded
			}
			return {
				firstTrackNumberEnqueued: 1,
				numTracksAdded: added,
				newQueueLength: added,
			}
		}
	}

	async function enqueueFavorite(inputArgs: {
		playerId?: string
		favoriteId?: string
		title?: string
	}) {
		const player = await resolvePlayer(inputArgs.playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			return enqueueMockSonosFavorite({
				playerId: player.playerId,
				favoriteId: inputArgs.favoriteId,
				title: inputArgs.title,
			})
		}
		const favorite = await resolveFavorite(inputArgs)
		const queuePlayer = await resolvePlaybackCoordinator(player)
		await enqueueLiveEntry(queuePlayer, favorite)
		return favorite
	}

	async function resolvePlaybackCoordinator(player: SonosPersistedPlayer) {
		const groups = await listGroups(player.playerId)
		const group = groups.find((entry) =>
			entry.members.some((member) => member.playerId === player.playerId),
		)
		if (
			!group?.coordinatorPlayerId ||
			group.coordinatorPlayerId === player.playerId
		) {
			return player
		}
		return await resolvePlayer(group.coordinatorPlayerId)
	}

	async function* listSpotifyPlayerMetadataEntries(
		player: SonosPersistedPlayer,
	): AsyncGenerator<SpotifyMetadataEntry> {
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			const status = getMockSonosPlayerStatus(player.playerId)
			yield { uri: status.trackUri, metadata: null }
			yield { uri: status.currentUri, metadata: null }
			for (const entry of listMockSonosQueue(player.playerId)) {
				yield { uri: entry.uri, metadata: entry.metadata }
			}
			return
		}
		const otherPlayers = player.householdId
			? (await getKnownPlayers()).filter(
					(entry) =>
						entry.playerId !== player.playerId &&
						entry.householdId === player.householdId &&
						!(input.config.mocksEnabled && isMockSonosHost(entry.host)),
				)
			: []
		const sources: Array<() => Promise<Array<SpotifyMetadataEntry>>> = [
			() => getSonosPlaybackMetadataLive(player.host),
			() => listSonosQueueLive({ host: player.host, player }),
			...otherPlayers.map(
				(entry) => () => getSonosPlaybackMetadataLive(entry.host),
			),
		]
		for (const loadEntries of sources) {
			let entries: Array<SpotifyMetadataEntry> = []
			try {
				entries = await loadEntries()
			} catch {
				continue
			}
			yield* entries
		}
	}

	async function listSpotifyMusicServiceAccounts(player: SonosPersistedPlayer) {
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) return []
		return await listSonosMusicServiceAccountsLive(player.host)
	}

	type PreparedQueueUri = { uri: string; metadata: string | null }

	/**
	 * Runs `attempt` with the Sonos URI for `inputArgs.uri`. Bare Spotify URIs
	 * are built from resolved service info; when Sonos rejects a candidate
	 * (UPnP fault, e.g. a stale or guessed account), the next one is tried. If
	 * every candidate is rejected, the first rejection is rethrown.
	 */
	async function withQueueUri<T>(
		inputArgs: {
			/** Player whose queue/now-playing/accounts hint the Spotify account. */
			player: SonosPersistedPlayer
			uri: string
			metadata?: string | null
			/** True when `attempt` proves Sonos accepted the URI. */
			verifiesPlayback: boolean
		},
		attempt: (prepared: PreparedQueueUri) => Promise<T>,
	): Promise<T> {
		if (!isSpotifyContentUri(inputArgs.uri)) {
			return await attempt({
				uri: inputArgs.uri,
				metadata: inputArgs.metadata ?? null,
			})
		}
		const spotify = parseSpotifyUri(inputArgs.uri)
		if (!spotify) {
			throw createSonosCallerError(
				`Unsupported Spotify URI "${inputArgs.uri}". Supported kinds: album, playlist, track, artist, show, episode.`,
				'unsupported_spotify_uri',
			)
		}
		assertPlayableSpotifyContent(spotify)
		const { player } = inputArgs
		const favorites = await listFavorites(player.playerId)
		const resolver = createSpotifyServiceCandidateResolver({
			favorites,
			listPlayerMetadataEntries: () => listSpotifyPlayerMetadataEntries(player),
			listMusicServiceAccounts: () => listSpotifyMusicServiceAccounts(player),
			readCachedServiceInfo: () =>
				getSonosSpotifyServiceCache(
					input.storage,
					input.config.homeConnectorId,
					player.householdId,
				),
		})
		let firstRejection: { error: unknown } | null = null
		for await (const candidate of resolver.candidates) {
			const built = buildSonosSpotifyUri({
				uri: inputArgs.uri,
				favorites,
				serviceInfo: candidate,
			})
			if (!built) break
			let result: T
			try {
				result = await attempt({
					uri: built.uri,
					metadata: inputArgs.metadata ?? built.metadata,
				})
			} catch (error) {
				if (!isSonosUriRejection(error)) throw error
				firstRejection ??= { error }
				resolver.tried.push(
					`${candidate.source} sid=${candidate.sid} sn=${candidate.sn} (rejected by Sonos)`,
				)
				continue
			}
			if (inputArgs.verifiesPlayback || candidate.source !== 'fallback') {
				await cacheSpotifyServiceInfo(player, candidate)
			}
			return result
		}
		if (firstRejection) throw firstRejection.error
		throw createSpotifyMetadataUnavailableError(resolver.tried)
	}

	/** Best effort: Sonos already accepted the URI, so never fail the command. */
	async function cacheSpotifyServiceInfo(
		player: SonosPersistedPlayer,
		candidate: SpotifyServiceCandidate,
	) {
		try {
			await saveSonosSpotifyServiceCache(
				input.storage,
				input.config.homeConnectorId,
				player.householdId,
				candidate,
			)
		} catch {
			console.warn(
				`Failed to cache Sonos Spotify service info (sid=${candidate.sid} sn=${candidate.sn}).`,
			)
		}
	}

	async function enqueueUri(inputArgs: {
		playerId?: string
		uri: string
		metadata?: string | null
		enqueueAsNext?: boolean
		clearQueue?: boolean
		playNow?: boolean
	}): Promise<SonosQueueEnqueueResult> {
		const player = await resolvePlayer(inputArgs.playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			return await withQueueUri(
				{
					player,
					uri: inputArgs.uri,
					metadata: inputArgs.metadata,
					verifiesPlayback: true,
				},
				async (prepared) =>
					enqueueMockSonosUri({
						playerId: player.playerId,
						uri: prepared.uri,
						metadata: prepared.metadata,
						enqueueAsNext: inputArgs.enqueueAsNext,
						clearQueue: inputArgs.clearQueue,
						playNow: inputArgs.playNow,
					}),
			)
		}
		const queuePlayer = await resolvePlaybackCoordinator(player)
		const result = await withQueueUri(
			{
				player: queuePlayer,
				uri: inputArgs.uri,
				metadata: inputArgs.metadata,
				verifiesPlayback: true,
			},
			(prepared) =>
				addSonosUriToQueueLive({
					host: queuePlayer.host,
					uri: prepared.uri,
					metadata: prepared.metadata,
					enqueueAsNext: inputArgs.enqueueAsNext,
				}),
		)
		let queueResult = result
		if (inputArgs.clearQueue) {
			if (result.numTracksAdded > 0) {
				const firstOldTrackAfterEnqueue =
					result.firstTrackNumberEnqueued + result.numTracksAdded
				await removeSonosQueueTrackRangeLive({
					host: queuePlayer.host,
					startingIndex: firstOldTrackAfterEnqueue,
					numberOfTracks: result.newQueueLength - firstOldTrackAfterEnqueue + 1,
				})
				await removeSonosQueueTrackRangeLive({
					host: queuePlayer.host,
					startingIndex: 1,
					numberOfTracks: result.firstTrackNumberEnqueued - 1,
				})
				queueResult = {
					firstTrackNumberEnqueued: 1,
					numTracksAdded: result.numTracksAdded,
					newQueueLength: result.numTracksAdded,
				}
			} else {
				await clearSonosQueueLive(queuePlayer.host)
				queueResult = {
					firstTrackNumberEnqueued: 0,
					numTracksAdded: 0,
					newQueueLength: 0,
				}
			}
		}
		if ((inputArgs.playNow ?? true) && queueResult.numTracksAdded > 0) {
			await setSonosTransportUriLive({
				host: queuePlayer.host,
				uri: `x-rincon-queue:${stripSonosUuidPrefix(queuePlayer.udn)}#0`,
			})
			if (queueResult.firstTrackNumberEnqueued > 0) {
				await seekSonosQueueTrackLive(
					queuePlayer.host,
					queueResult.firstTrackNumberEnqueued,
				)
			}
			await playSonosLive(queuePlayer.host)
		}
		return queueResult
	}

	async function createFavorite(inputArgs: {
		playerId?: string
		title: string
		uri: string
		metadata?: string | null
		description?: string | null
	}): Promise<SonosCreatedFavorite> {
		const householdPlayer = await resolveHouseholdPlayer(inputArgs.playerId)
		return await withQueueUri(
			{
				player: householdPlayer,
				uri: inputArgs.uri,
				metadata: inputArgs.metadata,
				verifiesPlayback: false,
			},
			async (prepared) => {
				if (
					input.config.mocksEnabled &&
					isMockSonosHost(householdPlayer.host)
				) {
					return createMockSonosFavorite({
						title: inputArgs.title,
						uri: prepared.uri,
						metadata: prepared.metadata,
						description: inputArgs.description,
					})
				}
				return await createSonosFavoriteLive({
					host: householdPlayer.host,
					title: inputArgs.title,
					uri: prepared.uri,
					metadata: prepared.metadata,
					description: inputArgs.description,
				})
			},
		)
	}

	async function deleteFavorite(inputArgs: {
		playerId?: string
		favoriteId: string
	}) {
		const householdPlayer = await resolveHouseholdPlayer(inputArgs.playerId)
		if (input.config.mocksEnabled && isMockSonosHost(householdPlayer.host)) {
			deleteMockSonosFavorite(inputArgs.favoriteId)
			return
		}
		await deleteSonosFavoriteLive({
			host: householdPlayer.host,
			favoriteId: inputArgs.favoriteId,
		})
	}

	async function playFavorite(inputArgs: {
		playerId?: string
		favoriteId?: string
		title?: string
	}) {
		const player = await resolvePlayer(inputArgs.playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			return playMockSonosFavorite({
				playerId: player.playerId,
				favoriteId: inputArgs.favoriteId,
				title: inputArgs.title,
			})
		}
		const favorite = await resolveFavorite(inputArgs)
		const queuePlayer = await resolvePlaybackCoordinator(player)
		await clearQueue(queuePlayer.playerId)
		await enqueueLiveEntry(queuePlayer, favorite)
		await setSonosTransportUriLive({
			host: queuePlayer.host,
			uri: `x-rincon-queue:${stripSonosUuidPrefix(queuePlayer.udn)}#0`,
		})
		await playSonosLive(queuePlayer.host)
		return favorite
	}

	async function enqueueSavedQueue(inputArgs: {
		playerId?: string
		savedQueueId?: string
		title?: string
	}) {
		const player = await resolvePlayer(inputArgs.playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			return enqueueMockSonosSavedQueue({
				playerId: player.playerId,
				savedQueueId: inputArgs.savedQueueId,
				title: inputArgs.title,
			})
		}
		const savedQueue = await resolveSavedQueue(inputArgs)
		const queuePlayer = await resolvePlaybackCoordinator(player)
		await enqueueLiveEntry(queuePlayer, savedQueue)
		return savedQueue
	}

	async function playSavedQueue(inputArgs: {
		playerId?: string
		savedQueueId?: string
		title?: string
	}) {
		const player = await resolvePlayer(inputArgs.playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			return playMockSonosSavedQueue({
				playerId: player.playerId,
				savedQueueId: inputArgs.savedQueueId,
				title: inputArgs.title,
			})
		}
		const savedQueue = await resolveSavedQueue(inputArgs)
		const queuePlayer = await resolvePlaybackCoordinator(player)
		await clearQueue(queuePlayer.playerId)
		await enqueueLiveEntry(queuePlayer, savedQueue)
		await setSonosTransportUriLive({
			host: queuePlayer.host,
			uri: `x-rincon-queue:${stripSonosUuidPrefix(queuePlayer.udn)}#0`,
		})
		await playSonosLive(queuePlayer.host)
		return savedQueue
	}

	async function play(playerId?: string) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			playMockSonos(player.playerId)
			return
		}
		await playSonosLive(player.host)
	}

	async function pause(playerId?: string) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			pauseMockSonos(player.playerId)
			return
		}
		await pauseSonosLive(player.host)
	}

	async function stop(playerId?: string) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			stopMockSonos(player.playerId)
			return
		}
		await stopSonosLive(player.host)
	}

	async function nextTrack(playerId?: string) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			nextMockSonosTrack(player.playerId)
			return
		}
		await nextSonosTrackLive(player.host)
	}

	async function previousTrack(playerId?: string) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			previousMockSonosTrack(player.playerId)
			return
		}
		await previousSonosTrackLive(player.host)
	}

	async function seek(playerId: string | undefined, position: string) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			seekMockSonosTrack(player.playerId, position)
			return
		}
		await seekSonosTrackLive(player.host, position)
	}

	async function setPlayMode(playerId: string | undefined, playMode: string) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			setMockSonosPlayMode(player.playerId, playMode)
			return
		}
		await setSonosPlayModeLive(player.host, playMode)
	}

	async function setVolume(playerId: string | undefined, volume: number) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			setMockSonosVolume(player.playerId, volume)
			return
		}
		await setSonosVolumeLive(player.host, volume)
	}

	async function adjustVolume(playerId: string | undefined, delta: number) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			adjustMockSonosVolume(player.playerId, delta)
			return
		}
		await setSonosRelativeVolumeLive(player.host, delta)
	}

	async function setMute(playerId: string | undefined, muted: boolean) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			setMockSonosMute(player.playerId, muted)
			return
		}
		await setSonosMuteLive(player.host, muted)
	}

	async function groupPlayers(inputArgs: {
		playerId: string
		coordinatorPlayerId: string
	}) {
		const player = await resolvePlayer(inputArgs.playerId)
		const coordinator = await resolvePlayer(inputArgs.coordinatorPlayerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			groupMockSonosPlayers({
				playerId: player.playerId,
				coordinatorPlayerId: coordinator.playerId,
			})
			return
		}
		await groupSonosPlayerLive({
			host: player.host,
			coordinatorUdn: coordinator.udn,
		})
	}

	async function ungroupPlayer(playerId: string) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			ungroupMockSonosPlayer(player.playerId)
			return
		}
		await ungroupSonosPlayerLive(player.host)
	}

	async function getAudioInput(playerId: string | undefined) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			return getMockSonosAudioInput(player.playerId)
		}
		return await getSonosAudioInputLive({
			host: player.host,
			player,
		})
	}

	async function selectAudioInput(playerId: string | undefined) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			selectMockSonosAudioInput(player.playerId)
			return
		}
		await selectSonosAudioInputLive({
			host: player.host,
			player,
		})
	}

	async function selectTvInput(playerId: string | undefined) {
		const player = await resolvePlayer(playerId)
		const uri = buildSonosTvInputUri(player.udn)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			selectMockSonosTvInput(player.playerId)
			return { playerId: player.playerId, uri }
		}
		await selectSonosTvInputLive({
			host: player.host,
			player,
		})
		return { playerId: player.playerId, uri }
	}

	async function setLineInLevel(
		playerId: string | undefined,
		leftLevel: number,
		rightLevel: number,
	) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			setMockSonosLineInLevel(player.playerId, leftLevel, rightLevel)
			return
		}
		await setSonosLineInLevelLive({
			host: player.host,
			leftLevel,
			rightLevel,
		})
	}

	async function startLineInToGroup(inputArgs: {
		sourcePlayerId: string
		coordinatorPlayerId: string
	}) {
		const sourcePlayer = await resolvePlayer(inputArgs.sourcePlayerId)
		const coordinator = await resolvePlayer(inputArgs.coordinatorPlayerId)
		if (input.config.mocksEnabled && isMockSonosHost(sourcePlayer.host)) {
			startMockSonosLineInToGroup({
				sourcePlayerId: sourcePlayer.playerId,
				coordinatorPlayerId: coordinator.playerId,
			})
			return
		}
		await startSonosLineInToGroupLive({
			host: sourcePlayer.host,
			coordinatorUdn: coordinator.udn,
		})
	}

	async function stopLineInToGroup(inputArgs: {
		sourcePlayerId: string
		coordinatorPlayerId: string
	}) {
		const sourcePlayer = await resolvePlayer(inputArgs.sourcePlayerId)
		const coordinator = await resolvePlayer(inputArgs.coordinatorPlayerId)
		if (input.config.mocksEnabled && isMockSonosHost(sourcePlayer.host)) {
			stopMockSonosLineInToGroup(sourcePlayer.playerId)
			return
		}
		await stopSonosLineInToGroupLive({
			host: sourcePlayer.host,
			coordinatorUdn: coordinator.udn,
		})
	}

	async function searchLocalLibrary(inputArgs: {
		query: string
		playerId?: string
		category?: SonosLibraryCategory
		limit?: number
	}) {
		const householdPlayer = await resolveHouseholdPlayer(inputArgs.playerId)
		if (input.config.mocksEnabled && isMockSonosHost(householdPlayer.host)) {
			return searchMockSonosLocalLibrary(inputArgs.query, inputArgs.category)
		}
		return await searchSonosLocalLibraryLive({
			host: householdPlayer.host,
			query: inputArgs.query,
			category: inputArgs.category,
			limit: inputArgs.limit,
		})
	}

	async function listLibraryEntries(inputArgs: {
		playerId?: string
		category: SonosLibraryCategory
		query?: string
		limit?: number
	}) {
		const householdPlayer = await resolveHouseholdPlayer(inputArgs.playerId)
		if (input.config.mocksEnabled && isMockSonosHost(householdPlayer.host)) {
			const entries = listMockSonosLibraryEntries(inputArgs.category)
			return inputArgs.query
				? entries.filter((entry) =>
						normalizeQuery(entry.title ?? '').includes(
							normalizeQuery(inputArgs.query ?? ''),
						),
					)
				: entries
		}
		return await listSonosLibraryEntriesLive({
			host: householdPlayer.host,
			category: inputArgs.category,
			query: inputArgs.query,
			limit: inputArgs.limit,
		})
	}

	async function playUri(inputArgs: {
		playerId?: string
		uri: string
		metadata?: string
		title?: string | null
		artist?: string | null
		album?: string | null
	}) {
		const player = await resolvePlayer(inputArgs.playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			playMockSonosUri({
				playerId: player.playerId,
				uri: inputArgs.uri,
				title: inputArgs.title,
				artist: inputArgs.artist,
				album: inputArgs.album,
			})
			return
		}
		await setSonosTransportUriLive({
			host: player.host,
			uri: inputArgs.uri,
			metadata: inputArgs.metadata,
		})
		await playSonosLive(player.host)
	}

	async function setBass(playerId: string | undefined, bass: number) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			setMockSonosBass(player.playerId, bass)
			return
		}
		await setSonosBassLive(player.host, bass)
	}

	async function setTreble(playerId: string | undefined, treble: number) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			setMockSonosTreble(player.playerId, treble)
			return
		}
		await setSonosTrebleLive(player.host, treble)
	}

	async function setLoudness(playerId: string | undefined, loudness: boolean) {
		const player = await resolvePlayer(playerId)
		if (input.config.mocksEnabled && isMockSonosHost(player.host)) {
			setMockSonosLoudness(player.playerId, loudness)
			return
		}
		await setSonosLoudnessLive(player.host, loudness)
	}

	return {
		announcements: createAnnouncements(input.config, input.storage),
		async scan() {
			const result = await scanSonosPlayers(input.state, input.config)
			return upsertDiscoveredSonosPlayers(
				input.storage,
				input.config.homeConnectorId,
				result.players,
			)
		},
		async clip(
			playerId: string,
			request: ClipRequest,
			expectedHost?: string,
		): Promise<ClipResult> {
			const player = (await getKnownPlayers()).find(
				(p) => p.playerId === playerId,
			)
			if (!player) return { state: 'unreachable' }
			if (input.config.mocksEnabled && isMockSonosHost(player.host))
				return {
					state: 'accepted',
					clipId: 'clipId' in request ? request.clipId : 'mock-clip',
				}
			let host = player.host
			if (expectedHost && expectedHost !== host) {
				const other = (await getAdoptedPlayers()).find(
					(p) =>
						p.playerId !== playerId && p.householdId === player.householdId,
				)
				const members = (await listGroups(other?.playerId ?? playerId))
					.flatMap((group) => group.members)
					.filter((m) => m.udn === player.udn && m.playerId === playerId)
				if (members.length !== 1 || members[0].clipHost !== expectedHost)
					return { state: 'unreachable' }
				host = expectedHost
			}
			return audioClip(host, player.udn, request)
		},
		async listPlayers() {
			return await listPlayersWithGroups()
		},
		async listGroups(playerId?: string) {
			try {
				return await listGroups(playerId)
			} catch (error) {
				// Only the read may use a second known household member after DHCP churn.
				if (playerId) throw error
				const [first, ...rest] = await getAdoptedPlayers()
				const backup = rest.find((p) => p.householdId === first?.householdId)
				if (!backup) throw error
				return await listGroups(backup.playerId)
			}
		},
		async adoptPlayer(playerId: string) {
			const player = await adoptSonosPlayer(
				input.storage,
				input.config.homeConnectorId,
				playerId,
			)
			if (!player) {
				throw createSonosCallerError(
					`Sonos player "${playerId}" was not found.`,
					'player_not_found',
				)
			}
			return player
		},
		async getStatus() {
			const players = await getKnownPlayers()
			return {
				adopted: players.filter((player) => player.adopted),
				discovered: players.filter((player) => !player.adopted),
				allPlayers: players,
				audioInputSupportedCount: players.filter(
					(player) => player.audioInputSupported,
				).length,
				diagnostics: input.state.sonosDiscoveryDiagnostics,
			}
		},
		async getPlayerStatus(playerId?: string) {
			return publicStatus(await getPlayerStatus(playerId))
		},
		async getGroupStatus(groupId: string, playerId?: string) {
			return publicStatus(await getGroupStatus(groupId, playerId))
		},
		async play(playerId?: string) {
			await play(playerId)
		},
		async pause(playerId?: string) {
			await pause(playerId)
		},
		async stop(playerId?: string) {
			await stop(playerId)
		},
		async nextTrack(playerId?: string) {
			await nextTrack(playerId)
		},
		async previousTrack(playerId?: string) {
			await previousTrack(playerId)
		},
		async seek(playerId: string | undefined, position: string) {
			await seek(playerId, position)
		},
		async setPlayMode(playerId: string | undefined, playMode: string) {
			await setPlayMode(playerId, playMode)
		},
		async setVolume(playerId: string | undefined, volume: number) {
			await setVolume(playerId, volume)
		},
		async adjustVolume(playerId: string | undefined, delta: number) {
			await adjustVolume(playerId, delta)
		},
		async setMute(playerId: string | undefined, muted: boolean) {
			await setMute(playerId, muted)
		},
		async listFavorites(playerId?: string) {
			return await listFavorites(playerId)
		},
		async searchFavorites(query: string, playerId?: string) {
			return await searchFavorites(query, playerId)
		},
		async playFavorite(inputArgs: {
			playerId?: string
			favoriteId?: string
			title?: string
		}) {
			return await playFavorite(inputArgs)
		},
		async enqueueFavorite(inputArgs: {
			playerId?: string
			favoriteId?: string
			title?: string
		}) {
			return await enqueueFavorite(inputArgs)
		},
		async enqueueUri(inputArgs: {
			playerId?: string
			uri: string
			metadata?: string | null
			enqueueAsNext?: boolean
			clearQueue?: boolean
			playNow?: boolean
		}) {
			return await enqueueUri(inputArgs)
		},
		async createFavorite(inputArgs: {
			playerId?: string
			title: string
			uri: string
			metadata?: string | null
			description?: string | null
		}) {
			return await createFavorite(inputArgs)
		},
		async deleteFavorite(inputArgs: { playerId?: string; favoriteId: string }) {
			await deleteFavorite(inputArgs)
		},
		async listSavedQueues(playerId?: string) {
			return await listSavedQueues(playerId)
		},
		async searchSavedQueues(query: string, playerId?: string) {
			return await searchSavedQueues(query, playerId)
		},
		async playSavedQueue(inputArgs: {
			playerId?: string
			savedQueueId?: string
			title?: string
		}) {
			return await playSavedQueue(inputArgs)
		},
		async enqueueSavedQueue(inputArgs: {
			playerId?: string
			savedQueueId?: string
			title?: string
		}) {
			return await enqueueSavedQueue(inputArgs)
		},
		async listQueue(playerId?: string) {
			return await listQueue(playerId)
		},
		async clearQueue(playerId?: string) {
			await clearQueue(playerId)
		},
		async removeQueueTrack(inputArgs: {
			playerId?: string
			queueItemId?: string
			position?: number
		}) {
			await removeQueueTrack(inputArgs)
		},
		async groupPlayers(inputArgs: {
			playerId: string
			coordinatorPlayerId: string
		}) {
			await groupPlayers(inputArgs)
		},
		async ungroupPlayer(playerId: string) {
			await ungroupPlayer(playerId)
		},
		async getAudioInput(playerId?: string) {
			return await getAudioInput(playerId)
		},
		async selectAudioInput(playerId?: string) {
			await selectAudioInput(playerId)
		},
		async selectTvInput(playerId?: string) {
			return await selectTvInput(playerId)
		},
		async setLineInLevel(
			playerId: string | undefined,
			leftLevel: number,
			rightLevel: number,
		) {
			await setLineInLevel(playerId, leftLevel, rightLevel)
		},
		async startLineInToGroup(inputArgs: {
			sourcePlayerId: string
			coordinatorPlayerId: string
		}) {
			await startLineInToGroup(inputArgs)
		},
		async stopLineInToGroup(inputArgs: {
			sourcePlayerId: string
			coordinatorPlayerId: string
		}) {
			await stopLineInToGroup(inputArgs)
		},
		async searchLocalLibrary(inputArgs: {
			query: string
			playerId?: string
			category?: SonosLibraryCategory
			limit?: number
		}) {
			return await searchLocalLibrary(inputArgs)
		},
		async listLibraryArtists(
			playerId?: string,
			query?: string,
			limit?: number,
		) {
			return await listLibraryEntries({
				playerId,
				category: 'artists',
				query,
				limit,
			})
		},
		async listLibraryAlbums(playerId?: string, query?: string, limit?: number) {
			return await listLibraryEntries({
				playerId,
				category: 'albums',
				query,
				limit,
			})
		},
		async listLibraryTracks(playerId?: string, query?: string, limit?: number) {
			return await listLibraryEntries({
				playerId,
				category: 'tracks',
				query,
				limit,
			})
		},
		async playUri(inputArgs: {
			playerId?: string
			uri: string
			metadata?: string
			title?: string | null
			artist?: string | null
			album?: string | null
		}) {
			await playUri(inputArgs)
		},
		async setBass(playerId: string | undefined, bass: number) {
			await setBass(playerId, bass)
		},
		async setTreble(playerId: string | undefined, treble: number) {
			await setTreble(playerId, treble)
		},
		async setLoudness(playerId: string | undefined, loudness: boolean) {
			await setLoudness(playerId, loudness)
		},
	}
}
