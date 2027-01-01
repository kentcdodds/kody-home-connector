import { EventEmitter } from 'node:events'
import { expect, test, vi } from 'vitest'
import { connect } from 'node:tls'
import { loadLutronInventory } from './leap-client.ts'
import { mockLutronProcessors } from './fixtures.ts'

vi.mock('node:tls', () => ({ connect: vi.fn() }))

// Model one TLS session, returning each group of requests in reverse order
// in a single frame. A response must be identified by its tag, not its slot.
class Processor extends EventEmitter {
	destroyed = false
	urls: string[] = []
	groups = 0
	peak = 0
	level = 25
	failure = ''
	setTimeout() {}
	destroy() {
		this.destroyed = true
		this.emit('close')
	}
	end(done: () => void) {
		this.destroy()
		done()
	}
	write(frame: string) {
		const requests = frame
			.trim()
			.split('\n')
			.map(
				(line) =>
					JSON.parse(line) as {
						Header: { ClientTag: string; Url: string }
						CommuniqueType: string
					},
			)
		this.groups++
		this.peak = Math.max(this.peak, requests.length)
		const replies = requests.reverse().map(({ Header, CommuniqueType }) => {
			const url = Header.Url
			this.urls.push(url)
			const login = url === '/login'
			if (CommuniqueType !== (login ? 'UpdateRequest' : 'ReadRequest'))
				throw Error('Unexpected operation')
			let Body: Record<string, unknown> = {}
			const id = Number(url.split('/')[2])
			if (url === '/area/rootarea')
				Body = { Area: { href: '/area/1', Name: 'Root' } }
			else if (url === '/area/1/childarea/summary')
				Body = {
					AreaSummaries: Array.from({ length: 24 }, (_, i) => ({
						href: '/area/' + String(i + 2),
						Name: 'Group ' + String(i + 2),
					})),
				}
			else if (url.endsWith('/associatedzone') && id !== 1)
				Body = {
					Zones: Array.from({ length: 4 }, (_, i) => ({
						href: '/zone/' + String(id * 10 + i),
						Name: 'Fixture',
						Category: { IsLight: true },
						ControlType: 'Dimmed',
					})),
				}
			else if (url.endsWith('/status')) {
				if (this.failure === 'tag') Header.ClientTag = 'unmatched'
				Body = {
					ZoneStatus: {
						Zone: {
							href: '/zone/' + String(this.failure === 'wrong' ? 0 : id),
						},
						Level: this.level + (id % 10),
					},
				}
			}
			return JSON.stringify({
				CommuniqueType: login ? 'UpdateResponse' : 'ReadResponse',
				Header: {
					...Header,
					StatusCode: Object.keys(Body).length ? '200 OK' : '204 No Content',
				},
				Body,
			})
		})
		queueMicrotask(() => {
			if (
				this.failure === 'close' &&
				this.urls.some((url) => url.endsWith('/status'))
			)
				this.destroy()
			else this.emit('data', Buffer.from(replies.join('\n') + '\n'))
		})
	}
}
function scan(socket: Processor, zoneIds?: string[]) {
	vi.mocked(connect).mockImplementationOnce(() => {
		queueMicrotask(() => socket.emit('secureConnect'))
		return socket as unknown as ReturnType<typeof connect>
	})
	return loadLutronInventory({
		processor: mockLutronProcessors[0]!,
		credentials: { username: 'test', password: 'test' },
		zoneIds,
	})
}
const ids = ['20', '21', '22', '23', '30']
test('selected inventory retains area paths and live status with bounded pipelining', async () => {
	const all = new Processor()
	const full = await scan(all)
	const few = new Processor()
	const result = await scan(few, ids)
	expect(result.zones).toEqual(
		full.zones.filter((zone) => ids.includes(zone.zoneId)),
	)
	expect(result.zones).toHaveLength(5)
	expect(result.zones[0]?.areaPath).toEqual(['Root', 'Group 2'])
	expect(few.urls.filter((url) => url.endsWith('/status'))).toHaveLength(5)
	expect(few.urls.some((url) => /button|station/.test(url))).toBe(false)
	expect(few.peak).toBe(6)
	expect(few.groups).toBeLessThan(16)
	expect(all.groups).toBeGreaterThan(170)
	expect(few.destroyed).toBe(true)
	expect(result.missingZoneIds).toEqual([])
	expect(full.missingZoneIds).toBeUndefined()
	const removed = await scan(new Processor(), ['20', '9999'])
	expect(removed.zones.map((zone) => zone.zoneId)).toEqual(['20'])
	expect(removed.missingZoneIds).toEqual(['9999'])
})
test('a lost session or mismatched status discards the scan and the next login gets fresh levels', async () => {
	for (const failure of ['close', 'tag', 'wrong']) {
		const broken = new Processor()
		broken.failure = failure
		await expect(scan(broken, ids)).rejects.toThrow()
		expect(broken.destroyed).toBe(true)
	}
	const next = new Processor()
	next.level = 80
	const result = await scan(next, ids)
	expect(next.urls[0]).toBe('/login')
	expect(result.zones.map((z) => z.status?.level)).toEqual([80, 81, 82, 83, 80])
})

test('a subscribed read requires a matching reply, even before a silent connection times out', async () => {
	vi.useFakeTimers()
	const socket = new Processor()
	try {
		const { groups } = await import('./office.ts')
		const { listenOffice } = await import('./leap-client.ts')
		let online = false
		socket.write = (frame: string) => {
			const { Header } = JSON.parse(frame) as {
				Header: { Url: string; ClientTag: string }
			}
			const url = Header.Url
			const area = groups.find(([id]) => url.split('/')[2] === id)
			if (url.endsWith('/status') && url !== '/zone/status' && !online) return
			if (url.startsWith('/button/')) return
			const Body = area
				? {
						Area: { Name: area[1] },
						Zones: [...area[2]].map((id) => ({ href: '/zone/' + id })),
					}
				: url.startsWith('/zone/') && online
					? { ZoneStatus: { Level: 42 } }
					: {}
			queueMicrotask(() =>
				socket.emit(
					'data',
					Buffer.from(
						JSON.stringify({
							CommuniqueType: 'ReadResponse',
							Header: { ...Header, StatusCode: '200 OK' },
							Body,
						}) + '\n',
					),
				),
			)
		}
		vi.mocked(connect).mockImplementationOnce(() => {
			queueMicrotask(() => socket.emit('secureConnect'))
			return socket as unknown as ReturnType<typeof connect>
		})
		let verify!: () => Promise<boolean>
		const report = vi.fn()
		const stream = listenOffice(
			mockLutronProcessors[0]!,
			{ username: 'test', password: 'test' },
			report,
			(check) => {
				verify = check
			},
			vi.fn(),
		)
		await vi.advanceTimersByTimeAsync(1)
		online = true
		const live = verify()
		await vi.advanceTimersByTimeAsync(1)
		expect(await live).toBe(true)
		expect(report).toHaveBeenCalledOnce()
		online = false
		const stalled = verify()
		await vi.advanceTimersByTimeAsync(1501)
		expect(await stalled).toBe(false)
		await stream
		expect(socket.destroyed).toBe(true)
	} finally {
		vi.useRealTimers()
	}
})
