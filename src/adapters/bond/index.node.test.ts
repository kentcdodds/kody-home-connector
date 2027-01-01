import { expect, test, vi } from 'vitest'
import { createAppState } from '../../state.ts'
import { type HomeConnectorConfig } from '../../config.ts'
import { createTestHomeConnectorConfig } from '../../test-home-connector-config.ts'
import { createHomeConnectorStorage } from '../../storage/index.ts'
import { type HomeConnectorErrorCaptureContext } from '../../sentry.ts'
import { createBondAdapter } from './index.ts'
import {
	adoptBondBridge,
	requireBondBridge,
	upsertDiscoveredBondBridges,
} from './repository.ts'

function createConfig(): HomeConnectorConfig {
	return createTestHomeConnectorConfig({
		mocksEnabled: false,
		accessNetworksUnleashedAllowInsecureTls: false,
	})
}

function createDnsFetchError(
	message = 'getaddrinfo ENOTFOUND zpgi01117.local',
) {
	return new TypeError('fetch failed', {
		cause: {
			code: 'ENOTFOUND',
			errno: -3008,
			syscall: 'getaddrinfo',
			hostname: 'zpgi01117.local',
			message,
		},
	})
}

function createTcpResetFetchError(message = 'read ECONNRESET') {
	return new TypeError('fetch failed', {
		cause: new Error(message),
	})
}

function mockJsonResponse(body: Record<string, unknown>) {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: {
			'Content-Type': 'application/json',
		},
	})
}

test('bond falls back to the discovered IP when the stored .local host stops resolving', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input)
		if (url === 'http://zpgi01117.local/v2/devices/mockdev1/state') {
			throw createDnsFetchError()
		}
		if (url === 'http://10.0.0.22/v2/devices/mockdev1/state') {
			return mockJsonResponse({ position: 55, _: 's' })
		}
		throw new Error(`Unexpected fetch URL: ${url}`)
	})
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST1',
				bondid: 'BONDTEST1',
				instanceName: 'Office Bond',
				host: 'zpgi01117.local',
				port: 80,
				address: '10.0.0.22',
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T21:00:00.000Z',
				rawDiscovery: {
					mdns: {
						host: 'zpgi01117.local.',
						addresses: ['10.0.0.22'],
					},
					version: {
						model: 'BD-TEST',
						fwVer: 'v1.0.0',
					},
				},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST1')
		await bond.setToken('BONDTEST1', 'bond-token')

		const before = (await bond.getStatus()).bridges.find(
			(bridge) => bridge.bridgeId === 'BONDTEST1',
		)
		const result = await bond.getDeviceState('BONDTEST1', 'mockdev1')
		const after = (await bond.getStatus()).bridges.find(
			(bridge) => bridge.bridgeId === 'BONDTEST1',
		)

		expect(result).toMatchObject({
			position: 55,
		})
		expect(before?.lastSeenAt).toBe('2026-04-27T21:00:00.000Z')
		expect(after?.lastSeenAt).not.toBe(before?.lastSeenAt)
		expect(fetchMock).toHaveBeenCalledTimes(2)
		expect(fetchMock.mock.calls[0]?.[0]).toBe(
			'http://zpgi01117.local/v2/devices/mockdev1/state',
		)
		expect(fetchMock.mock.calls[1]?.[0]).toBe(
			'http://10.0.0.22/v2/devices/mockdev1/state',
		)
	} finally {
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond retries transient TCP resets with exponential backoff when reading device state', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	vi.useFakeTimers()
	const fetchMock = vi
		.fn()
		.mockRejectedValueOnce(createTcpResetFetchError())
		.mockRejectedValueOnce(createTcpResetFetchError('socket hang up'))
		.mockResolvedValueOnce(mockJsonResponse({ position: 21, _: 's' }))
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST4',
				bondid: 'BONDTEST4',
				instanceName: 'Reset-Prone Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T21:15:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST4')
		await bond.setToken('BONDTEST4', 'bond-token')

		const resultPromise = bond.getDeviceState('BONDTEST4', 'mockdev1')
		await vi.advanceTimersByTimeAsync(99)
		expect(fetchMock).toHaveBeenCalledTimes(1)
		await vi.advanceTimersByTimeAsync(1)
		expect(fetchMock).toHaveBeenCalledTimes(2)
		await vi.advanceTimersByTimeAsync(199)
		expect(fetchMock).toHaveBeenCalledTimes(2)
		await vi.advanceTimersByTimeAsync(1)
		const result = await resultPromise

		expect(result).toMatchObject({
			position: 21,
		})
		expect(fetchMock).toHaveBeenCalledTimes(3)
		expect(fetchMock.mock.calls[0]?.[0]).toBe(
			'http://10.0.0.22/v2/devices/mockdev1/state',
		)
		expect(fetchMock.mock.calls[1]?.[0]).toBe(
			'http://10.0.0.22/v2/devices/mockdev1/state',
		)
		expect(fetchMock.mock.calls[2]?.[0]).toBe(
			'http://10.0.0.22/v2/devices/mockdev1/state',
		)
	} finally {
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond surfaces actionable guidance when a .local bridge host cannot be resolved and no IP fallback exists', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	globalThis.fetch = vi.fn(async () => {
		throw createDnsFetchError()
	}) as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST2',
				bondid: 'BONDTEST2',
				instanceName: 'Bedroom Bond',
				host: 'zpgi01117.local',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T21:05:00.000Z',
				rawDiscovery: {
					mdns: {
						host: 'zpgi01117.local.',
						addresses: [],
					},
				},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST2')
		await bond.setToken('BONDTEST2', 'bond-token')

		const error = await bond
			.getDeviceState('BONDTEST2', 'mockdev1')
			.catch((caughtError: unknown) => caughtError)

		expect(error).toBeInstanceOf(Error)
		expect((error as Error).message).toContain(
			'Bond bridge "BONDTEST2" could not be reached while trying to fetch device mockdev1 state at http://zpgi01117.local',
		)
		expect((error as Error).message).toContain(
			'If this connector runs in a NAS/container without mDNS, update the bridge host to a stable IP',
		)
	} finally {
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond annotates bridge outages with stable low-cardinality Sentry metadata', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	vi.useFakeTimers()
	vi.setSystemTime(new Date('2026-06-12T02:54:08.000Z'))
	globalThis.fetch = vi.fn(async () => {
		throw createDnsFetchError('getaddrinfo ENOTFOUND 10.0.0.22')
	}) as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'ZPGI01117',
				bondid: 'ZPGI01117',
				instanceName: 'Bedroom Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T21:05:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'ZPGI01117')
		await bond.setToken('ZPGI01117', 'bond-token')

		const error = (await bond
			.getDeviceState('ZPGI01117', 'mockdev1')
			.catch((caughtError: unknown) => caughtError)) as Error & {
			homeConnectorCaptureContext?: HomeConnectorErrorCaptureContext
		}

		expect(error).toBeInstanceOf(Error)
		expect(error.name).toBe('BondRequestError')
		expect(error.homeConnectorCaptureContext).toMatchObject({
			tags: {
				home_connector_id: 'default',
				connector_vendor: 'bond',
				bond_bridge_id: 'ZPGI01117',
				bond_bridge_host: '10.0.0.22',
				bond_operation_category: 'device_state',
				bond_network_failure: 'true',
				bond_circuit_breaker_state: 'opened',
				bond_failure_cause_class: 'dns',
				bond_outage_window: '2026-06-12T02:00:00.000Z',
			},
			contexts: {
				bond_bridge: {
					connectorId: 'default',
					bridgeId: 'ZPGI01117',
					host: '10.0.0.22',
					operation: 'fetch device mockdev1 state',
					operationCategory: 'device_state',
					circuitBreakerState: 'opened',
					failureCauseClass: 'dns',
					outageWindow: '2026-06-12T02:00:00.000Z',
				},
			},
			fingerprint: [
				'home-connector',
				'bond-bridge-unreachable',
				'default',
				'ZPGI01117',
				'dns',
				'2026-06-12T02:00:00.000Z',
			],
			level: 'error',
			dedupe: {
				key: 'home-connector:bond-bridge-unreachable:default:ZPGI01117:dns:2026-06-12T02:00:00.000Z',
				ttlMs: 3_600_000,
			},
		})
	} finally {
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond leaves non-network Bond API errors unwrapped and does not claim fallback URLs were tried', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input)
		if (url === 'http://zpgi01117.local/v2/devices/mockdev1/state') {
			return new Response(JSON.stringify({ message: 'unauthorized' }), {
				status: 401,
				headers: {
					'Content-Type': 'application/json',
				},
			})
		}
		if (url === 'http://10.0.0.22/v2/devices/mockdev1/state') {
			throw new Error('Fallback URL should not have been called')
		}
		throw new Error(`Unexpected fetch URL: ${url}`)
	})
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST3',
				bondid: 'BONDTEST3',
				instanceName: 'Kitchen Bond',
				host: 'zpgi01117.local',
				port: 80,
				address: '10.0.0.22',
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T21:10:00.000Z',
				rawDiscovery: {
					address: '10.0.0.22',
				},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST3')
		await bond.setToken('BONDTEST3', 'bond-token')

		await expect(bond.getDeviceState('BONDTEST3', 'mockdev1')).rejects.toThrow(
			'Bond HTTP 401 for /v2/devices/mockdev1/state: unauthorized',
		)
		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(fetchMock.mock.calls[0]?.[0]).toBe(
			'http://zpgi01117.local/v2/devices/mockdev1/state',
		)
	} finally {
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond recovers SetPosition when the action response resets but state reaches the requested position', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	const fetchMock = vi.fn(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input)
			if (
				url === 'http://10.0.0.22/v2/devices/mockdev1' &&
				init?.method === 'GET'
			) {
				return mockJsonResponse({ actions: ['Open', 'SetPosition'] })
			}
			if (
				url === 'http://10.0.0.22/v2/devices/mockdev1/actions/SetPosition' &&
				init?.method === 'PUT'
			) {
				throw createTcpResetFetchError()
			}
			if (url === 'http://10.0.0.22/v2/devices/mockdev1/state') {
				return mockJsonResponse({ position: 40, _: 's' })
			}
			throw new Error(`Unexpected fetch URL: ${url}`)
		},
	)
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST5',
				bondid: 'BONDTEST5',
				instanceName: 'Recoverable Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T21:20:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST5')
		await bond.setToken('BONDTEST5', 'bond-token')

		const result = await bond.shadeSetPosition({
			bridgeId: 'BONDTEST5',
			deviceId: 'mockdev1',
			position: 40,
		})

		expect(result).toMatchObject({
			confirmed: true,
			recoveredFrom: 'transient_action_network_failure',
			state: { position: 40 },
		})
		expect(fetchMock).toHaveBeenCalledTimes(3)
		expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
			'http://10.0.0.22/v2/devices/mockdev1',
			'http://10.0.0.22/v2/devices/mockdev1/actions/SetPosition',
			'http://10.0.0.22/v2/devices/mockdev1/state',
		])
	} finally {
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond still reports SetPosition reset when follow-up state does not match', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	const fetchMock = vi.fn(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input)
			if (
				url === 'http://10.0.0.22/v2/devices/mockdev1' &&
				init?.method === 'GET'
			) {
				return mockJsonResponse({ actions: ['Open', 'SetPosition'] })
			}
			if (
				url === 'http://10.0.0.22/v2/devices/mockdev1/actions/SetPosition' &&
				init?.method === 'PUT'
			) {
				throw createTcpResetFetchError()
			}
			if (url === 'http://10.0.0.22/v2/devices/mockdev1/state') {
				return mockJsonResponse({ position: 20, _: 's' })
			}
			throw new Error(`Unexpected fetch URL: ${url}`)
		},
	)
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST6',
				bondid: 'BONDTEST6',
				instanceName: 'Unrecovered Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T21:25:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST6')
		await bond.setToken('BONDTEST6', 'bond-token')

		await expect(
			bond.shadeSetPosition({
				bridgeId: 'BONDTEST6',
				deviceId: 'mockdev1',
				position: 40,
			}),
		).rejects.toThrow(
			'Bond bridge "BONDTEST6" could not be reached while trying to invoke device mockdev1 action SetPosition',
		)
		expect(fetchMock).toHaveBeenCalledTimes(3)
	} finally {
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond preserves SetPosition reset when follow-up state read fails', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	const fetchMock = vi.fn(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input)
			if (
				url === 'http://10.0.0.22/v2/devices/mockdev1' &&
				init?.method === 'GET'
			) {
				return mockJsonResponse({ actions: ['Open', 'SetPosition'] })
			}
			if (
				url === 'http://10.0.0.22/v2/devices/mockdev1/actions/SetPosition' &&
				init?.method === 'PUT'
			) {
				throw createTcpResetFetchError()
			}
			if (url === 'http://10.0.0.22/v2/devices/mockdev1/state') {
				throw createDnsFetchError('getaddrinfo ENOTFOUND 10.0.0.22')
			}
			throw new Error(`Unexpected fetch URL: ${url}`)
		},
	)
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST8',
				bondid: 'BONDTEST8',
				instanceName: 'State-Read-Failure Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T21:35:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST8')
		await bond.setToken('BONDTEST8', 'bond-token')

		await expect(
			bond.shadeSetPosition({
				bridgeId: 'BONDTEST8',
				deviceId: 'mockdev1',
				position: 40,
			}),
		).rejects.toThrow(
			'Bond bridge "BONDTEST8" could not be reached while trying to invoke device mockdev1 action SetPosition',
		)
		expect(fetchMock).toHaveBeenCalledTimes(3)
	} finally {
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond wraps request timeouts as actionable network failures', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	const cases = [
		{
			bridgeId: 'BONDTEST7',
			instanceName: 'Timeout Bond',
			lastSeenAt: '2026-04-27T21:30:00.000Z',
			fetchImpl: async () => {
				throw new DOMException('The operation timed out.', 'TimeoutError')
			},
			expectedMessageParts: [
				'could not be reached while trying to fetch device mockdev1 state',
				'Bond request timed out after 5000ms',
			],
		},
		{
			bridgeId: 'BONDTEST9',
			instanceName: 'Body Timeout Bond',
			lastSeenAt: '2026-04-27T21:40:00.000Z',
			fetchImpl: async () => {
				const response = new Response()
				response.text = async () => {
					throw new DOMException('The operation timed out.', 'TimeoutError')
				}
				return response
			},
			expectedMessageParts: [
				'could not be reached while trying to fetch device mockdev1 state',
				'Bond request timed out after 5000ms',
			],
		},
		{
			bridgeId: 'BONDTEST10',
			instanceName: 'Abort Bond',
			lastSeenAt: '2026-04-27T21:45:00.000Z',
			fetchImpl: async () => {
				throw new DOMException('The user aborted a request.', 'AbortError')
			},
			expectedMessageParts: [
				'could not be reached while trying to fetch device mockdev1 state',
				'The user aborted a request.',
			],
		},
	] satisfies Array<{
		bridgeId: string
		instanceName: string
		lastSeenAt: string
		fetchImpl: typeof fetch
		expectedMessageParts: Array<string>
	}>

	try {
		for (const testCase of cases) {
			globalThis.fetch = vi.fn(testCase.fetchImpl) as typeof fetch
			await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
				{
					bridgeId: testCase.bridgeId,
					bondid: testCase.bridgeId,
					instanceName: testCase.instanceName,
					host: '10.0.0.22',
					port: 80,
					address: null,
					model: 'BD-TEST',
					fwVer: 'v1.0.0',
					lastSeenAt: testCase.lastSeenAt,
					rawDiscovery: {},
				},
			])
			await adoptBondBridge(storage, config.homeConnectorId, testCase.bridgeId)
			await bond.setToken(testCase.bridgeId, 'bond-token')

			const error = await bond
				.getDeviceState(testCase.bridgeId, 'mockdev1')
				.catch((caughtError) => caughtError as Error)
			expect(error).toBeInstanceOf(Error)
			for (const messagePart of testCase.expectedMessageParts) {
				expect(error.message).toContain(messagePart)
			}
		}
	} finally {
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond does not refresh bridge lastSeenAt after failed requests', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	globalThis.fetch = vi.fn(async () => {
		throw createDnsFetchError()
	}) as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST8',
				bondid: 'BONDTEST8',
				instanceName: 'Failed Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T21:35:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST8')
		await bond.setToken('BONDTEST8', 'bond-token')

		await bond.getDeviceState('BONDTEST8', 'mockdev1').catch(() => null)

		expect(
			(await requireBondBridge(storage, config.homeConnectorId, 'BONDTEST8'))
				.lastSeenAt,
		).toBe('2026-04-27T21:35:00.000Z')
	} finally {
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond serializes bridge requests and applies configured pacing', async () => {
	const config = {
		...createConfig(),
		bondRequestPaceMs: 250,
	}
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	vi.useFakeTimers()
	const testStart = Date.now()
	const fetchStarts: Array<number> = []
	globalThis.fetch = vi.fn(async () => {
		fetchStarts.push(Date.now() - testStart)
		await new Promise((resolve) => setTimeout(resolve, 10))
		return mockJsonResponse({ position: fetchStarts.length, _: 's' })
	}) as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST11',
				bondid: 'BONDTEST11',
				instanceName: 'Paced Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T21:50:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST11')
		await bond.setToken('BONDTEST11', 'bond-token')

		const firstPromise = bond.getDeviceState('BONDTEST11', 'mockdev1')
		const secondPromise = bond.getDeviceState('BONDTEST11', 'mockdev2')
		await vi.advanceTimersByTimeAsync(9)
		expect(fetchStarts).toEqual([0])
		await vi.advanceTimersByTimeAsync(1)
		await firstPromise
		await vi.advanceTimersByTimeAsync(249)
		expect(fetchStarts).toEqual([0])
		await vi.advanceTimersByTimeAsync(1)
		await vi.advanceTimersByTimeAsync(10)
		await secondPromise

		expect(fetchStarts).toEqual([0, 260])
		expect(
			await bond.getReliabilityStatus({ bridgeId: 'BONDTEST11' }),
		).toMatchObject({
			recentRequestLogs: [
				{ operation: 'fetch device mockdev2 state', status: 'success' },
				{ operation: 'fetch device mockdev1 state', status: 'success' },
			],
		})
	} finally {
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond cooldown prevents follow-up requests after network failures', async () => {
	const config = {
		...createConfig(),
		bondCircuitBreakerCooldownMs: 60_000,
	}
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	vi.useFakeTimers()
	globalThis.fetch = vi.fn(async () => {
		throw createDnsFetchError('getaddrinfo ENOTFOUND 10.0.0.22')
	}) as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST13',
				bondid: 'BONDTEST13',
				instanceName: 'Cooldown Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T22:00:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST13')
		await bond.setToken('BONDTEST13', 'bond-token')

		await bond.getDeviceState('BONDTEST13', 'mockdev1').catch(() => null)
		const error = await bond
			.getDeviceState('BONDTEST13', 'mockdev2')
			.catch((caughtError: unknown) => caughtError)

		expect(error).toBeInstanceOf(Error)
		expect((error as Error).name).toBe('BondCircuitBreakerError')
		expect(
			(
				error as Error & {
					homeConnectorCaptureContext?: HomeConnectorErrorCaptureContext
				}
			).homeConnectorCaptureContext,
		).toMatchObject({
			tags: {
				home_connector_id: 'default',
				connector_vendor: 'bond',
				bond_bridge_id: 'BONDTEST13',
				bond_bridge_host: '10.0.0.22',
				bond_operation_category: 'device_state',
				bond_network_failure: 'true',
				bond_circuit_breaker: 'true',
				bond_circuit_breaker_state: 'open',
				bond_failure_cause_class: 'cooldown',
			},
			contexts: {
				bond_bridge: {
					connectorId: 'default',
					bridgeId: 'BONDTEST13',
					host: '10.0.0.22',
					operation: 'fetch device mockdev2 state',
					operationCategory: 'device_state',
					circuitBreakerState: 'open',
				},
			},
			shouldCapture: false,
		})
		expect(globalThis.fetch).toHaveBeenCalledTimes(1)
		const status = await bond.getReliabilityStatus({ bridgeId: 'BONDTEST13' })
		expect(status.persisted?.lastFailureReason).toContain('fetch failed')
		expect(
			status.recentRequestLogs.map((log) => ({
				status: log.status,
				baseUrlsTried: log.baseUrlsTried,
			})),
		).toEqual([
			{ status: 'cooldown', baseUrlsTried: [] },
			{ status: 'failure', baseUrlsTried: ['http://10.0.0.22'] },
		])
	} finally {
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond serializes paced bridge requests and writes request logs', async () => {
	const config = {
		...createConfig(),
		bondRequestPaceMs: 100,
	}
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	vi.useFakeTimers()
	const fetchStarts: Array<number> = []
	const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		fetchStarts.push(Date.now())
		const url = String(input)
		if (url === 'http://10.0.0.22/v2/devices/dev1/state') {
			return mockJsonResponse({ position: 10, _: 's1' })
		}
		if (url === 'http://10.0.0.22/v2/devices/dev2/state') {
			return mockJsonResponse({ position: 20, _: 's2' })
		}
		throw new Error(`Unexpected fetch URL: ${url}`)
	})
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST11',
				bondid: 'BONDTEST11',
				instanceName: 'Queued Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T21:50:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST11')
		await bond.setToken('BONDTEST11', 'bond-token')

		const first = bond.getDeviceState('BONDTEST11', 'dev1')
		const second = bond.getDeviceState('BONDTEST11', 'dev2')
		await vi.advanceTimersByTimeAsync(0)
		expect(fetchMock).toHaveBeenCalledTimes(1)
		await vi.advanceTimersByTimeAsync(99)
		expect(fetchMock).toHaveBeenCalledTimes(1)
		await vi.advanceTimersByTimeAsync(1)

		await expect(first).resolves.toMatchObject({ position: 10 })
		await expect(second).resolves.toMatchObject({ position: 20 })
		expect(fetchStarts[1]! - fetchStarts[0]!).toBeGreaterThanOrEqual(100)
		const status = await bond.getReliabilityStatus({
			bridgeId: 'BONDTEST11',
			limit: 10,
		})
		expect(status.recentRequestLogs).toHaveLength(2)
		expect(status.recentRequestLogs.map((log) => log.status)).toEqual([
			'success',
			'success',
		])
	} finally {
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond coalesces duplicate device state reads while one is in flight', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	let resolveFetch: (response: Response) => void = () => {
		throw new Error('Fetch response resolver was not initialized.')
	}
	const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input)
		if (url !== 'http://10.0.0.22/v2/devices/mockdev1/state') {
			throw new Error(`Unexpected fetch URL: ${url}`)
		}
		return await new Promise<Response>((resolve) => {
			resolveFetch = resolve
		})
	})
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST12',
				bondid: 'BONDTEST12',
				instanceName: 'Coalesced Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T21:55:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST12')
		await bond.setToken('BONDTEST12', 'bond-token')

		const first = bond.getDeviceState('BONDTEST12', 'mockdev1')
		const second = bond.getDeviceState('BONDTEST12', 'mockdev1')
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
		resolveFetch(mockJsonResponse({ position: 77, _: 's' }))

		await expect(first).resolves.toMatchObject({ position: 77 })
		await expect(second).resolves.toMatchObject({ position: 77 })
		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(
			(
				await bond.getReliabilityStatus({
					bridgeId: 'BONDTEST12',
				})
			).recentRequestLogs,
		).toHaveLength(1)
	} finally {
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond coalesces duplicate queued device state reads until the shared request settles', async () => {
	const config = {
		...createConfig(),
		bondRequestPaceMs: 2_000,
	}
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	vi.useFakeTimers()
	const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input)
		if (url === 'http://10.0.0.22/v2/devices/blocker/state') {
			return mockJsonResponse({ position: 1, _: 'blocker' })
		}
		if (url === 'http://10.0.0.22/v2/devices/queued/state') {
			return mockJsonResponse({ position: 2, _: 'queued' })
		}
		throw new Error(`Unexpected fetch URL: ${url}`)
	})
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST14',
				bondid: 'BONDTEST14',
				instanceName: 'Long Queue Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T22:05:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST14')
		await bond.setToken('BONDTEST14', 'bond-token')

		const blocker = bond.getDeviceState('BONDTEST14', 'blocker')
		await vi.advanceTimersByTimeAsync(0)
		await expect(blocker).resolves.toMatchObject({ position: 1 })

		const firstQueued = bond.getDeviceState('BONDTEST14', 'queued')
		await vi.advanceTimersByTimeAsync(1_500)
		const secondQueued = bond.getDeviceState('BONDTEST14', 'queued')
		await vi.advanceTimersByTimeAsync(500)

		await expect(firstQueued).resolves.toMatchObject({ position: 2 })
		await expect(secondQueued).resolves.toMatchObject({ position: 2 })
		expect(
			fetchMock.mock.calls.filter((call) =>
				String(call[0]).endsWith('/v2/devices/queued/state'),
			),
		).toHaveLength(1)
	} finally {
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond enters cooldown after network failure and rejects queued requests', async () => {
	const config = {
		...createConfig(),
		bondCircuitBreakerCooldownMs: 60_000,
	}
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	vi.useFakeTimers()
	const fetchMock = vi.fn(async () => {
		throw createDnsFetchError('getaddrinfo ENOTFOUND 10.0.0.22')
	})
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST13',
				bondid: 'BONDTEST13',
				instanceName: 'Cooldown Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T22:00:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST13')
		await bond.setToken('BONDTEST13', 'bond-token')

		await expect(bond.getDeviceState('BONDTEST13', 'dev1')).rejects.toThrow(
			'Bond bridge "BONDTEST13" could not be reached',
		)
		await expect(bond.getDeviceState('BONDTEST13', 'dev2')).rejects.toThrow(
			'cooling down after a recent network failure',
		)
		expect(fetchMock).toHaveBeenCalledTimes(1)
		const status = await bond.getReliabilityStatus({
			bridgeId: 'BONDTEST13',
			limit: 10,
		})
		expect(status.queue.cooldownUntil).toBeTruthy()
		expect(status.persisted?.cooldownUntil).toBeTruthy()
		expect(
			status.recentRequestLogs.map((log) => ({
				status: log.status,
				baseUrlsTried: log.baseUrlsTried,
			})),
		).toEqual([
			{ status: 'cooldown', baseUrlsTried: [] },
			{ status: 'failure', baseUrlsTried: ['http://10.0.0.22'] },
		])
	} finally {
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond enters cooldown after wrapped AbortError failures', async () => {
	const config = {
		...createConfig(),
		bondCircuitBreakerCooldownMs: 60_000,
	}
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	vi.useFakeTimers()
	const fetchMock = vi.fn(async () => {
		throw new DOMException('The user aborted a request.', 'AbortError')
	})
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST15',
				bondid: 'BONDTEST15',
				instanceName: 'Abort Cooldown Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T22:10:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST15')
		await bond.setToken('BONDTEST15', 'bond-token')

		await expect(bond.getDeviceState('BONDTEST15', 'dev1')).rejects.toThrow(
			'Bond bridge "BONDTEST15" could not be reached',
		)
		await expect(bond.getDeviceState('BONDTEST15', 'dev2')).rejects.toThrow(
			'cooling down after a recent network failure',
		)

		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(
			(
				await bond.getReliabilityStatus({ bridgeId: 'BONDTEST15' })
			).recentRequestLogs.map((log) => log.status),
		).toEqual(['cooldown', 'failure'])
	} finally {
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond extends bridge cooldown after consecutive network failures', async () => {
	const config = {
		...createConfig(),
		bondCircuitBreakerCooldownMs: 60_000,
	}
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	vi.useFakeTimers()
	vi.setSystemTime(new Date('2026-06-12T02:54:08.000Z'))
	const fetchMock = vi.fn(async () => {
		throw createDnsFetchError('getaddrinfo ENOTFOUND 10.0.0.22')
	})
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST16',
				bondid: 'BONDTEST16',
				instanceName: 'Backoff Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T22:15:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST16')
		await bond.setToken('BONDTEST16', 'bond-token')

		await bond.getDeviceState('BONDTEST16', 'dev1').catch(() => null)
		expect(await bond.getBridgeHealth('BONDTEST16')).toMatchObject({
			state: 'cooling_down',
			shouldFanOut: false,
			retryAfterMs: 60_000,
		})

		await vi.advanceTimersByTimeAsync(60_001)
		await bond.getDeviceState('BONDTEST16', 'dev2').catch(() => null)
		const health = await bond.getBridgeHealth('BONDTEST16')

		expect(fetchMock).toHaveBeenCalledTimes(2)
		expect(health).toMatchObject({
			state: 'cooling_down',
			shouldAttemptRequests: false,
			shouldFanOut: false,
			shouldRetryNow: false,
			retryAfterMs: 120_000,
		})
		expect(health.guidance).toContain('Do not fan out across devices')
		expect(
			(await bond.getReliabilityStatus({ bridgeId: 'BONDTEST16' })).config
				.maxCircuitBreakerCooldownMs,
		).toBe(900_000)
	} finally {
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond non-network failures reset bridge cooldown backoff streak', async () => {
	const config = {
		...createConfig(),
		bondCircuitBreakerCooldownMs: 60_000,
	}
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	vi.useFakeTimers()
	vi.setSystemTime(new Date('2026-06-12T02:54:08.000Z'))
	const fetchMock = vi
		.fn()
		.mockRejectedValueOnce(
			createDnsFetchError('getaddrinfo ENOTFOUND 10.0.0.22'),
		)
		.mockResolvedValueOnce(
			new Response(JSON.stringify({ message: 'unauthorized' }), {
				status: 401,
				headers: {
					'Content-Type': 'application/json',
				},
			}),
		)
		.mockRejectedValueOnce(
			createDnsFetchError('getaddrinfo ENOTFOUND 10.0.0.22'),
		)
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST17',
				bondid: 'BONDTEST17',
				instanceName: 'Backoff Reset Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T22:20:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST17')
		await bond.setToken('BONDTEST17', 'bond-token')

		await bond.getDeviceState('BONDTEST17', 'dev1').catch(() => null)
		await vi.advanceTimersByTimeAsync(60_001)
		await expect(bond.getDeviceState('BONDTEST17', 'dev2')).rejects.toThrow(
			'Bond HTTP 401',
		)
		await bond.getDeviceState('BONDTEST17', 'dev3').catch(() => null)

		expect(fetchMock).toHaveBeenCalledTimes(3)
		expect(await bond.getBridgeHealth('BONDTEST17')).toMatchObject({
			state: 'cooling_down',
			retryAfterMs: 60_000,
		})
		expect(
			(
				await bond.getReliabilityStatus({ bridgeId: 'BONDTEST17' })
			).recentRequestLogs.map((log) => ({
				status: log.status,
				networkFailure: log.networkFailure,
			})),
		).toEqual([
			{ status: 'failure', networkFailure: true },
			{ status: 'failure', networkFailure: false },
			{ status: 'failure', networkFailure: true },
		])
	} finally {
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond cooldown logs preserve outage backoff when original failure log is pruned', async () => {
	const config = {
		...createConfig(),
		bondCircuitBreakerCooldownMs: 60_000,
	}
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	vi.useFakeTimers()
	vi.setSystemTime(new Date('2026-06-12T02:54:08.000Z'))
	const fetchMock = vi.fn(async () => {
		throw createDnsFetchError('getaddrinfo ENOTFOUND 10.0.0.22')
	})
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST19',
				bondid: 'BONDTEST19',
				instanceName: 'Cooldown Pruned Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T22:30:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST19')
		await bond.setToken('BONDTEST19', 'bond-token')

		await bond.getDeviceState('BONDTEST19', 'initial').catch(() => null)
		for (let index = 0; index < 200; index += 1) {
			await bond
				.getDeviceState('BONDTEST19', `cooldown-${String(index)}`)
				.catch(() => null)
		}
		expect(
			(
				await bond.getReliabilityStatus({ bridgeId: 'BONDTEST19', limit: 200 })
			).recentRequestLogs.every((log) => log.status === 'cooldown'),
		).toBe(true)

		await vi.advanceTimersByTimeAsync(60_001)
		await bond.getDeviceState('BONDTEST19', 'next-failure').catch(() => null)

		expect(fetchMock).toHaveBeenCalledTimes(2)
		expect(await bond.getBridgeHealth('BONDTEST19')).toMatchObject({
			state: 'cooling_down',
			retryAfterMs: 120_000,
		})
	} finally {
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond bridge cooldown backoff is capped at fifteen minutes', async () => {
	const config = {
		...createConfig(),
		bondCircuitBreakerCooldownMs: 20 * 60_000,
	}
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const previousFetch = globalThis.fetch
	vi.useFakeTimers()
	vi.setSystemTime(new Date('2026-06-12T02:54:08.000Z'))
	const fetchMock = vi.fn(async () => {
		throw createDnsFetchError('getaddrinfo ENOTFOUND 10.0.0.22')
	})
	globalThis.fetch = fetchMock as typeof fetch

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST18',
				bondid: 'BONDTEST18',
				instanceName: 'Capped Backoff Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-04-27T22:25:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST18')
		await bond.setToken('BONDTEST18', 'bond-token')

		await bond.getDeviceState('BONDTEST18', 'dev1').catch(() => null)

		expect(await bond.getBridgeHealth('BONDTEST18')).toMatchObject({
			state: 'cooling_down',
			retryAfterMs: 900_000,
		})
		expect(
			(await bond.getReliabilityStatus({ bridgeId: 'BONDTEST18' })).config,
		).toMatchObject({
			circuitBreakerCooldownMs: 1_200_000,
			maxCircuitBreakerCooldownMs: 900_000,
		})
	} finally {
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond missing token errors are marked as expected operator noise', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})

	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'ZPGI01117',
				bondid: 'ZPGI01117',
				instanceName: 'Missing Token Bond',
				host: '10.0.0.22',
				port: 80,
				address: null,
				model: 'BD-TEST',
				fwVer: 'v1.0.0',
				lastSeenAt: '2026-07-06T03:10:00.000Z',
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'ZPGI01117')

		const error = await bond
			.getDeviceState('ZPGI01117', 'mockdev1')
			.catch((caught: unknown) => caught)

		expect(error).toMatchObject({
			name: 'BondOperatorError',
			message: expect.stringContaining('missing a stored token'),
			homeConnectorCaptureContext: {
				shouldCapture: false,
				tags: {
					connector_vendor: 'bond',
					bond_operator_error: 'missing_token',
					bond_bridge_id: 'ZPGI01117',
				},
			},
		})
	} finally {
		await storage.close()
	}
})

test('a shade batch shares bridge pacing, bounds concurrent GETs and keeps each result separate', async () => {
	const config = {
		...createConfig(),
		bondRequestPaceMs: 500,
		bondCircuitBreakerCooldownMs: 60000,
	}
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({ config, storage, state: createAppState() })
	const bridgeId = 'fixture'
	const previousFetch = globalThis.fetch
	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId,
				bondid: bridgeId,
				instanceName: 'Test',
				host: 'bridge.invalid',
				port: 80,
				address: null,
				model: null,
				fwVer: null,
				lastSeenAt: new Date().toISOString(),
				rawDiscovery: {},
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, bridgeId)
		await bond.setToken(bridgeId, 'fixture')
		vi.useFakeTimers()
		const start = Date.now()
		const calls: Array<{
			url: string
			method: string | undefined
			at: number
		}> = []
		let active = 0
		let peak = 0
		let outage = false
		let latency = 20
		globalThis.fetch = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input)
				calls.push({ url, method: init?.method, at: Date.now() - start })
				peak = Math.max(peak, ++active)
				await new Promise((resolve) => setTimeout(resolve, latency))
				active--
				if (url.endsWith('/limited/state'))
					return Response.json({}, { status: 429 })
				if (url.endsWith('/d8/state'))
					return Response.json({ position: 40, position_assumed: true })
				if (outage || url.endsWith('/d1/state'))
					throw new TypeError('fetch failed')
				if (url.endsWith('/d2/state')) return Response.json({}, { status: 404 })
				if (url.endsWith('/d3/state'))
					return Response.json({ position: 99, assumed: true })
				if (url.endsWith('/d4/state')) return Response.json({ position: 101 })
				if (url.endsWith('/d5/state')) return Response.json({ position: null })
				if (url.endsWith('/d6/state'))
					return Response.json({ position: 42, source: 'last-applied' })
				if (url.endsWith('/d7/state')) return Response.json({ position: 44.5 })
				return Response.json({
					position: url.endsWith('/d0/state') ? 0 : 100,
					extra: 'ignored',
				})
			},
		) as typeof fetch
		for (const invalid of [
			[],
			['a', 'a'],
			['..'],
			Array.from({ length: 33 }, (_, i) => String(i)),
		])
			await expect(bond.getShadePositions(undefined, invalid)).rejects.toThrow()
		const ids = Array.from({ length: 19 }, (_, i) => 'd' + String(i))
		const batch = bond.getShadePositions(undefined, ids)
		await vi.advanceTimersByTimeAsync(5)
		const second = bond.getShadePositions(undefined, ['d0'])
		await vi.advanceTimersByTimeAsync(900)
		const { positions } = await batch
		expect(positions).toEqual(
			ids.map((deviceId, i) => ({
				deviceId,
				position: i === 0 ? 0 : i <= 8 ? null : 100,
			})),
		)
		expect(calls).toHaveLength(ids.length)
		expect(peak).toBe(2)
		expect(calls.map((c) => c.method)).toEqual(ids.map(() => 'GET'))
		expect(calls.map((c) => c.url)).toEqual(
			ids.map((id) => 'http://bridge.invalid/v2/devices/' + id + '/state'),
		)
		await vi.advanceTimersByTimeAsync(500)
		expect((await second).positions).toEqual([{ deviceId: 'd0', position: 0 }])
		expect(calls.at(-1)!.at).toBeGreaterThanOrEqual(calls[18]!.at + 520)
		const limited = bond.getShadePositions(undefined, ['limited', 'd1', 'd9'])
		await vi.advanceTimersByTimeAsync(600)
		expect((await limited).positions.map((row) => row.position)).toEqual([
			null,
			null,
			null,
		])
		expect(calls).toHaveLength(ids.length + 3)
		// A slow bridge consumes the scan budget. Keep completed rows and
		// start no further requests after expiry.
		await vi.advanceTimersByTimeAsync(500)
		latency = 350
		const slow = bond.getShadePositions(undefined, ids)
		await vi.advanceTimersByTimeAsync(2100)
		expect(
			(await slow).positions.slice(10).every((row) => row.position === null),
		).toBe(true)
		expect(calls).toHaveLength(ids.length + 13)
		latency = 20
		outage = true
		const failed = expect(
			bond.getShadePositions(undefined, ['d0', 'd1']),
		).rejects.toThrow()
		await vi.advanceTimersByTimeAsync(1000)
		await failed
		const count = calls.length
		await expect(bond.getShadePositions(undefined, ids)).rejects.toMatchObject({
			name: 'BondCircuitBreakerError',
		})
		expect(calls).toHaveLength(count)
	} finally {
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})

test('bond shade batches reach the fallback address and report a rejected token without a cooldown', async () => {
	const config = createConfig()
	const storage = await createHomeConnectorStorage(config)
	const bond = createBondAdapter({ config, state: createAppState(), storage })
	const previousFetch = globalThis.fetch
	try {
		await upsertDiscoveredBondBridges(storage, config.homeConnectorId, [
			{
				bridgeId: 'BONDTEST',
				bondid: 'BONDTEST',
				instanceName: 'Test',
				host: 'primary.invalid',
				port: 80,
				address: '192.0.2.1',
				model: null,
				fwVer: null,
				lastSeenAt: new Date().toISOString(),
				rawDiscovery: { address: '192.0.2.1' },
			},
		])
		await adoptBondBridge(storage, config.homeConnectorId, 'BONDTEST')
		await bond.setToken('BONDTEST', 'fixture')
		vi.useFakeTimers()
		const calls: Array<string> = []
		let rejectToken = false
		let primaryDown = true
		// The platform timeout signal does not follow fake timers.
		vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
			const controller = new AbortController()
			setTimeout(
				() => controller.abort(new DOMException('Timed out', 'TimeoutError')),
				ms,
			)
			return controller.signal
		})
		globalThis.fetch = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input)
				calls.push(url)
				if (
					primaryDown
						? url.startsWith('http://primary.invalid')
						: /\/bad\d\//.test(url)
				)
					return await new Promise<Response>((_, reject) => {
						init?.signal?.addEventListener('abort', () =>
							reject(init.signal!.reason),
						)
					})
				await new Promise((resolve) => setTimeout(resolve, 20))
				if (rejectToken)
					return Response.json({ message: 'unauthorized' }, { status: 401 })
				return Response.json({ position: 50 })
			},
		) as typeof fetch
		const ids = Array.from({ length: 19 }, (_, i) => 'd' + String(i))
		const batch = bond.getShadePositions(undefined, ids)
		await vi.advanceTimersByTimeAsync(3000)
		expect((await batch).positions).toEqual(
			ids.map((deviceId) => ({ deviceId, position: 50 })),
		)
		// The primary gets three tries in under a second, leaving the rest of
		// the budget to the fallback.
		expect(calls.filter((url) => url.includes('primary'))).toHaveLength(3)

		rejectToken = true
		calls.length = 0
		const rejected = expect(
			bond.getShadePositions(undefined, ids),
		).rejects.toThrow('Bond HTTP 401')
		await vi.advanceTimersByTimeAsync(3000)
		await rejected
		expect(calls.filter((url) => url.includes('192.0.2.1'))).toHaveLength(2)

		// Neither problem opened the bridge cooldown.
		rejectToken = false
		const next = bond.getShadePositions(undefined, ['d0'])
		await vi.advanceTimersByTimeAsync(3000)
		expect((await next).positions).toEqual([{ deviceId: 'd0', position: 50 }])

		// A read waits out a full slow scan ahead of it.
		const ahead = bond.getShadePositions(undefined, ids)
		const behind = bond.getShadePositions(undefined, ['d1'])
		await vi.advanceTimersByTimeAsync(6000)
		await ahead
		expect((await behind).positions).toEqual([{ deviceId: 'd1', position: 50 }])

		// Two devices that never answer do not hide the others, whatever the order.
		primaryDown = false
		calls.length = 0
		const mixed = bond.getShadePositions(undefined, [
			'bad1',
			'bad2',
			'd0',
			'd1',
		])
		await vi.advanceTimersByTimeAsync(3000)
		expect((await mixed).positions.map((row) => row.position)).toEqual([
			null,
			null,
			50,
			50,
		])
		expect(calls.every((url) => url.includes('primary'))).toBe(true)
	} finally {
		vi.restoreAllMocks()
		vi.useRealTimers()
		globalThis.fetch = previousFetch
		await storage.close()
	}
})
