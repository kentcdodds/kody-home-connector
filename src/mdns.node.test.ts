import { EventEmitter } from 'node:events'
import { test, expect, vi } from 'vitest'
import { discoverMdnsServices } from './mdns.ts'

const { factory } = vi.hoisted(() => ({ factory: vi.fn() }))
vi.mock('multicast-dns', () => ({ default: factory }))

test('multiple Google TVs in one response share the PTR owner but keep distinct instances', async () => {
	const events = new EventEmitter()
	const query = vi.fn()
	factory.mockReturnValue(Object.assign(events, { query, destroy: vi.fn() }))
	const result = discoverMdnsServices({
		serviceType: '_androidtvremote2._tcp',
		timeoutMs: 10,
	})
	const domain = '_androidtvremote2._tcp.local'
	expect(query).toHaveBeenCalledWith(domain, 'PTR')
	events.emit('response', {
		answers: ['One', 'Two'].flatMap((name, i) => [
			{ ttl: 120, type: 'PTR', name: domain, data: name + '.' + domain },
			{
				ttl: 120,
				type: 'SRV',
				name: name + '.' + domain,
				data: { target: name + '.local', port: 6466 },
			},
			{
				ttl: 120,
				type: 'A',
				name: name + '.local',
				data: '192.0.2.' + (i + 1),
			},
		]),
	})
	expect((await result).map((r) => r.instanceName)).toEqual(['One', 'Two'])
})
