import {
	buildSonosSpotifyUri,
	getSpotifyServiceInfoFromAccounts,
} from './spotify.ts'
import {
	decodeXmlEntities,
	stripSonosUuidPrefix,
	childTransportOnce,
} from './soap-client.ts'
import type { SonosPersistedPlayer } from './types.ts'

// All of these values come from the trusted enrollment and private catalog.
// Never accept an account, serial, playlist, URI or approval from a tablet.
export type PlayerSpotifyBinding = {
	player: string
	household: string
	accountId: string
	userId: string
	serviceType: string
	serial: string
}
export type PlayerSpotifyAuthorization = {
	accountId: string
	userId: string
	premium: boolean
	explicitBlocked: boolean
	privatePool: boolean
	approvedTrack: string
	explicit: boolean
	accountAvailable: boolean
}
const unavailable =
	'Link this player’s own Spotify account in Sonos and verify it again.'
const denied = 'This track or player is not approved for Spotify playback.'
const refused =
	'Could not confirm the speaker. Check the room before trying again.'

// Never return raw XML, user IDs, nicknames, keys or tokens. Opaque or
// absent UN values are not evidence of identity. Do not use NN as a login.
function entries(xml: string, userId: string) {
	const accounts = []
	for (const match of xml.matchAll(
		/<Account\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Account>)/g,
	)) {
		const attrs = match[1] ?? ''
		const type = attrs.match(/\sType="(\d+)"/)?.[1]
		const serialNum = attrs.match(/\sSerialNum="(\d+)"/)?.[1]
		if (!type) throw Error(unavailable)
		if (!getSpotifyServiceInfoFromAccounts([{ type, serialNum: '1' }])) continue
		if (/\sDeleted="1"/.test(attrs)) continue
		if (!serialNum || !/\sDeleted="0"/.test(attrs)) throw Error(unavailable)
		const names = [...(match[2] ?? '').matchAll(/<UN>([^<]*)<\/UN>/g)]
		if (
			names.length !== 1 ||
			!names[0][1] ||
			(match[2]?.match(/<UN\b/g) ?? []).length !== 1
		)
			throw Error(unavailable)
		accounts.push({
			type,
			serialNum,
			matched:
				!!userId &&
				names.length === 1 &&
				decodeXmlEntities(names[0][1]) === userId,
		})
	}
	return accounts
}
async function inventory(speaker: SonosPersistedPlayer, userId: string) {
	const { host, udn, householdId } = speaker
	if (!host || !udn || !householdId) throw Error(unavailable)
	let xml: string
	try {
		const device = await fetch(
			`http://${host}:1400/xml/device_description.xml`,
			{
				redirect: 'error',
				signal: AbortSignal.timeout(4000),
			},
		)
		if (!device.ok) throw Error()
		const description = await device.text()
		const live = description.match(/<UDN>([^<]+)<\/UDN>/)?.[1]
		const household =
			device.headers.get('x-rincon-household') ??
			description.match(/<(householdId|HouseholdControlID)>([^<]+)<\/\1>/)?.[2]
		if (live !== udn || household !== householdId) throw Error()
		const res = await fetch(`http://${host}:1400/status/accounts`, {
			redirect: 'error',
			signal: AbortSignal.timeout(4000),
		})
		if (!res.ok) throw Error()
		xml = await res.text()
		if (!xml.includes('</Accounts>')) throw Error()
	} catch {
		throw new Error('Cannot verify Sonos accounts right now.')
	}
	return entries(xml, userId)
}

// For a read-only operator check. A match does not authorize playback.
export async function checkPlayerSpotify(
	speaker: SonosPersistedPlayer,
	verifiedUserId: string,
) {
	const rows = await inventory(speaker, verifiedUserId)
	return { linked: rows.length, matches: rows.filter((r) => r.matched).length }
}

// Called by a trusted, parent-approved enrollment flow after OAuth /me.
// The private binding is passed directly to storage, never to an MCP reply.
export async function bindPlayerSpotify(
	speaker: SonosPersistedPlayer,
	identity: Pick<PlayerSpotifyBinding, 'player' | 'accountId' | 'userId'>,
	save: (binding: PlayerSpotifyBinding) => Promise<void>,
) {
	const { player, accountId, userId } = identity
	const household = speaker.householdId
	if (!household || !player || !accountId || !userId) throw Error(unavailable)
	const rows = await inventory(speaker, userId)
	const found = rows.filter((r) => r.matched)
	if (found.length !== 1) throw Error(unavailable)
	const { type: serviceType, serialNum: serial } = found[0]
	if (
		rows.filter((r) => r.type === serviceType && r.serialNum === serial)
			.length !== 1
	)
		throw Error(unavailable)
	await save({ player, accountId, userId, household, serviceType, serial })
}

type Observation = {
	solo: boolean
	recordingClear: boolean
	ownedOrIdle: boolean
	withinCap: boolean
	// The guard checks fresh queue identity at every step. An empty queue
	// may be claimed only while idle. A nonempty queue must be this session's.
	queue: 'empty' | 'owned-single' | 'other'
}
export type ChildSpotifyHost = {
	binding: (player: string) => Promise<PlayerSpotifyBinding | null>
	authorize: (
		player: string,
		track: string,
	) => Promise<PlayerSpotifyAuthorization | null>
	inspect: (
		speaker: SonosPersistedPlayer,
		expectedUri: string,
	) => Promise<Observation>
}

// Internal adapter, deliberately separate from the adult resolver. The host
// serializes the target and account and pauses the originating stream first.
export async function playPlayerSpotify(
	host: ChildSpotifyHost,
	speaker: SonosPersistedPlayer,
	player: string,
	track: string,
	positionMs: number,
) {
	if (
		!/^[a-zA-Z0-9]{22}$/.test(track) ||
		!Number.isSafeInteger(positionMs) ||
		positionMs < 0 ||
		positionMs >= 86400000
	)
		throw Error(denied)
	const bound = await host.binding(player)
	if (
		!bound ||
		!player ||
		bound.player !== player ||
		!bound.household ||
		bound.household !== speaker.householdId ||
		!bound.userId ||
		!bound.accountId
	)
		throw Error(unavailable)
	const original = { ...bound }
	async function prepare() {
		const current = await host.binding(player)
		const auth = await host.authorize(player, track)
		if (
			!current ||
			current.player !== player ||
			current.accountId !== original.accountId ||
			current.userId !== original.userId ||
			current.household !== original.household ||
			current.serviceType !== original.serviceType ||
			current.serial !== original.serial
		)
			throw Error(unavailable)
		if (
			!auth ||
			auth.accountId !== current.accountId ||
			auth.userId !== current.userId ||
			auth.approvedTrack !== track ||
			auth.privatePool !== true ||
			auth.premium !== true ||
			auth.explicit !== false ||
			auth.explicitBlocked !== true
		)
			throw Error(denied)
		if (auth.accountAvailable !== true)
			throw Error('This Spotify account is playing somewhere else.')
		const rows = await inventory(speaker, current.userId)
		const matches = rows.filter((r) => r.matched)
		const exact = matches[0]
		if (
			matches.length !== 1 ||
			exact.type !== current.serviceType ||
			exact.serialNum !== current.serial ||
			rows.filter(
				(r) => r.type === exact.type && r.serialNum === exact.serialNum,
			).length !== 1
		)
			throw Error(unavailable)
		const serviceInfo = getSpotifyServiceInfoFromAccounts([exact])
		if (!serviceInfo) throw Error(unavailable)
		const item = buildSonosSpotifyUri({
			uri: 'spotify:track:' + track,
			favorites: [],
			serviceInfo,
		})
		if (!item) throw Error(denied)
		return item
	}
	const step = async (
		queue: Observation['queue'],
		action: Parameters<typeof childTransportOnce>[1],
	) => {
		const item = await prepare()
		const state = await host.inspect(speaker, item.uri)
		if (
			state.queue !== queue ||
			state.ownedOrIdle !== true ||
			state.solo !== true ||
			state.recordingClear !== true ||
			state.withinCap !== true
		)
			throw Error(refused)
		try {
			return await childTransportOnce(
				speaker.host,
				action,
				item,
				stripSonosUuidPrefix(speaker.udn),
				positionMs,
			)
		} catch {
			throw Error(refused)
		}
	}
	// Never clear somebody else's queue, follow a coordinator, expand a playlist,
	// try another service, or advance autonomously. Normal mode disables repeat.
	await step('empty', 'AddURIToQueue')
	await step('owned-single', 'SetAVTransportURI')
	await step('owned-single', 'SetPlayMode')
	if (positionMs >= 1000) await step('owned-single', 'Seek')
	await step('owned-single', 'Play')
}
