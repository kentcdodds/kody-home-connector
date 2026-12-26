import { type HomeConnectorErrorCaptureContext } from '../../sentry.ts'
import {
	type SonosAudioInputStatus,
	type SonosCreatedFavorite,
	type SonosDidlEntry,
	type SonosGroup,
	type SonosGroupMember,
	type SonosLibraryCategory,
	type SonosPersistedPlayer,
	type SonosQueueEnqueueResult,
	type SonosQueueTrack,
} from './types.ts'
import { buildSonosLineInUri, buildSonosTvInputUri } from './input-uris.ts'

const sonosSoapTimeoutMs = 10_000
const sonosSoapRetryDelayMs = 250
const sonosSoapDedupeWindowMs = 60 * 60 * 1000
const expectedSonosUpnpErrorCodes = new Set(['501', '714', '800'])

function buildSoapEnvelope(body: string) {
	return `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
	<s:Body>${body}</s:Body>
</s:Envelope>`
}

function isTimeoutError(error: unknown) {
	return (
		error instanceof Error &&
		(error.name === 'TimeoutError' || error.name === 'AbortError')
	)
}

function extractSonosUpnpErrorCode(text: string) {
	return text.match(/<errorCode>(\d+)<\/errorCode>/i)?.[1] ?? null
}

function getSonosSoapOutageWindow(timestampMs = Date.now()) {
	return new Date(
		Math.floor(timestampMs / sonosSoapDedupeWindowMs) * sonosSoapDedupeWindowMs,
	).toISOString()
}

async function wait(ms: number) {
	await new Promise((resolve) => setTimeout(resolve, ms))
}

function createSonosSoapError(input: {
	action: string
	host: string
	url: string
	message: string
	causeClass: 'timeout' | 'http_error' | 'network'
	status?: number
	responseBody?: string
}) {
	const upnpErrorCode = input.responseBody
		? extractSonosUpnpErrorCode(input.responseBody)
		: null
	const isExpectedDeviceFault =
		upnpErrorCode != null && expectedSonosUpnpErrorCodes.has(upnpErrorCode)
	const outageWindow = getSonosSoapOutageWindow()
	const fingerprint = [
		'home-connector',
		'sonos-soap',
		input.host,
		input.action,
		input.causeClass,
		upnpErrorCode ?? 'none',
		outageWindow,
	]
	const error = new Error(input.message) as Error & {
		homeConnectorCaptureContext: HomeConnectorErrorCaptureContext
	}
	error.name = 'SonosSoapError'
	error.homeConnectorCaptureContext = {
		tags: {
			connector_vendor: 'sonos',
			sonos_soap_action: input.action,
			sonos_host: input.host,
			sonos_failure_cause_class: input.causeClass,
			...(typeof input.status === 'number'
				? { sonos_http_status: String(input.status) }
				: {}),
			...(upnpErrorCode ? { sonos_upnp_error: upnpErrorCode } : {}),
			sonos_outage_window: outageWindow,
		},
		contexts: {
			sonos_soap: {
				action: input.action,
				host: input.host,
				url: input.url,
				causeClass: input.causeClass,
				status: input.status ?? null,
				upnpErrorCode,
				outageWindow,
			},
		},
		fingerprint,
		level: 'error',
		...(isExpectedDeviceFault
			? { shouldCapture: false }
			: {
					dedupe: {
						key: fingerprint.join(':'),
						ttlMs: sonosSoapDedupeWindowMs,
					},
				}),
	}
	return error
}

export function stripSonosUuidPrefix(udn: string) {
	return udn.replace(/^uuid:/i, '')
}

export function encodeXml(value: string) {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&apos;')
}

export function decodeXmlEntities(value: string) {
	return value
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.replaceAll('&quot;', '"')
		.replaceAll('&apos;', "'")
		.replaceAll('&amp;', '&')
}

function extractTag(xml: string, tagName: string) {
	const match = xml.match(
		new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, 'i'),
	)
	return match?.[1] ?? null
}

function extractTitleFromMetadata(metadata: string | null) {
	if (!metadata) return null
	return (
		decodeXmlEntities(metadata).match(
			/<dc:title>([\s\S]*?)<\/dc:title>/,
		)?.[1] ?? null
	)
}

function extractArtistFromMetadata(metadata: string | null) {
	if (!metadata) return null
	return (
		decodeXmlEntities(metadata).match(
			/<dc:creator>([\s\S]*?)<\/dc:creator>/,
		)?.[1] ?? null
	)
}

function extractAlbumFromMetadata(metadata: string | null) {
	if (!metadata) return null
	return (
		decodeXmlEntities(metadata).match(
			/<upnp:album>([\s\S]*?)<\/upnp:album>/,
		)?.[1] ?? null
	)
}

async function soapRequestOnce(input: {
	noRedirect?: boolean
	host: string
	path: string
	serviceType: string
	action: string
	body: string
	url: string
}) {
	let response: Response
	try {
		response = await fetch(input.url, {
			...(input.noRedirect && { redirect: 'error' as const }),
			method: 'POST',
			headers: {
				'Content-Type': 'text/xml; charset="utf-8"',
				SOAPAction: `${input.serviceType}#${input.action}`,
			},
			body: buildSoapEnvelope(input.body),
			signal: AbortSignal.timeout(sonosSoapTimeoutMs),
		})
	} catch (error) {
		if (isTimeoutError(error)) {
			throw createSonosSoapError({
				action: input.action,
				host: input.host,
				url: input.url,
				message: `Sonos ${input.action} timed out after ${sonosSoapTimeoutMs}ms for ${input.url}`,
				causeClass: 'timeout',
			})
		}
		const message =
			error instanceof Error
				? `Sonos ${input.action} network failure for ${input.url}: ${error.message}`
				: `Sonos ${input.action} network failure for ${input.url}: ${String(error)}`
		throw createSonosSoapError({
			action: input.action,
			host: input.host,
			url: input.url,
			message,
			causeClass: 'network',
		})
	}
	const text = await response.text()
	if (!response.ok) {
		throw createSonosSoapError({
			action: input.action,
			host: input.host,
			url: input.url,
			message: `Sonos ${input.action} failed (${response.status}) for ${input.url}: ${text}`,
			causeClass: 'http_error',
			status: response.status,
			responseBody: text,
		})
	}
	return text
}

function isRetriableSonosSoapError(error: unknown) {
	if (!(error instanceof Error)) return false
	const captureContext = (
		error as Error & {
			homeConnectorCaptureContext?: HomeConnectorErrorCaptureContext
		}
	).homeConnectorCaptureContext
	const causeClass = captureContext?.tags?.sonos_failure_cause_class
	if (causeClass === 'timeout' || causeClass === 'network') return true
	if (causeClass !== 'http_error') return false
	const status = Number(captureContext?.tags?.sonos_http_status ?? Number.NaN)
	const upnpError = captureContext?.tags?.sonos_upnp_error
	// Retry transient transport/server failures, not deterministic UPnP client faults.
	return (
		Number.isFinite(status) &&
		status >= 500 &&
		(!upnpError || !expectedSonosUpnpErrorCodes.has(upnpError))
	)
}

async function soapRequest(input: {
	host: string
	path: string
	serviceType: string
	action: string
	body: string
}) {
	const url = `http://${input.host}:1400${input.path}`
	try {
		return await soapRequestOnce({ ...input, url })
	} catch (error) {
		if (!isRetriableSonosSoapError(error)) {
			throw error
		}
		await wait(sonosSoapRetryDelayMs)
		return await soapRequestOnce({ ...input, url })
	}
}

function avTransport(host: string, action: string, body: string) {
	return soapRequest({
		host,
		path: '/MediaRenderer/AVTransport/Control',
		serviceType: 'urn:schemas-upnp-org:service:AVTransport:1',
		action,
		body,
	})
}

function renderingControl(host: string, action: string, body: string) {
	return soapRequest({
		host,
		path: '/MediaRenderer/RenderingControl/Control',
		serviceType: 'urn:schemas-upnp-org:service:RenderingControl:1',
		action,
		body,
	})
}

function contentDirectory(host: string, action: string, body: string) {
	return soapRequest({
		host,
		path: '/MediaServer/ContentDirectory/Control',
		serviceType: 'urn:schemas-upnp-org:service:ContentDirectory:1',
		action,
		body,
	})
}

function zoneGroupTopology(host: string, action: string, body: string) {
	return soapRequest({
		host,
		path: '/ZoneGroupTopology/Control',
		serviceType: 'urn:schemas-upnp-org:service:ZoneGroupTopology:1',
		action,
		body,
	})
}

function audioIn(host: string, action: string, body: string) {
	return soapRequest({
		host,
		path: '/AudioIn/Control',
		serviceType: 'urn:schemas-upnp-org:service:AudioIn:1',
		action,
		body,
	})
}

function parseDidlEntries(encodedResult: string): Array<SonosDidlEntry> {
	const xml = decodeXmlEntities(encodedResult)
	const entries: Array<SonosDidlEntry> = []
	const itemRegex = /<(item|container)\b([^>]*)>([\s\S]*?)<\/\1>/g
	for (const match of xml.matchAll(itemRegex)) {
		const [, kind, attrs, inner] = match
		const id = attrs.match(/\bid="([^"]*)"/)?.[1] ?? null
		const parentId = attrs.match(/\bparentID="([^"]*)"/)?.[1] ?? null
		const title = inner.match(/<dc:title>([\s\S]*?)<\/dc:title>/)?.[1] ?? null
		const className =
			inner.match(/<upnp:class>([\s\S]*?)<\/upnp:class>/)?.[1] ?? null
		const artist =
			inner.match(/<dc:creator>([\s\S]*?)<\/dc:creator>/)?.[1] ?? null
		const album =
			inner.match(/<upnp:album>([\s\S]*?)<\/upnp:album>/)?.[1] ?? null
		const uri =
			inner.match(/<res(?:\s[^>]*)?>([\s\S]*?)<\/res>/)?.[1]?.trim() ?? null
		const metadata =
			decodeXmlEntities(
				inner.match(/<r:resMD>([\s\S]*?)<\/r:resMD>/)?.[1] ?? '',
			) || null
		const provider =
			inner.match(/<r:description>([\s\S]*?)<\/r:description>/)?.[1] ?? null
		const playbackType =
			inner.match(/<r:type>([\s\S]*?)<\/r:type>/)?.[1] ?? null
		entries.push({
			kind: kind === 'container' ? 'container' : 'item',
			id,
			parentId,
			title,
			className,
			artist,
			album,
			uri,
			metadata,
			provider,
			playbackType,
			isPlayable: Boolean(uri),
		})
	}
	return entries
}

function buildLibraryObjectId(category: SonosLibraryCategory) {
	switch (category) {
		case 'artists':
			return 'A:ALBUMARTIST'
		case 'albums':
			return 'A:ALBUM'
		case 'tracks':
			return 'A:TRACKS'
	}
}

function buildSearchObjectId(objectId: string, query: string) {
	const encodedQuery = encodeURIComponent(query.trim()).replaceAll('%20', '+')
	return `${objectId}:search+${encodedQuery}`
}

export async function browseSonosContent(input: {
	host: string
	objectId: string
	requestedCount?: number
	startingIndex?: number
}) {
	const requestedCount = input.requestedCount ?? 100
	const startingIndex = input.startingIndex ?? 0
	const xml = await contentDirectory(
		input.host,
		'Browse',
		`<u:Browse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1"><ObjectID>${encodeXml(input.objectId)}</ObjectID><BrowseFlag>BrowseDirectChildren</BrowseFlag><Filter>*</Filter><StartingIndex>${startingIndex}</StartingIndex><RequestedCount>${requestedCount}</RequestedCount><SortCriteria></SortCriteria></u:Browse>`,
	)
	return {
		totalMatches: Number(extractTag(xml, 'TotalMatches') ?? '0'),
		numberReturned: Number(extractTag(xml, 'NumberReturned') ?? '0'),
		items: parseDidlEntries(extractTag(xml, 'Result') ?? ''),
	}
}

export async function browseAllSonosContent(input: {
	host: string
	objectId: string
	limit?: number
}) {
	const limit = input.limit ?? 1_000
	let startingIndex = 0
	let items: Array<SonosDidlEntry> = []
	while (items.length < limit) {
		const page = await browseSonosContent({
			host: input.host,
			objectId: input.objectId,
			requestedCount: Math.min(100, limit - items.length),
			startingIndex,
		})
		items = [...items, ...page.items]
		if (items.length >= page.totalMatches || page.numberReturned === 0) {
			break
		}
		startingIndex += page.numberReturned
	}
	return items
}

export async function listSonosFavoritesLive(host: string) {
	return (await browseAllSonosContent({ host, objectId: 'FV:2' })).map(
		(entry) => ({
			...entry,
			favoriteId: entry.id ?? '',
		}),
	)
}

export async function listSonosSavedQueuesLive(host: string) {
	return (await browseAllSonosContent({ host, objectId: 'SQ:' })).map(
		(entry) => ({
			...entry,
			savedQueueId: entry.id ?? '',
		}),
	)
}

export async function listSonosQueueLive(input: {
	host: string
	player: SonosPersistedPlayer
}) {
	const items = await browseAllSonosContent({
		host: input.host,
		objectId: 'Q:0',
	})
	return items.map((entry, index) => ({
		...entry,
		queueItemId: entry.id ?? `Q:0/${index + 1}`,
		position: index + 1,
	})) satisfies Array<SonosQueueTrack>
}

export async function listSonosLibraryEntriesLive(input: {
	host: string
	category: SonosLibraryCategory
	query?: string
	limit?: number
}) {
	const objectId = buildLibraryObjectId(input.category)
	return await browseAllSonosContent({
		host: input.host,
		objectId:
			input.query && input.query.trim()
				? buildSearchObjectId(objectId, input.query)
				: objectId,
		limit: input.limit,
	})
}

export async function searchSonosLocalLibraryLive(input: {
	host: string
	query: string
	category?: SonosLibraryCategory
	limit?: number
}) {
	const categories: Array<SonosLibraryCategory> = input.category
		? [input.category]
		: ['artists', 'albums', 'tracks']
	return await Promise.all(
		categories.map(async (category) => ({
			category,
			entries: await listSonosLibraryEntriesLive({
				host: input.host,
				category,
				query: input.query,
				limit: input.limit,
			}),
		})),
	)
}

export async function getSonosGroupsLive(input: {
	host: string
	players: Array<SonosPersistedPlayer>
}) {
	const xml = await zoneGroupTopology(
		input.host,
		'GetZoneGroupState',
		'<u:GetZoneGroupState xmlns:u="urn:schemas-upnp-org:service:ZoneGroupTopology:1"></u:GetZoneGroupState>',
	)
	const encodedState = extractTag(xml, 'ZoneGroupState') ?? ''
	const groupStateXml = decodeXmlEntities(encodedState)
	const groups: Array<SonosGroup> = []
	const groupRegex =
		/<ZoneGroup Coordinator="([^"]+)" ID="([^"]+)">([\s\S]*?)<\/ZoneGroup>/g
	const memberRegex =
		/<ZoneGroupMember[^>]*UUID="([^"]+)"[^>]*Location="([^"]+)"[^>]*ZoneName="([^"]+)"/g
	for (const match of groupStateXml.matchAll(groupRegex)) {
		const [, coordinatorId, groupId, membersXml] = match
		const members: Array<SonosGroupMember> = []
		for (const memberMatch of membersXml.matchAll(memberRegex)) {
			const [, memberUdn, location, roomName] = memberMatch
			const player =
				input.players.find(
					(entry) =>
						stripSonosUuidPrefix(entry.udn) === memberUdn ||
						entry.udn === memberUdn ||
						entry.descriptionUrl === location,
				) ?? null
			members.push({
				playerId:
					player?.playerId ??
					`sonos-${memberUdn.replaceAll(/[^a-zA-Z0-9]+/g, '-').toLowerCase()}`,
				udn: memberUdn.startsWith('uuid:') ? memberUdn : `uuid:${memberUdn}`,
				roomName,
				host: player?.host ?? new URL(location).hostname,
				...(player && new URL(location).hostname !== player.host
					? { clipHost: new URL(location).hostname }
					: {}),
				coordinator: memberUdn === coordinatorId,
				audioInputSupported: player?.audioInputSupported ?? false,
			})
		}
		groups.push({
			groupId,
			coordinatorId,
			coordinatorPlayerId:
				members.find((member) => member.coordinator)?.playerId ?? null,
			members,
		})
	}
	return groups
}

export async function getSonosTransportInfoLive(host: string) {
	const xml = await avTransport(
		host,
		'GetTransportInfo',
		'<u:GetTransportInfo xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID></u:GetTransportInfo>',
	)
	return {
		transportState: extractTag(xml, 'CurrentTransportState'),
		transportStatus: extractTag(xml, 'CurrentTransportStatus'),
	}
}

export async function getSonosMediaInfoLive(host: string) {
	const xml = await avTransport(
		host,
		'GetMediaInfo',
		'<u:GetMediaInfo xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID></u:GetMediaInfo>',
	)
	return {
		currentUri: extractTag(xml, 'CurrentURI'),
		queueLength: Number(extractTag(xml, 'NrTracks') ?? '0'),
	}
}

export async function getSonosPositionInfoLive(host: string) {
	const xml = await avTransport(
		host,
		'GetPositionInfo',
		'<u:GetPositionInfo xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID></u:GetPositionInfo>',
	)
	const metadata = extractTag(xml, 'TrackMetaData')
	return {
		track: Number(extractTag(xml, 'Track') ?? '0'),
		trackUri: extractTag(xml, 'TrackURI'),
		trackTitle: extractTitleFromMetadata(metadata),
		trackArtist: extractArtistFromMetadata(metadata),
		trackAlbum: extractAlbumFromMetadata(metadata),
		trackPosition: extractTag(xml, 'RelTime'),
	}
}

/**
 * Raw URI + DIDL for what a player is playing (track and transport source),
 * used to learn music-service sid/sn/desc tokens. Never logged.
 */
export async function getSonosPlaybackMetadataLive(host: string) {
	const [positionXml, mediaXml] = await Promise.all([
		avTransport(
			host,
			'GetPositionInfo',
			'<u:GetPositionInfo xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID></u:GetPositionInfo>',
		),
		avTransport(
			host,
			'GetMediaInfo',
			'<u:GetMediaInfo xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID></u:GetMediaInfo>',
		),
	])
	return [
		{
			uri: extractTag(positionXml, 'TrackURI'),
			metadata: extractTag(positionXml, 'TrackMetaData'),
		},
		{
			uri: extractTag(mediaXml, 'CurrentURI'),
			metadata: extractTag(mediaXml, 'CurrentURIMetaData'),
		},
	]
}

/**
 * Music-service accounts from the player's local `/status/accounts` page
 * (no credentials needed). Only account type and serial number are parsed;
 * the response body is never included in errors because it can hold keys.
 */
export async function listSonosMusicServiceAccountsLive(host: string) {
	const response = await fetch(`http://${host}:1400/status/accounts`, {
		signal: AbortSignal.timeout(sonosSoapTimeoutMs),
	})
	if (!response.ok) {
		throw new Error(
			`Sonos music-service account listing failed (${response.status}).`,
		)
	}
	const xml = await response.text()
	const accounts: Array<{ type: string; serialNum: string }> = []
	for (const match of xml.matchAll(/<Account\b([^>]*)>/g)) {
		const attrs = match[1] ?? ''
		const type = attrs.match(/\bType="(\d+)"/)?.[1]
		const serialNum = attrs.match(/\bSerialNum="(\d+)"/)?.[1]
		if (/\bDeleted="1"/.test(attrs)) continue
		if (type && serialNum) accounts.push({ type, serialNum })
	}
	return accounts
}

export async function getSonosVolumeLive(host: string) {
	const xml = await renderingControl(
		host,
		'GetVolume',
		'<u:GetVolume xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID><Channel>Master</Channel></u:GetVolume>',
	)
	return Number(extractTag(xml, 'CurrentVolume') ?? '0')
}

export async function setSonosVolumeLive(host: string, volume: number) {
	await renderingControl(
		host,
		'SetVolume',
		`<u:SetVolume xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>${volume}</DesiredVolume></u:SetVolume>`,
	)
}

export async function setSonosRelativeVolumeLive(
	host: string,
	adjustment: number,
) {
	await renderingControl(
		host,
		'SetRelativeVolume',
		`<u:SetRelativeVolume xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID><Channel>Master</Channel><Adjustment>${adjustment}</Adjustment></u:SetRelativeVolume>`,
	)
}

export async function getSonosMuteLive(host: string) {
	const xml = await renderingControl(
		host,
		'GetMute',
		'<u:GetMute xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID><Channel>Master</Channel></u:GetMute>',
	)
	return extractTag(xml, 'CurrentMute') === '1'
}

export async function setSonosMuteLive(host: string, muted: boolean) {
	await renderingControl(
		host,
		'SetMute',
		`<u:SetMute xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID><Channel>Master</Channel><DesiredMute>${muted ? 1 : 0}</DesiredMute></u:SetMute>`,
	)
}

export async function getSonosBassLive(host: string) {
	const xml = await renderingControl(
		host,
		'GetBass',
		'<u:GetBass xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID></u:GetBass>',
	)
	return Number(extractTag(xml, 'CurrentBass') ?? '0')
}

export async function setSonosBassLive(host: string, bass: number) {
	await renderingControl(
		host,
		'SetBass',
		`<u:SetBass xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID><DesiredBass>${bass}</DesiredBass></u:SetBass>`,
	)
}

export async function getSonosTrebleLive(host: string) {
	const xml = await renderingControl(
		host,
		'GetTreble',
		'<u:GetTreble xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID></u:GetTreble>',
	)
	return Number(extractTag(xml, 'CurrentTreble') ?? '0')
}

export async function setSonosTrebleLive(host: string, treble: number) {
	await renderingControl(
		host,
		'SetTreble',
		`<u:SetTreble xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID><DesiredTreble>${treble}</DesiredTreble></u:SetTreble>`,
	)
}

export async function getSonosLoudnessLive(host: string) {
	const xml = await renderingControl(
		host,
		'GetLoudness',
		'<u:GetLoudness xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID><Channel>Master</Channel></u:GetLoudness>',
	)
	return extractTag(xml, 'CurrentLoudness') === '1'
}

export async function setSonosLoudnessLive(host: string, loudness: boolean) {
	await renderingControl(
		host,
		'SetLoudness',
		`<u:SetLoudness xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1"><InstanceID>0</InstanceID><Channel>Master</Channel><DesiredLoudness>${loudness ? 1 : 0}</DesiredLoudness></u:SetLoudness>`,
	)
}

export async function clearSonosQueueLive(host: string) {
	await avTransport(
		host,
		'RemoveAllTracksFromQueue',
		'<u:RemoveAllTracksFromQueue xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID></u:RemoveAllTracksFromQueue>',
	)
}

export async function removeSonosQueueTrackLive(
	host: string,
	objectId: string,
) {
	await avTransport(
		host,
		'RemoveTrackFromQueue',
		`<u:RemoveTrackFromQueue xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID><ObjectID>${encodeXml(objectId)}</ObjectID><UpdateID>0</UpdateID></u:RemoveTrackFromQueue>`,
	)
}

export async function removeSonosQueueTrackRangeLive(input: {
	host: string
	startingIndex: number
	numberOfTracks: number
}) {
	if (input.numberOfTracks <= 0) return
	await avTransport(
		input.host,
		'RemoveTrackRangeFromQueue',
		`<u:RemoveTrackRangeFromQueue xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID><UpdateID>0</UpdateID><StartingIndex>${input.startingIndex}</StartingIndex><NumberOfTracks>${input.numberOfTracks}</NumberOfTracks></u:RemoveTrackRangeFromQueue>`,
	)
}

export async function addSonosUriToQueueLive(input: {
	host: string
	uri: string
	metadata?: string | null
	enqueueAsNext?: boolean
}): Promise<SonosQueueEnqueueResult> {
	const xml = await avTransport(
		input.host,
		'AddURIToQueue',
		`<u:AddURIToQueue xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID><EnqueuedURI>${encodeXml(input.uri)}</EnqueuedURI><EnqueuedURIMetaData>${encodeXml(input.metadata ?? '')}</EnqueuedURIMetaData><DesiredFirstTrackNumberEnqueued>0</DesiredFirstTrackNumberEnqueued><EnqueueAsNext>${input.enqueueAsNext ? 1 : 0}</EnqueueAsNext></u:AddURIToQueue>`,
	)
	return {
		firstTrackNumberEnqueued: Number(
			extractTag(xml, 'FirstTrackNumberEnqueued') ?? '0',
		),
		numTracksAdded: Number(extractTag(xml, 'NumTracksAdded') ?? '0'),
		newQueueLength: Number(extractTag(xml, 'NewQueueLength') ?? '0'),
	}
}

function buildSonosFavoriteElements(input: {
	title: string
	uri: string
	metadata?: string | null
	description?: string | null
}) {
	const description = input.description?.trim()
	return `<DIDL-Lite xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:r="urn:schemas-rinconnetworks-com:metadata-1-0/" xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"><item id="" parentID="FV:2" restricted="true"><dc:title>${encodeXml(input.title)}</dc:title><upnp:class>object.itemobject.item.sonos-favorite</upnp:class><res>${encodeXml(input.uri)}</res><r:ordinal>0</r:ordinal><r:resMD>${encodeXml(input.metadata ?? '')}</r:resMD><r:type>instantPlay</r:type>${description ? `<r:description>${encodeXml(description)}</r:description>` : ''}</item></DIDL-Lite>`
}

export async function createSonosFavoriteLive(input: {
	host: string
	title: string
	uri: string
	metadata?: string | null
	description?: string | null
}): Promise<SonosCreatedFavorite> {
	const elements = buildSonosFavoriteElements(input)
	const xml = await contentDirectory(
		input.host,
		'CreateObject',
		`<u:CreateObject xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1"><ContainerID>FV:2</ContainerID><Elements>${encodeXml(elements)}</Elements></u:CreateObject>`,
	)
	return {
		favoriteId: decodeXmlEntities(extractTag(xml, 'ObjectID') ?? ''),
		title: input.title,
		uri: input.uri,
	}
}

export async function deleteSonosFavoriteLive(input: {
	host: string
	favoriteId: string
}) {
	await contentDirectory(
		input.host,
		'DestroyObject',
		`<u:DestroyObject xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1"><ObjectID>${encodeXml(input.favoriteId)}</ObjectID></u:DestroyObject>`,
	)
}

export async function setSonosTransportUriLive(input: {
	host: string
	uri: string
	metadata?: string | null
}) {
	await avTransport(
		input.host,
		'SetAVTransportURI',
		`<u:SetAVTransportURI xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID><CurrentURI>${encodeXml(input.uri)}</CurrentURI><CurrentURIMetaData>${encodeXml(input.metadata ?? '')}</CurrentURIMetaData></u:SetAVTransportURI>`,
	)
}

export async function playSonosLive(host: string) {
	await avTransport(
		host,
		'Play',
		'<u:Play xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID><Speed>1</Speed></u:Play>',
	)
}

export async function pauseSonosLive(host: string) {
	await avTransport(
		host,
		'Pause',
		'<u:Pause xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID></u:Pause>',
	)
}

export async function stopSonosLive(host: string) {
	await avTransport(
		host,
		'Stop',
		'<u:Stop xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID></u:Stop>',
	)
}

export async function nextSonosTrackLive(host: string) {
	await avTransport(
		host,
		'Next',
		'<u:Next xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID></u:Next>',
	)
}

export async function previousSonosTrackLive(host: string) {
	await avTransport(
		host,
		'Previous',
		'<u:Previous xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID></u:Previous>',
	)
}

export async function seekSonosTrackLive(host: string, position: string) {
	await avTransport(
		host,
		'Seek',
		`<u:Seek xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>${encodeXml(position)}</Target></u:Seek>`,
	)
}

export async function seekSonosQueueTrackLive(
	host: string,
	trackNumber: number,
) {
	await avTransport(
		host,
		'Seek',
		`<u:Seek xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID><Unit>TRACK_NR</Unit><Target>${trackNumber}</Target></u:Seek>`,
	)
}

export async function setSonosPlayModeLive(host: string, playMode: string) {
	await avTransport(
		host,
		'SetPlayMode',
		`<u:SetPlayMode xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID><NewPlayMode>${encodeXml(playMode)}</NewPlayMode></u:SetPlayMode>`,
	)
}

export async function groupSonosPlayerLive(input: {
	host: string
	coordinatorUdn: string
}) {
	await setSonosTransportUriLive({
		host: input.host,
		uri: `x-rincon:${stripSonosUuidPrefix(input.coordinatorUdn)}`,
	})
}

export async function ungroupSonosPlayerLive(host: string) {
	await avTransport(
		host,
		'BecomeCoordinatorOfStandaloneGroup',
		'<u:BecomeCoordinatorOfStandaloneGroup xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0</InstanceID></u:BecomeCoordinatorOfStandaloneGroup>',
	)
}

export async function getSonosAudioInputLive(input: {
	host: string
	player: SonosPersistedPlayer
}) {
	if (!input.player.audioInputSupported) {
		return {
			supported: false,
			name: null,
			icon: null,
			leftLevel: null,
			rightLevel: null,
			lineInUri: null,
			tvInputUri: buildSonosTvInputUri(input.player.udn),
		} satisfies SonosAudioInputStatus
	}
	const attributesXml = await audioIn(
		input.host,
		'GetAudioInputAttributes',
		'<u:GetAudioInputAttributes xmlns:u="urn:schemas-upnp-org:service:AudioIn:1"></u:GetAudioInputAttributes>',
	)
	const lineLevelXml = await audioIn(
		input.host,
		'GetLineInLevel',
		'<u:GetLineInLevel xmlns:u="urn:schemas-upnp-org:service:AudioIn:1"></u:GetLineInLevel>',
	)
	return {
		supported: true,
		name: extractTag(attributesXml, 'CurrentName'),
		icon: extractTag(attributesXml, 'CurrentIcon'),
		leftLevel: Number(
			extractTag(lineLevelXml, 'CurrentLeftLineInLevel') ?? '0',
		),
		rightLevel: Number(
			extractTag(lineLevelXml, 'CurrentRightLineInLevel') ?? '0',
		),
		lineInUri: buildSonosLineInUri(input.player.udn),
		tvInputUri: buildSonosTvInputUri(input.player.udn),
	} satisfies SonosAudioInputStatus
}

export async function selectSonosAudioInputLive(input: {
	host: string
	player: SonosPersistedPlayer
}) {
	await setSonosTransportUriLive({
		host: input.host,
		uri: buildSonosLineInUri(input.player.udn),
	})
	await playSonosLive(input.host)
}

function getSonosSoapUpnpErrorCode(error: unknown) {
	if (!(error instanceof Error) || error.name !== 'SonosSoapError') {
		return null
	}
	const tags = (
		error as Error & {
			homeConnectorCaptureContext?: HomeConnectorErrorCaptureContext
		}
	).homeConnectorCaptureContext?.tags
	return tags?.sonos_upnp_error ?? null
}

export function createSonosTvInputUnavailableError(input: {
	roomName: string
	uri: string
}) {
	const error = new Error(
		`Sonos "${input.roomName}" rejected TV/HDMI input (${input.uri}). UPnP 714 means this Amp is not in Home Theater / TV Speakers mode or HDMI ARC is unavailable. Analog line-in was not selected. In the Sonos app, set the room up for TV (HDMI ARC), then retry sonos_select_tv_input. Do not use sonos_select_audio_input for court TV.`,
	) as Error & {
		homeConnectorCaptureContext: HomeConnectorErrorCaptureContext
	}
	error.name = 'SonosTvInputUnavailableError'
	error.homeConnectorCaptureContext = {
		shouldCapture: false,
		tags: {
			connector_vendor: 'sonos',
			sonos_caller_error: 'tv_input_unavailable',
		},
	}
	return error
}

export async function selectSonosTvInputLive(input: {
	host: string
	player: SonosPersistedPlayer
}) {
	const uri = buildSonosTvInputUri(input.player.udn)
	try {
		await setSonosTransportUriLive({
			host: input.host,
			uri,
		})
		await playSonosLive(input.host)
	} catch (error) {
		if (getSonosSoapUpnpErrorCode(error) === '714') {
			throw createSonosTvInputUnavailableError({
				roomName: input.player.roomName,
				uri,
			})
		}
		throw error
	}
}

export async function setSonosLineInLevelLive(input: {
	host: string
	leftLevel: number
	rightLevel: number
}) {
	await audioIn(
		input.host,
		'SetLineInLevel',
		`<u:SetLineInLevel xmlns:u="urn:schemas-upnp-org:service:AudioIn:1"><DesiredLeftLineInLevel>${input.leftLevel}</DesiredLeftLineInLevel><DesiredRightLineInLevel>${input.rightLevel}</DesiredRightLineInLevel></u:SetLineInLevel>`,
	)
}

export async function startSonosLineInToGroupLive(input: {
	host: string
	coordinatorUdn: string
}) {
	await audioIn(
		input.host,
		'StartTransmissionToGroup',
		`<u:StartTransmissionToGroup xmlns:u="urn:schemas-upnp-org:service:AudioIn:1"><CoordinatorID>${encodeXml(stripSonosUuidPrefix(input.coordinatorUdn))}</CoordinatorID></u:StartTransmissionToGroup>`,
	)
}

export async function stopSonosLineInToGroupLive(input: {
	host: string
	coordinatorUdn: string
}) {
	await audioIn(
		input.host,
		'StopTransmissionToGroup',
		`<u:StopTransmissionToGroup xmlns:u="urn:schemas-upnp-org:service:AudioIn:1"><CoordinatorID>${encodeXml(stripSonosUuidPrefix(input.coordinatorUdn))}</CoordinatorID></u:StopTransmissionToGroup>`,
	)
}

export async function enqueueSonosEntryIntoQueueLive(input: {
	host: string
	entry: SonosDidlEntry
}) {
	if (input.entry.uri) {
		return await addSonosUriToQueueLive({
			host: input.host,
			uri: input.entry.uri,
			metadata: input.entry.metadata,
		})
	}
	if (!input.entry.id) {
		throw new Error('Sonos entry does not contain a playable URI or object id.')
	}
	const childEntries = await browseAllSonosContent({
		host: input.host,
		objectId: input.entry.id,
	})
	let added = 0
	for (const childEntry of childEntries) {
		if (!childEntry.uri) continue
		const result = await addSonosUriToQueueLive({
			host: input.host,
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

// Private playback path. A failed write has an unknown outcome. The parent
// queue helpers retain their existing behavior.
export async function childTransportOnce(
	host: string,
	action:
		| 'AddURIToQueue'
		| 'SetAVTransportURI'
		| 'SetPlayMode'
		| 'Seek'
		| 'Play',
	item: { uri: string; metadata: string },
	udn: string,
	ms: number,
) {
	const serviceType = 'urn:schemas-upnp-org:service:AVTransport:1'
	const path = '/MediaRenderer/AVTransport/Control'
	const clock = [
		Math.floor(ms / 3600000),
		Math.floor(ms / 60000) % 60,
		Math.floor(ms / 1000) % 60,
	]
		.map((v) => String(v).padStart(2, '0'))
		.join(':')
	const fields = {
		AddURIToQueue: `<EnqueuedURI>${encodeXml(item.uri)}</EnqueuedURI><EnqueuedURIMetaData>${encodeXml(item.metadata)}</EnqueuedURIMetaData><DesiredFirstTrackNumberEnqueued>0</DesiredFirstTrackNumberEnqueued><EnqueueAsNext>0</EnqueueAsNext>`,
		SetAVTransportURI: `<CurrentURI>x-rincon-queue:${encodeXml(udn)}#0</CurrentURI><CurrentURIMetaData></CurrentURIMetaData>`,
		SetPlayMode: '<NewPlayMode>NORMAL</NewPlayMode>',
		Seek: `<Unit>REL_TIME</Unit><Target>${clock}</Target>`,
		Play: '<Speed>1</Speed>',
	}
	const xml = await soapRequestOnce({
		host,
		path,
		serviceType,
		action,
		url: `http://${host}:1400${path}`,
		body: `<u:${action} xmlns:u="${serviceType}"><InstanceID>0</InstanceID>${fields[action]}</u:${action}>`,
		noRedirect: true,
	})
	if (
		action === 'AddURIToQueue' &&
		['FirstTrackNumberEnqueued', 'NumTracksAdded', 'NewQueueLength'].some(
			(tag) => extractTag(xml, tag) !== '1',
		)
	)
		throw Error('Unexpected queue state.')
}

export async function readSpeakerHousehold(host: string) {
	const serviceType = 'urn:schemas-upnp-org:service:DeviceProperties:1'
	const path = '/DeviceProperties/Control'
	const xml = await soapRequestOnce({
		host,
		path,
		serviceType,
		action: 'GetHouseholdID',
		url: `http://${host}:1400${path}`,
		body: `<u:GetHouseholdID xmlns:u="${serviceType}"></u:GetHouseholdID>`,
		noRedirect: true,
	})
	return extractTag(xml, 'CurrentHouseholdID')
}
