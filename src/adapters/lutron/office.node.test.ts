import { test, expect, vi } from 'vitest'
import { createOfficeWatch, officeIds, officeNotifier } from './office.ts'
import { createPublicKey, verify } from 'node:crypto'

test('one connection, Office only, merged changes, no stale data after disconnect', async () => {
	vi.useFakeTimers()
	try {
		let report!: Parameters<Parameters<typeof createOfficeWatch>[0]>[0]
		let end!: () => void
		const notify = vi.fn(async () => 204)
		const read = createOfficeWatch(
			async (send, ready) => {
				report = send
				for (const id of officeIds) send(id, { level: 0, switchedLevel: null })
				ready()
				await new Promise<void>((resolve) => {
					end = resolve
				})
			},
			{ notify, verifyKey: 'test' },
		)
		expect(read().zones).toHaveLength(11)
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
		end()
		await vi.advanceTimersByTimeAsync(1)
		expect(read().zones).toHaveLength(0)
		await vi.advanceTimersByTimeAsync(15150)
		expect(read().watch.subscribed).toBe(true)
	} finally {
		vi.useRealTimers()
	}
})
test('only signs refresh timestamps for the configured HTTPS destination', async () => {
	const delivery = officeNotifier()
	const request = vi.fn(
		async (_url: string, _init: RequestInit) =>
			new Response(null, { status: 204 }),
	)
	vi.stubGlobal('fetch', request)
	try {
		expect(await delivery.notify()).toBe(204)
		const [url, init] = request.mock.calls[0]!
		expect(url).toBe('https://desk-frame--kentcdodds.kody.run/api/office-event')
		expect(init.body).toBeUndefined()
		const headers = new Headers(init.headers)
		const key = createPublicKey({
			key: Buffer.from(delivery.verifyKey, 'base64'),
			type: 'spki',
			format: 'der',
		})
		expect(
			verify(
				'sha256',
				Buffer.from('desk-refresh:' + headers.get('x-office-time')),
				{ key, dsaEncoding: 'ieee-p1363' },
				Buffer.from(headers.get('x-office-signature')!, 'base64'),
			),
		).toBe(true)
	} finally {
		vi.unstubAllGlobals()
	}
})
