import { test, expect, vi } from 'vitest'
import { createOfficeWatch, officeIds } from './office.ts'
import { deliver } from './reporter.ts'

test('one connection, Office only, merged changes, no stale data after disconnect', async () => {
	vi.useFakeTimers()
	try {
		let report!: Parameters<Parameters<typeof createOfficeWatch>[0]>[0]
		let end!: () => void
		let answers = true
		const notify = vi.fn(async () => 204)
		const read = createOfficeWatch(
			async (send, ready) => {
				report = send
				for (const id of officeIds) send(id, { level: 0, switchedLevel: null })
				ready(async () => answers)
				await new Promise<void>((resolve) => {
					end = resolve
				})
			},
			{ notify },
		)
		expect((await read.verified()).zones).toHaveLength(11)
		await vi.advanceTimersByTimeAsync(200)
		report('other', { level: 100, switchedLevel: null })
		report('595', { level: 0, switchedLevel: null })
		await vi.advanceTimersByTimeAsync(200)
		expect(notify).toHaveBeenCalledTimes(1)
		report('595', { level: 5, switchedLevel: null })
		report('595', { level: 100, switchedLevel: null })
		await vi.advanceTimersByTimeAsync(200)
		expect(notify).toHaveBeenCalledTimes(2)
		expect(read().zones[0]?.status.level).toBe(100)
		// A silent connection is not live, even before its listener stops.
		answers = false
		expect(await read.verified()).toMatchObject({
			zones: [],
			watch: { subscribed: false },
		})
		answers = true
		end()
		await vi.advanceTimersByTimeAsync(1)
		expect(read().zones).toHaveLength(0)
		expect(await read.verified()).toMatchObject({
			zones: [],
			watch: { subscribed: false },
		})
		await vi.advanceTimersByTimeAsync(15150)
		expect((await read.verified()).watch.subscribed).toBe(true)
	} finally {
		vi.useRealTimers()
	}
})
test('requires the inner app response and pins the destination', async () => {
	const request = vi.fn(async (_url: string, _init: RequestInit) =>
		Response.json({ status: 403 }),
	)
	vi.stubGlobal('fetch', request)
	try {
		expect(await deliver('fixture', { kind: 'connection' })).toBe(403)
		const [url, init] = request.mock.calls[0]!
		expect(url).toBe('https://api.kody.codes/v1/apps/fetch')
		expect(init.redirect).toBe('error')
		expect(JSON.parse(String(init.body))).toMatchObject({
			app: '@kentcdodds/lutron',
			path: '/report',
		})
	} finally {
		vi.unstubAllGlobals()
	}
})
