// Run with the shared permissions module after merging the permissions lane.
import { housePermit } from './permissions.mjs'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const { evaluateHouse } = await import(
	pathToFileURL(resolve(process.argv[2] ?? 'playback/house-policy.ts'))
)
const rule = {
	id: 'regular',
	effect: 'allow',
	who: { group: 'kids' },
	actions: ['play', 'volume'],
	hours: { days: [1, 2, 3, 4, 5, 6, 7], start: 420, end: 1230 },
	maxVolume: 18,
}
const policy = {
	revision: 1,
	rules: [rule],
	groups: {},
	targets: [{ type: 'speaker', id: 'den', room: 'den' }],
}
let office
const permit = housePermit(evaluateHouse, () => ({
	policy,
	office,
	who: { device: 'tablet' },
}))
for (const instant of [
	'2026-03-09T02:30:00Z',
	'2026-11-02T03:30:00Z',
	'2026-12-26T03:30:00Z',
]) {
	const until = Date.parse(instant)
	const ask = (now, action = 'play', volume) =>
		permit({
			now,
			room: 'den',
			kind: 'speaker',
			action,
			volume,
			player: 'tablet',
		})
	assert.deepEqual(ask(until - 1000), { allowed: true, until, cap: 18 })
	assert.equal(ask(until).allowed, false)
	assert.equal(ask(until - 1000, 'volume', 19).allowed, false)
	assert.equal(ask(until - 1000, 'pause').allowed, false)
	policy.rules.push({
		...rule,
		id: 'late',
		hours: undefined,
		expiresAt: until + 30000,
	})
	assert.equal(ask(until).until, until + 30000)
	policy.rules.pop()
	for (const room of ['office', 'master-bedroom']) {
		policy.targets[0].room = room
		assert.equal(ask(until - 1000).allowed, false)
		policy.rules.push({ ...rule, id: 'named', room })
		if (room === 'office') {
			assert.equal(ask(until - 1000).allowed, false)
			office = { subscribed: true, recording: false, until }
		}
		assert.equal(ask(until - 1000).allowed, true)
		policy.rules.pop()
		office = undefined
	}
	policy.targets[0].room = 'den'
}
