import { expect, test } from 'vitest'
import { installHomeConnectorMockServer } from '../../../mocks/test-server.ts'
import { loadHomeConnectorConfig } from '../../config.ts'
import { createAppState } from '../../state.ts'
import { createHomeConnectorStorage } from '../../storage/index.ts'
import { createLutronAdapter } from './index.ts'
import { loadLutronInventory, LutronInvalidZoneIdError } from './leap-client.ts'
import { mockLutronProcessors } from './fixtures.ts'

function createConfig() {
	process.env.MOCKS = 'true'
	process.env.HOME_CONNECTOR_ID = 'default'
	process.env.HOME_CONNECTOR_SHARED_SECRET =
		'home-connector-secret-home-connector-secret'
	process.env.WORKER_BASE_URL = 'http://localhost:3742'
	process.env.LUTRON_DISCOVERY_URL = 'http://lutron.mock.local/discovery'
	process.env.VENSTAR_SCAN_CIDRS = '192.168.10.40/32'
	process.env.HOME_CONNECTOR_DB_PATH = ':memory:'
	return loadHomeConnectorConfig()
}

installHomeConnectorMockServer()

test('lutron scan persists discovered processors and diagnostics', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const lutron = createLutronAdapter({
		config,
		state,
		storage,
	})

	try {
		const processors = await lutron.scan()
		const status = await lutron.getStatus()

		expect(processors.length).toBeGreaterThan(0)
		expect(status.processors.length).toBe(processors.length)
		expect(status.diagnostics).not.toBeNull()
	} finally {
		await storage.close()
	}
})

test('lutron inventory and commands work in mock mode with stored credentials', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const lutron = createLutronAdapter({
		config,
		state,
		storage,
	})

	try {
		const processors = await lutron.scan()
		const processorId = processors[0]!.processorId
		await lutron.setCredentials(
			processorId,
			'mock-lutron-user',
			'mock-lutron-pass',
		)

		await lutron.authenticate(processorId)
		const inventory = await lutron.getInventory(processorId)
		expect(inventory.processor.hasStoredCredentials).toBe(true)
		expect(inventory.processor).not.toHaveProperty('username')
		expect(inventory.processor).not.toHaveProperty('password')
		const liveButton = inventory.buttons.find(
			(button) => button.label === 'Live',
		)
		const practicalZone = inventory.zones.find(
			(zone) => zone.name === 'Practical Outlets',
		)

		expect(inventory.areas.length).toBeGreaterThan(0)
		expect(inventory.zones.length).toBeGreaterThan(0)
		const first = inventory.zones[0]!
		const scoped = await lutron.getInventory(processorId, [first.zoneId])
		expect(scoped.zones).toEqual([first])
		expect(scoped.sceneButtons).toEqual([])
		expect(inventory.buttons.length).toBeGreaterThan(0)
		expect(liveButton).toBeDefined()
		expect(practicalZone).toBeDefined()

		const buttonResult = await lutron.pressButton(
			processorId,
			liveButton!.buttonId,
		)
		expect(buttonResult.ok).toBe(true)

		const zoneResult = await lutron.setZoneLevel(
			processorId,
			practicalZone!.zoneId,
			0,
		)
		expect(zoneResult.ok).toBe(true)

		const spectrumZone = inventory.zones.find(
			(zone) => zone.controlType === 'SpectrumTune',
		)
		expect(spectrumZone).toBeDefined()
		const spectrumResult = await lutron.setZoneLevel(
			processorId,
			`/zone/${spectrumZone!.zoneId}`,
			42,
		)
		expect(spectrumResult.ok).toBe(true)
		expect(spectrumResult.zoneId).toBe(spectrumZone!.zoneId)

		const authenticatedBeforeInvalidZone =
			await lutron.authenticate(processorId)
		await expect(
			lutron.setZoneColor(processorId, '/button/337', {
				hue: 120,
				saturation: 50,
			}),
		).rejects.toBeInstanceOf(LutronInvalidZoneIdError)
		const statusAfterInvalidZone = (await lutron.getStatus()).processors.find(
			(processor) => processor.processorId === processorId,
		)
		expect(statusAfterInvalidZone?.lastAuthenticatedAt).toBe(
			authenticatedBeforeInvalidZone.lastAuthenticatedAt,
		)
		expect(statusAfterInvalidZone?.lastAuthError).toBeNull()

		const updatedInventory = await lutron.getInventory(processorId)
		const updatedZone = updatedInventory.zones.find(
			(zone) => zone.zoneId === practicalZone!.zoneId,
		)
		const updatedSpectrum = updatedInventory.zones.find(
			(zone) => zone.zoneId === spectrumZone!.zoneId,
		)
		expect(updatedZone?.status?.switchedLevel).toBe('Off')
		expect(updatedSpectrum?.status?.level).toBe(42)
	} finally {
		await storage.close()
	}
})

test('live Lutron inventory omits stored credentials from its public processor', async () => {
	const processor = {
		...mockLutronProcessors[0]!,
		username: 'live-lutron-user',
		password: 'live-lutron-password',
	}
	const inventory = await loadLutronInventory({
		processor,
		credentials: {
			username: processor.username,
			password: processor.password,
		},
		createClient: async () => ({
			login: async () => {},
			read: async (url) =>
				url === '/area/rootarea'
					? {
							Header: { StatusCode: '200 OK' },
							Body: {
								Area: { href: '/area/1', Name: 'Home' },
							},
						}
					: { Header: { StatusCode: '204 No Content' } },
			create: async () => ({
				Header: { StatusCode: '204 No Content' },
			}),
			close: async () => {},
		}),
	})

	expect(inventory.processor.hasStoredCredentials).toBe(true)
	expect(inventory.processor).not.toHaveProperty('username')
	expect(inventory.processor).not.toHaveProperty('password')
	expect(JSON.stringify(inventory)).not.toContain('live-lutron-user')
	expect(JSON.stringify(inventory)).not.toContain('live-lutron-password')
})
