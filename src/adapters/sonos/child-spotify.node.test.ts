import { afterEach, expect, test, vi } from 'vitest'
import {
	bindPlayerSpotify,
	checkPlayerSpotify,
	playPlayerSpotify,
	type ChildSpotifyHost,
} from './child-spotify.ts'
import type { SonosPersistedPlayer } from './types.ts'

const track = 'a'.repeat(22)
const speaker = {
	host: 'fixture.invalid',
	udn: 'uuid:TEST',
	householdId: 'test',
} as SonosPersistedPlayer
const profile = {
	player: 'player',
	household: 'test',
	accountId: 'identity',
	userId: 'exact',
	serviceType: '3079',
	serial: '18',
}
const grant = {
	accountId: 'identity',
	userId: 'exact',
	approvedTrack: track,
	explicit: false,
	premium: true,
	explicitBlocked: true,
	privatePool: true,
	accountAvailable: true,
}
function row(serial: string, user: string, deleted = '0') {
	return `<Account Type="3079" SerialNum="${serial}" Deleted="${deleted}"><UN>${user}</UN><NN>exact</NN><Key>private</Key></Account>`
}
function fixture(
	xml = row('17', 'different') + row('18', 'exact'),
	fail = false,
	description = '<UDN>uuid:TEST</UDN><householdId>test</householdId>',
) {
	const writes: string[] = []
	vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
		expect(init.redirect).toBe('error')
		if (url.endsWith('/xml/device_description.xml'))
			return new Response(description.split('<householdId>')[0])
		if (url.endsWith('/DeviceProperties/Control')) {
			expect(String(init.body)).toContain('GetHouseholdID')
			const home = description.match(/<householdId>([^<]+)/)?.[1]
			return new Response(`<CurrentHouseholdID>${home}</CurrentHouseholdID>`)
		}
		if (url.endsWith('/status/accounts'))
			return new Response(
				'<ZPSupportInfo><Accounts Version="1">' +
					xml +
					'</Accounts></ZPSupportInfo>',
			)
		writes.push(String(init.body))
		if (fail) return new Response('private', { status: 503 })
		return new Response(
			'<FirstTrackNumberEnqueued>1</FirstTrackNumberEnqueued><NumTracksAdded>1</NumTracksAdded><NewQueueLength>1</NewQueueLength>',
		)
	})
	const host: ChildSpotifyHost = {
		binding: async () => profile,
		authorize: async () => grant,
		inspect: async () => ({
			solo: true,
			recordingClear: true,
			ownedOrIdle: true,
			withinCap: true,
			queue: writes.length ? 'owned-single' : 'empty',
		}),
	}
	return {
		host,
		writes,
		play: () => playPlayerSpotify(host, speaker, 'player', track, 65300),
	}
}
afterEach(() => vi.unstubAllGlobals())
test('counts only, selects the bound serial, one track in normal mode, seeks before play', async () => {
	const { play, writes } = fixture()
	expect(await checkPlayerSpotify(speaker, 'exact')).toEqual({
		linked: 2,
		matches: 1,
	})
	await play()
	expect(writes).toHaveLength(5)
	expect(writes[0]).toContain('sn=18')
	expect(writes[0]).not.toContain('sn=17')
	expect(writes[2]).toContain('NORMAL')
	expect(writes[3]).toContain('00:01:05')
	expect(writes[4]).toContain('<u:Play ')
})
test.each([
	row('18', 'exact') + row('19', 'exact').replace('</Account>', ''),
	row('18', 'different'),
	row('17', 'exact'),
	row('18', 'exact', '1'),
	row('18', ''),
	row('18', 'exact') + row('19', 'exact').replace(' Deleted="0"', ''),
	row('18', 'exact') + row('19', 'exact').replace('<UN>exact</UN>', '<UN/>'),
	row('18', 'exact') + row('19', 'exact'),
	row('18', 'exact') +
		row('18', 'exact') +
		row('19', 'exact').replace('</Account>', ''),
	row('18', 'different'),
])('refuses missing, stale, deleted or ambiguous identity', async (xml) => {
	const { play, writes } = fixture(xml)
	await expect(play()).rejects.toThrow('Link this player')
	expect(writes).toEqual([])
})
test.each([
	{ premium: false },
	{ explicitBlocked: false },
	{ privatePool: false },
	{ explicit: true },
	{ accountAvailable: false },
	{ accountId: 'other' },
	{ approvedTrack: 'b'.repeat(22) },
])('refuses insufficient authorization', async (change) => {
	const { play, host, writes } = fixture()
	host.authorize = async () => ({ ...grant, ...change })
	await expect(play()).rejects.toThrow()
	expect(writes).toEqual([])
})
test('does not retry a rejected write or use another account', async () => {
	const { play, writes } = fixture(undefined, true)
	await expect(play()).rejects.toThrow('Could not confirm')
	expect(writes).toHaveLength(1)
})
test('a revoked grant prevents the third write', async () => {
	const { host, play, writes } = fixture()
	host.authorize = async () => ({ ...grant, privatePool: writes.length < 2 })
	await expect(play()).rejects.toThrow()
	expect(writes).toHaveLength(2)
})
test('group, adult takeover or recording interrupts the sequence before play', async () => {
	for (const unsafe of [
		{ solo: false },
		{ ownedOrIdle: false },
		{ recordingClear: false },
		{ withinCap: false },
	]) {
		const { host, play, writes } = fixture()
		const inspect = host.inspect
		host.inspect = async (...args) => ({
			...(await inspect(...args)),
			...(writes.length === 2 ? unsafe : {}),
		})
		await expect(play()).rejects.toThrow()
		expect(writes).toHaveLength(2)
	}
})
test('enrollment saves only one exact household account match and cannot use a nickname', async () => {
	const save = vi.fn(async () => {})
	fixture()
	await bindPlayerSpotify(speaker, profile, save)
	expect(save).toHaveBeenCalledWith(profile)
	fixture(row('18', 'other'))
	await expect(bindPlayerSpotify(speaker, profile, save)).rejects.toThrow(
		'Link this player',
	)
	expect(save).toHaveBeenCalledTimes(1)
})

test('a reused address cannot bind or play on another speaker or household', async () => {
	for (const live of [
		'<UDN>uuid:TEST</UDN><householdId>other</householdId>',
		'<UDN>uuid:OTHER</UDN><householdId>test</householdId>',
		'',
	]) {
		const { play, writes } = fixture(undefined, false, live)
		const save = vi.fn(async () => {})
		await expect(bindPlayerSpotify(speaker, profile, save)).rejects.toThrow()
		await expect(play()).rejects.toThrow()
		expect(save).not.toHaveBeenCalled()
		expect(writes).toEqual([])
	}
})
