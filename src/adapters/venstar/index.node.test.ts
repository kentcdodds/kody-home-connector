import { expect, test, vi } from 'vitest'
import { postVenstarSettings } from './client.ts'
import { installHomeConnectorMockServer } from '../../../mocks/test-server.ts'
import { loadHomeConnectorConfig } from '../../config.ts'
import { createAppState } from '../../state.ts'
import { createHomeConnectorStorage } from '../../storage/index.ts'
import { upsertVenstarThermostat } from './repository.ts'
import { createVenstarAdapter } from './index.ts'

function createConfig() {
	process.env.MOCKS = 'true'
	process.env.HOME_CONNECTOR_ID = 'default'
	process.env.HOME_CONNECTOR_SHARED_SECRET =
		'home-connector-secret-home-connector-secret'
	process.env.WORKER_BASE_URL = 'http://localhost:3742'
	process.env.HOME_CONNECTOR_DB_PATH = ':memory:'
	process.env.VENSTAR_SCAN_CIDRS = '192.168.10.40/32,192.168.10.41/32'
	return loadHomeConnectorConfig()
}

async function createVenstarFixture() {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	await upsertVenstarThermostat({
		storage,
		connectorId: config.homeConnectorId,
		name: 'Hallway',
		ip: '192.168.10.40',
	})
	await upsertVenstarThermostat({
		storage,
		connectorId: config.homeConnectorId,
		name: 'Office',
		ip: '192.168.10.41',
	})
	return {
		config,
		state,
		storage,
		venstar: createVenstarAdapter({
			config,
			state,
			storage,
		}),
	}
}

installHomeConnectorMockServer()

test('venstar list returns managed thermostats with status', async () => {
	const { storage, venstar } = await createVenstarFixture()
	try {
		const result = await venstar.listThermostatsWithStatus()

		expect(result).toHaveLength(2)
		expect(result[0]?.summary?.spacetemp).toBeDefined()
	} finally {
		await storage.close()
	}
})

test('venstar control validates auto mode setpoints', async () => {
	const { storage, venstar } = await createVenstarFixture()
	try {
		await expect(
			venstar.controlThermostat({
				thermostat: 'Hallway',
				mode: 3,
				heattemp: 70,
				cooltemp: 71,
			}),
		).rejects.toThrow('Auto mode requires cooltemp')
	} finally {
		await storage.close()
	}
})

test('venstar settings updates complete in mock mode', async () => {
	const { storage, venstar } = await createVenstarFixture()
	try {
		const result = await venstar.setSettings({
			thermostat: 'Office',
			away: 1,
			schedule: 0,
			tempunits: 1,
		})

		expect(result.response.success).toBe(true)
	} finally {
		await storage.close()
	}
})

test('venstar scan discovers thermostats and records diagnostics', async () => {
	const { state, storage, venstar } = await createVenstarFixture()
	try {
		const result = await venstar.scan()

		expect(result).toHaveLength(2)
		expect(result[0]).toMatchObject({
			name: 'Hallway',
			ip: '192.168.10.40',
		})
		expect(await venstar.getStatus()).toMatchObject({
			discovered: [],
			diagnostics: expect.objectContaining({
				protocol: 'subnet',
			}),
		})
		expect(state.venstarDiscoveredThermostats).toHaveLength(2)
	} finally {
		await storage.close()
	}
})

test('venstar humidity uses only the documented form keys and preserves zero', async () => {
	const post = vi
		.spyOn(globalThis, 'fetch')
		.mockImplementation(async () => Response.json({ success: true }))
	try {
		const thermostat = { ip: 'thermostat.invalid' }
		await postVenstarSettings(thermostat, {
			humidify: 0,
			dehumidify: 99,
			schedule: 0,
		})
		await postVenstarSettings(thermostat, { humidify: 60 })
		await postVenstarSettings(thermostat, { dehumidify: 25 })
		expect(post).toHaveBeenCalledTimes(3)
		expect(
			post.mock.calls.map(([url, options]) => {
				expect(url).toBe('http://thermostat.invalid/settings')
				expect(options?.method).toBe('POST')
				expect(new Headers(options?.headers).get('content-type')).toBe(
					'application/x-www-form-urlencoded',
				)
				return Array.from(
					new URLSearchParams(String(options?.body)).entries(),
				).sort()
			}),
		).toEqual([
			[
				['dehum_setpoint', '99'],
				['hum_setpoint', '0'],
				['schedule', '0'],
			],
			[['hum_setpoint', '60']],
			[['dehum_setpoint', '25']],
		])
	} finally {
		post.mockRestore()
	}
})

test('venstar humidity rejects out-of-range or noninteger values before posting', async () => {
	const post = vi
		.spyOn(globalThis, 'fetch')
		.mockImplementation(async () => Response.json({ success: true }))
	try {
		for (const payload of [
			{ humidify: -1 },
			{ humidify: 61 },
			{ humidify: 20.5 },
			{ dehumidify: 24 },
			{ dehumidify: 100 },
			{ dehumidify: NaN },
		]) {
			await expect(
				postVenstarSettings({ ip: 'thermostat.invalid' }, payload),
			).rejects.toThrow(RangeError)
		}
		expect(post).not.toHaveBeenCalled()
	} finally {
		post.mockRestore()
	}
})

test('venstar humidity updates independent targets without changing measured humidity', async () => {
	const { storage, venstar } = await createVenstarFixture()
	try {
		const before = await venstar.getInfo('Office')
		const sensor = await venstar.getSensors('Office')
		await venstar.setSettings({ thermostat: 'Office', humidify: 32 })
		await venstar.setSettings({ thermostat: 'Office', dehumidify: 64 })
		const after = await venstar.getInfo('Office')
		expect(after.info).toMatchObject({
			hum_setpoint: 32,
			dehum_setpoint: 64,
			humidity: before.info.humidity,
		})
		expect((await venstar.getSensors('Office')).sensors).toEqual(sensor.sensors)
	} finally {
		await storage.close()
	}
})
