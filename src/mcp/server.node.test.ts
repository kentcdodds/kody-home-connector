import { expect, test } from 'vitest'
import { installHomeConnectorMockServer } from '../../mocks/test-server.ts'
import { createAccessNetworksUnleashedAdapter } from '../adapters/access-networks-unleashed/index.ts'
import { type AccessNetworksUnleashedClient } from '../adapters/access-networks-unleashed/types.ts'
import { createAraknisSwitchAdapter } from '../adapters/araknis-switch/index.ts'
import { createBondAdapter } from '../adapters/bond/index.ts'
import { createIslandRouterApiAdapter } from '../adapters/island-router-api/index.ts'
import { renderIslandRouterCommand } from '../adapters/island-router/command-catalog.ts'
import { type IslandRouterCommandRequest } from '../adapters/island-router/types.ts'
import { createIslandRouterAdapter } from '../adapters/island-router/index.ts'
import { createJellyfishAdapter } from '../adapters/jellyfish/index.ts'
import { createKasaAdapter } from '../adapters/kasa/index.ts'
import { createNasContainerAdapter } from '../adapters/nas-container/index.ts'
import { createPhoneAdapter } from '../adapters/phone/index.ts'
import { createPjlinkAdapter } from '../adapters/pjlink/index.ts'
import { createSonyBlurayAdapter } from '../adapters/sony-bluray/index.ts'
import { resetMockPjlinkState } from '../adapters/pjlink/mock-driver.ts'
import { createLutronAdapter } from '../adapters/lutron/index.ts'
import { createSonosAdapter } from '../adapters/sonos/index.ts'
import { createSamsungTvAdapter } from '../adapters/samsung-tv/index.ts'
import { createVenstarAdapter } from '../adapters/venstar/index.ts'
import { upsertVenstarThermostat } from '../adapters/venstar/repository.ts'
import { loadHomeConnectorConfig } from '../config.ts'
import { createHomeConnectorLogger } from '../logging/index.ts'
import { createHomeConnectorMcpServer } from './server.ts'
import { createAppState } from '../state.ts'
import { createHomeConnectorStorage } from '../storage/index.ts'

const silentConsole = {
	debug() {},
	info() {},
	warn() {},
	error() {},
}

function createConfig() {
	resetMockPjlinkState()
	process.env.MOCKS = 'true'
	process.env.HOME_CONNECTOR_ID = 'default'
	process.env.HOME_CONNECTOR_SHARED_SECRET =
		'home-connector-secret-home-connector-secret'
	process.env.WORKER_BASE_URL = 'http://localhost:3742'
	process.env.LUTRON_DISCOVERY_URL = 'http://lutron.mock.local/discovery'
	process.env.SONOS_DISCOVERY_URL = 'http://sonos.mock.local/discovery'
	process.env.SAMSUNG_TV_DISCOVERY_URL =
		'http://samsung-tv.mock.local/discovery'
	process.env.BOND_DISCOVERY_URL = 'http://bond.mock.local/discovery'
	process.env.JELLYFISH_DISCOVERY_URL = 'http://jellyfish.mock.local/discovery'
	process.env.ROKU_DISCOVERY_URL = 'http://roku.mock.local/discovery'
	process.env.VENSTAR_SCAN_CIDRS = '192.168.10.40/32,192.168.10.41/32'
	process.env.HOME_CONNECTOR_DB_PATH = ':memory:'
	process.env.ISLAND_ROUTER_HOST = 'router.local'
	process.env.ISLAND_ROUTER_PORT = '22'
	process.env.ISLAND_ROUTER_USERNAME = 'user'
	process.env.ISLAND_ROUTER_PRIVATE_KEY_PATH = '/keys/id_ed25519'
	process.env.ISLAND_ROUTER_HOST_FINGERPRINT =
		'SHA256:abcDEF1234567890abcDEF1234567890abcDEF12'
	process.env.ISLAND_ROUTER_COMMAND_TIMEOUT_MS = '5000'
	process.env.ISLAND_ROUTER_API_BASE_URL = 'https://my.islandrouter.com/'
	process.env.ISLAND_ROUTER_API_REQUEST_TIMEOUT_MS = '5000'
	process.env.ACCESS_NETWORKS_UNLEASHED_SCAN_CIDRS = '192.168.10.88/32'
	process.env.KASA_SCAN_CIDRS = '192.168.10.99/32'
	process.env.PJLINK_SCAN_CIDRS = '192.168.0.128/32'
	process.env.ARAKNIS_SWITCH_BASE_URL = 'https://192.168.0.50'
	process.env.ARAKNIS_SWITCH_ALLOW_INSECURE_TLS = 'true'
	return loadHomeConnectorConfig()
}

function createIslandRouterRunner() {
	const createResult = (
		request: IslandRouterCommandRequest,
		commandLines: Array<string>,
		stdout: string,
	) => ({
		id: request.id,
		commandLines: ['terminal length 0', ...commandLines],
		stdout,
		stderr: '',
		exitCode: 0,
		signal: null,
		timedOut: false,
		durationMs: 10,
	})

	return async (request: IslandRouterCommandRequest) => {
		switch (request.id) {
			case 'show version':
				return createResult(
					request,
					['show version'],
					[
						'Model: Island Pro',
						'Serial Number: IR-12345',
						'Firmware Version: 2.3.2',
					].join('\n'),
				)
			case 'show clock':
				return createResult(request, ['show clock'], '2026-05-02 15:55:00 PDT')
			case 'show interface summary':
				return createResult(
					request,
					['show interface summary'],
					[
						'Interface  Link   Speed  Duplex  Description',
						'---------  -----  -----  ------  -----------',
						'en0        up     1G     full    LAN uplink',
					].join('\n'),
				)
			case 'show ip neighbors':
				return createResult(
					request,
					['show ip neighbors'],
					[
						'IP Address    MAC Address        Interface  State',
						'------------  -----------------  ---------  ---------',
						'192.168.0.52  00:11:22:33:44:55  en0        reachable',
					].join('\n'),
				)
			case 'show ip sockets':
				return createResult(
					request,
					['show ip sockets'],
					[
						'Protocol  Local Address        Foreign Address       State',
						'--------  -------------------  --------------------  -----------',
						'tcp       192.168.0.1:22      192.168.0.20:51514   established',
					].join('\n'),
				)
			case 'show stats':
				return createResult(
					request,
					['show stats'],
					[
						'Uptime: 4 days 03 hours',
						'CPU Usage: 17%',
						'Memory Usage: 41%',
						'Interface  RX Bytes  TX Bytes  RX Packets  TX Packets  RX Errors  TX Errors  Utilization',
						'---------  --------  --------  ----------  ----------  ---------  ---------  -----------',
						'en0        1200000   2400000   1000        1500        0          1          37%',
					].join('\n'),
				)
			case 'show interface':
				return createResult(
					request,
					['show interface ' + String(request.params?.['interfaceName'])],
					[
						'Interface: ' + String(request.params?.['interfaceName']),
						'Link State: up',
						'Speed: 1G',
					].join('\n'),
				)
			case 'show ip interface':
				return createResult(
					request,
					['show ip interface ' + String(request.params?.['interfaceName'])],
					[
						'Interface: ' + String(request.params?.['interfaceName']),
						'Address: 192.168.0.1/24',
					].join('\n'),
				)
			case 'show log':
				return createResult(
					request,
					['show log'],
					[
						'2026/05/04-13:17:57.956 5 pe-dhcp: renewed lease for 192.168.0.52',
						'2026/05/04-13:17:58.001 4 pe-link: en1 carrier down',
					].join('\n'),
				)
			case 'show running-config':
				return createResult(
					request,
					['show running-config'],
					[
						'ip dns mode recursive',
						'ip dns server 1.1.1.1',
						'interface en0',
						'ip address 192.168.0.1/24',
					].join('\n'),
				)
			case 'show running-config differences':
				return createResult(
					request,
					['show running-config differences'],
					'No differences found.',
				)
			case 'show ip dhcp-reservations':
				return createResult(
					request,
					['show ip dhcp-reservations'],
					[
						'IP Address    MAC Address        Host Name  Interface',
						'------------  -----------------  ---------  ---------',
						'192.168.0.52  00:11:22:33:44:55  nas-box    en0',
					].join('\n'),
				)
			case 'show ip routes':
				return createResult(
					request,
					['show ip routes'],
					[
						'Destination      Gateway       Interface  Protocol  Metric',
						'---------------  ------------  ---------  --------  ------',
						'default          203.0.113.1   en1        static    1',
					].join('\n'),
				)
			case 'show ip recommendations':
				return createResult(
					request,
					['show ip recommendations'],
					'No IP recommendations at this time.',
				)
			case 'clear dhcp-client':
				return createResult(
					request,
					['clear dhcp-client'],
					'DHCP client renewal requested.',
				)
			case 'clear log':
				return createResult(request, ['clear log'], 'Log buffer cleared.')
			case 'write memory':
				return createResult(
					request,
					['write memory'],
					'Running configuration saved.',
				)
			case 'ip dhcp-reserve':
			case 'no ip dhcp-reserve':
			case 'interface ip autoconfig':
			case 'interface description':
			case 'no interface description':
			case 'syslog server':
			case 'no syslog server':
			case 'ip port-forward':
			case 'show startup-config':
			case 'show interface transceivers':
			case 'show syslog':
			case 'show ntp':
			case 'show users':
			case 'show vpns':
			case 'show hardware':
			case 'show free-space':
			case 'show packages':
			case 'show dumps':
			case 'show public-key':
			case 'show ssh-client-keys':
			case 'show config authorized-keys':
			case 'show config known-hosts':
			case 'ping':
				return createResult(
					request,
					renderIslandRouterCommand({
						id: request.id,
						params: request.params,
					}).commandLines,
					`${request.id} output`,
				)
		}
	}
}

function createFakeAccessNetworksUnleashedClient() {
	const calls: Array<{
		action: string
		comp: string
		xmlBody: string
		updater?: string
	}> = []
	const client: AccessNetworksUnleashedClient = {
		async request(input) {
			calls.push({
				action: input.action,
				comp: input.comp,
				xmlBody: input.xmlBody,
				updater: input.updater,
			})
			const xml =
				'<ajax-response><system name="Access Networks Unleashed" version="200.15.6.212"/></ajax-response>'
			return {
				action: input.action,
				comp: input.comp,
				updater: input.updater ?? 'fake-updater',
				xml,
				parsed: {
					'ajax-response': {
						system: {
							'@name': 'Access Networks Unleashed',
							'@version': '200.15.6.212',
						},
					},
				},
			}
		},
	}
	return { client, calls }
}

function createAccessNetworksUnleashedFixture(input: {
	config: ReturnType<typeof loadHomeConnectorConfig>
	state: ReturnType<typeof createAppState>
	storage: Awaited<ReturnType<typeof createHomeConnectorStorage>>
}) {
	const fakeClient = createFakeAccessNetworksUnleashedClient()
	const scannedControllers = [
		{
			controllerId: 'unleashed-1',
			name: 'Access Networks Unleashed',
			host: '192.168.10.88',
			loginUrl: 'https://192.168.10.88/admin/wsg/login.jsp',
			lastSeenAt: '2026-05-03T19:00:00.000Z',
			rawDiscovery: {
				probeUrl: 'https://192.168.10.88/',
			},
		},
	]
	const accessNetworksUnleashed = createAccessNetworksUnleashedAdapter({
		config: input.config,
		state: input.state,
		storage: input.storage,
		clientFactory: () => fakeClient.client,
		scanControllers: async () => ({
			controllers: scannedControllers,
			diagnostics: {
				protocol: 'subnet',
				discoveryUrl: input.config.accessNetworksUnleashedScanCidrs.join(', '),
				scannedAt: '2026-05-03T19:00:00.000Z',
				probes: [
					{
						host: '192.168.10.88',
						url: 'https://192.168.10.88/',
						matched: true,
						status: 302,
						location: '/admin/wsg/login.jsp',
						matchReason: 'redirect',
						error: null,
						bodySnippet: null,
					},
				],
				subnetProbe: {
					cidrs: input.config.accessNetworksUnleashedScanCidrs,
					hostsProbed: 1,
					controllerMatches: 1,
				},
			},
		}),
	})
	return {
		accessNetworksUnleashed,
		fakeClient,
	}
}

installHomeConnectorMockServer()

test('mcp server exposes Samsung tools and executes samsung_list_devices', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const logger = createHomeConnectorLogger({
		config,
		storage,
		console: silentConsole,
	})
	logger.info('test.event', 'Test log entry', {
		token: 'super-secret',
	})
	await upsertVenstarThermostat({
		storage,
		connectorId: config.homeConnectorId,
		name: 'Hallway',
		ip: '192.168.10.40',
	})
	const samsungTv = createSamsungTvAdapter({
		config,
		state,
		storage,
	})
	const lutron = createLutronAdapter({
		config,
		state,
		storage,
	})
	const sonos = createSonosAdapter({
		config,
		state,
		storage,
	})
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const islandRouter = createIslandRouterAdapter({
		config,
		commandRunner: createIslandRouterRunner(),
	})
	const jellyfish = createJellyfishAdapter({
		config,
		state,
		storage,
	})
	const venstar = createVenstarAdapter({ config, state, storage })
	let kasaRelayState = 1
	const kasa = createKasaAdapter({
		config,
		state,
		storage,
		scanPlugs: async () => ({
			plugs: [
				{
					plugId: 'kasa-plug-1',
					alias: 'Water recirculating pump',
					host: '192.168.10.99',
					port: 80,
					model: 'EP25',
					mac: 'aabbccddeeff',
					deviceId: 'kasa-plug-1',
					relayState: 'off',
					rawSysinfo: {
						alias: 'Water recirculating pump',
						model: 'EP25',
						device_id: 'kasa-plug-1',
						relay_state: 0,
					},
					rawDiscovery: { server: 'SHIP 2.0' },
					lastSeenAt: '2026-06-24T17:52:00.000Z',
				},
			],
			diagnostics: {
				protocol: 'klap',
				discoveryUrl: '192.168.10.99/32',
				scannedAt: '2026-06-24T17:52:00.000Z',
				udpPorts: [9999, 20002],
				probes: [
					{
						host: '192.168.10.99',
						port: 80,
						source: 'subnet',
						matched: true,
						alias: 'Water recirculating pump',
						plugId: 'kasa-plug-1',
						status: 200,
						server: 'SHIP 2.0',
						error: null,
					},
				],
				subnetProbe: {
					cidrs: ['192.168.10.99/32'],
					hostsProbed: 1,
					shipMatches: 1,
					authenticatedMatches: 1,
				},
				credentialStatus: 'present',
			},
		}),
		clientFactory: () => ({
			async getSysInfo() {
				return {
					alias: 'Water recirculating pump',
					model: 'EP25',
					device_id: 'kasa-plug-1',
					relay_state: kasaRelayState,
				}
			},
			async setRelayState(state) {
				kasaRelayState = state ? 1 : 0
				return { system: { set_relay_state: { err_code: 0 } } }
			},
		}),
	})
	const { accessNetworksUnleashed, fakeClient: fakeAccessNetworksUnleashed } =
		createAccessNetworksUnleashedFixture({
			config,
			state,
			storage,
		})
	await samsungTv.scan()
	await lutron.scan()
	await sonos.scan()
	await bond.scan()
	await accessNetworksUnleashed.scan()
	const accessNetworksController = (
		await accessNetworksUnleashed.listControllers()
	)[0]?.controllerId
	if (!accessNetworksController) {
		throw new Error(
			'Expected a discovered Access Networks Unleashed controller',
		)
	}
	await accessNetworksUnleashed.adoptController({
		controllerId: accessNetworksController,
	})
	await accessNetworksUnleashed.setCredentials({
		controllerId: accessNetworksController,
		username: 'admin',
		password: 'password',
	})
	const islandRouterApi = createIslandRouterApiAdapter({
		config,
		storage,
		fetchImpl: async () => new Response('{}'),
	})
	const mcp = createHomeConnectorMcpServer({
		config,
		state,
		logger,
		samsungTv,
		lutron,
		sonos,
		bond,
		islandRouter,
		islandRouterApi,
		jellyfish,
		venstar,
		accessNetworksUnleashed,
		araknisSwitch: createAraknisSwitchAdapter({ config, storage }),
		kasa,
		phone: createPhoneAdapter({ config }),
		pjlink: createPjlinkAdapter({ config, state, storage }),
		bluray: createSonyBlurayAdapter({ config, storage }),
		nasContainer: createNasContainerAdapter({ config }),
	})

	try {
		const saved = { payload: JSON.stringify({ action: 'list' }) }
		expect((await mcp.callTool('sonos_announcements', saved)).isError).toBe(
			true,
		)
		const registry = mcp.createToolRegistry()
		expect(
			(
				await registry.call('sonos_announcements', saved, {
					source: 'mcp-http',
					clientId: 'https://other.invalid',
				})
			).isError,
		).toBe(true)
		expect(
			(
				await registry.call('sonos_announcements', saved, {
					source: 'mcp-http',
					clientId: 'https://kody.codes/oauth/client-metadata.json',
				})
			).structuredContent,
		).toMatchObject({ state: 'ok', items: [] })
		const tools = mcp.listTools()
		const metadataTool = tools.find(
			(tool) => tool.name === 'home_connector_get_metadata',
		)
		expect(metadataTool?.annotations?.['readOnlyHint']).toBe(true)
		const metadataResult = await mcp.callTool('home_connector_get_metadata')
		expect(metadataResult.content[0]?.type).toBe('text')
		expect(metadataResult.structuredContent).toMatchObject({
			service: 'home-connector',
			connectorId: config.homeConnectorId,
		})

		const logsTool = tools.find(
			(tool) => tool.name === 'home_connector_list_logs',
		)
		expect(logsTool?.annotations?.['readOnlyHint']).toBe(true)
		const logsResult = await mcp.callTool('home_connector_list_logs', {
			query: 'Test log',
		})
		expect(logsResult.content[0]?.type).toBe('text')
		expect(logsResult.structuredContent).toMatchObject({
			retentionDays: 8,
			logs: [
				{
					event: 'test.event',
					message: 'Test log entry',
					metadata: {
						token: '[redacted]',
					},
				},
			],
		})
		const invalidLogsArgs = await mcp.callTool('home_connector_list_logs', {
			since: 'yesterday',
		})
		expect(invalidLogsArgs.isError).toBe(true)
		expect(invalidLogsArgs.structuredContent).toMatchObject({
			error: {
				code: 'invalid_tool_arguments',
				message: expect.stringContaining('Invalid ISO datetime'),
			},
		})
		const accessNetworksScanTool = tools.find(
			(tool) => tool.name === 'access_networks_unleashed_scan_controllers',
		)
		expect(accessNetworksScanTool).toBeDefined()
		expect(
			accessNetworksScanTool?.annotations?.['readOnlyHint'],
		).toBeUndefined()
		const bondAuthGuide = await mcp.callTool('bond_authentication_guide')
		expect(bondAuthGuide.content[0]?.type).toBe('text')
		expect(bondAuthGuide.structuredContent).toMatchObject({
			adminPort: 4040,
			statusPath: '/bond/status',
			setupPath: '/bond/setup',
			bondLocalApiDocsUrl: 'https://docs-local.appbond.com/',
		})
		expect(tools.some((tool) => tool.name === 'court_start_roku')).toBe(true)
		expect(tools.some((tool) => tool.name === 'audiobook_import_aaxc')).toBe(
			true,
		)
		expect(tools.some((tool) => tool.name === 'audiobook_library_path')).toBe(
			true,
		)
		expect(tools.some((tool) => tool.name === 'audiobook_exists')).toBe(true)
		expect(
			tools.some((tool) => tool.name === 'audiobook_library_filename'),
		).toBe(true)
		expect(tools.some((tool) => tool.name === 'globalcache_send_ir')).toBe(true)
		expect(tools.some((tool) => tool.name === 'pjlink_power_off')).toBe(true)
		expect(tools.some((tool) => tool.name === 'pjlink_adopt_projector')).toBe(
			true,
		)
		expect(tools.some((tool) => tool.name === 'bluray_status')).toBe(true)
		expect(tools.some((tool) => tool.name === 'bluray_play')).toBe(true)
		expect(tools.some((tool) => tool.name === 'court_start_bluray')).toBe(true)
		const blurayStatus = await mcp.callTool('bluray_status')
		expect(blurayStatus).not.toMatchObject({ isError: true })
		expect(blurayStatus.structuredContent).toMatchObject({
			connected: false,
			reasonCode: 'not_configured',
			avPath: { hdmiSwitchInput: 2 },
			rejectedSonyCamera: { host: '192.168.0.115' },
		})
		const courtStatus = await mcp.callTool('court_get_status')
		expect(courtStatus.content[0]?.type).toBe('text')
		expect(courtStatus.structuredContent).toMatchObject({
			hdmiInputs: {
				1: 'proven',
				2: 'proven',
			},
			projector: {
				preferredTransport: 'pjlink',
				lanDarkAfterFullOff: true,
			},
			rokuPower: {
				reliableHardOff: false,
			},
		})
		const adopted = await mcp.callTool('pjlink_adopt_projector', {
			host: '192.168.0.128',
			macAddress: '00:50:41:B2:FD:09',
			name: 'Court Optoma ZK810TST',
		})
		expect(adopted.structuredContent).toMatchObject({
			projector: {
				projectorId: 'pjlink-005041b2fd09',
				adopted: true,
			},
		})
		const pjlinkOff = await mcp.callTool('pjlink_power_off', {
			projectorId: 'pjlink-005041b2fd09',
		})
		expect(pjlinkOff.structuredContent).toMatchObject({
			power: 'standby',
			command: 'off',
		})
		const lutronCredentialsTool = tools.find(
			(tool) => tool.name === 'lutron_set_credentials',
		)
		expect(lutronCredentialsTool).toBeDefined()
		if (!lutronCredentialsTool) {
			throw new Error('Expected lutron_set_credentials tool to be defined')
		}
		const lutronCredentialProperties = (
			lutronCredentialsTool.inputSchema as {
				properties?: Record<string, Record<string, unknown>>
			}
		).properties
		expect(lutronCredentialProperties?.username?.['x-kody-secret']).toBe(true)
		expect(lutronCredentialProperties?.password?.['x-kody-secret']).toBe(true)
		const accessNetworksCredentialsTool = tools.find(
			(tool) => tool.name === 'access_networks_unleashed_set_credentials',
		)
		if (!accessNetworksCredentialsTool) {
			throw new Error(
				'Expected access_networks_unleashed_set_credentials tool to be defined',
			)
		}
		const accessNetworksCredentialProperties = (
			accessNetworksCredentialsTool.inputSchema as {
				properties?: Record<string, Record<string, unknown>>
			}
		).properties
		expect(
			accessNetworksCredentialProperties?.username?.['x-kody-secret'],
		).toBe(true)
		expect(
			accessNetworksCredentialProperties?.password?.['x-kody-secret'],
		).toBe(true)
		const kasaCredentialsTool = tools.find(
			(tool) => tool.name === 'kasa_set_credentials',
		)
		if (!kasaCredentialsTool) {
			throw new Error('Expected kasa_set_credentials tool to be defined')
		}
		const kasaCredentialProperties = (
			kasaCredentialsTool.inputSchema as {
				properties?: Record<string, Record<string, unknown>>
			}
		).properties
		expect(kasaCredentialProperties?.username?.['x-kody-secret']).toBe(true)
		expect(kasaCredentialProperties?.password?.['x-kody-secret']).toBe(true)
		const kasaCredentials = await mcp.callTool('kasa_set_credentials', {
			username: 'kent@example.com',
			password: 'kasa-password',
		})
		expect(kasaCredentials.structuredContent).toMatchObject({
			status: {
				configured: true,
				hasStoredCredentials: true,
			},
		})
		const kasaScan = await mcp.callTool('kasa_scan_plugs')
		expect(kasaScan.structuredContent).toMatchObject({
			plugs: [
				expect.objectContaining({
					alias: 'Water recirculating pump',
					adopted: false,
				}),
			],
			diagnostics: expect.anything(),
		})
		const kasaAdopt = await mcp.callTool('kasa_adopt_plug', {
			alias: 'Water recirculating pump',
		})
		expect(kasaAdopt.structuredContent).toMatchObject({
			plug: {
				plugId: 'kasa-plug-1',
				adopted: true,
			},
		})
		const kasaStatus = await mcp.callTool('kasa_get_plug_status', {
			plugId: 'kasa-plug-1',
		})
		expect(kasaStatus.structuredContent).toMatchObject({
			relayState: 'on',
			plug: {
				plugId: 'kasa-plug-1',
			},
		})
		const missingKasaAlias = await mcp.callTool('kasa_get_plug_status', {
			alias: 'HRV for upstairs',
		})
		expect(missingKasaAlias.isError).toBe(true)
		expect(missingKasaAlias.structuredContent).toEqual({
			error: {
				code: 'kasa_plug_alias_not_found',
				message: 'Kasa plug alias "HRV for upstairs" was not found.',
				plugId: null,
				alias: 'HRV for upstairs',
			},
		})
		const kasaOffTool = tools.find((tool) => tool.name === 'kasa_turn_plug_off')
		expect(kasaOffTool?.annotations?.['destructiveHint']).toBe(true)
		const kasaTurnOff = await mcp.callTool('kasa_turn_plug_off', {
			plugId: 'kasa-plug-1',
		})
		expect(kasaTurnOff.structuredContent).toMatchObject({
			requestedRelayState: 'off',
		})
		const islandRouterApiPinTool = tools.find(
			(tool) => tool.name === 'island_router_api_set_pin',
		)
		if (!islandRouterApiPinTool) {
			throw new Error('Expected island_router_api_set_pin tool to be defined')
		}
		const islandRouterApiPinProperties = (
			islandRouterApiPinTool.inputSchema as {
				properties?: Record<string, Record<string, unknown>>
			}
		).properties
		expect(islandRouterApiPinProperties?.pin?.['x-kody-secret']).toBe(true)

		const result = await mcp.callTool('samsung_list_devices')
		expect(result.structuredContent).toMatchObject({
			devices: expect.any(Array),
		})

		const lutronProcessors = await mcp.callTool('lutron_list_processors')
		expect(lutronProcessors.structuredContent).toMatchObject({
			processors: expect.any(Array),
		})
		for (const zoneIds of [[], ['invalid'], Array(65).fill('1')]) {
			const invalid = await mcp.callTool('lutron_get_inventory', {
				processorId: 'fixture',
				zoneIds,
			})
			expect(invalid.isError).toBe(true)
			expect(invalid.structuredContent).toMatchObject({
				error: { code: 'invalid_tool_arguments' },
			})
		}
		const missingLutronProcessor = await mcp.callTool('lutron_get_inventory', {
			processorId: 'missing-processor',
		})
		expect(missingLutronProcessor.isError).toBe(true)
		expect(missingLutronProcessor.structuredContent).toEqual({
			error: {
				code: 'lutron_processor_not_found',
				message: 'Lutron processor "missing-processor" was not found.',
				processorId: 'missing-processor',
			},
		})

		const sonosPlayers = await mcp.callTool('sonos_list_players')
		expect(sonosPlayers.structuredContent).toMatchObject({
			players: expect.any(Array),
		})
		const sonosPlayerId = (
			sonosPlayers.structuredContent as {
				players: Array<{ playerId: string }>
			}
		).players[0]!.playerId
		expect(tools.some((tool) => tool.name === 'sonos_enqueue_uri')).toBe(true)
		expect(tools.some((tool) => tool.name === 'sonos_select_audio_input')).toBe(
			true,
		)
		expect(tools.some((tool) => tool.name === 'sonos_select_tv_input')).toBe(
			true,
		)
		expect(tools.some((tool) => tool.name === 'sonos_create_favorite')).toBe(
			true,
		)
		expect(tools.some((tool) => tool.name === 'sonos_delete_favorite')).toBe(
			true,
		)
		const sonosLineIn = await mcp.callTool('sonos_select_audio_input', {
			playerId: sonosPlayerId,
		})
		expect(sonosLineIn.structuredContent).toMatchObject({
			playerId: sonosPlayerId,
		})
		const sonosAfterLineIn = await mcp.callTool('sonos_get_player_status', {
			playerId: sonosPlayerId,
		})
		expect(sonosAfterLineIn.structuredContent).toMatchObject({
			currentUri: expect.stringContaining('x-rincon-stream:'),
		})
		const rokuScan = await mcp.callTool('roku_scan_devices')
		const rokuDeviceId = (
			rokuScan.structuredContent as {
				devices: Array<{ deviceId: string; name: string }>
			}
		).devices.find((device) => device.name === 'Living Room Roku')?.deviceId
		expect(rokuDeviceId).toBeTruthy()
		await mcp.callTool('roku_adopt_device', { deviceId: rokuDeviceId })
		const rokuIdle = await mcp.callTool('roku_get_media_player', {
			deviceId: rokuDeviceId,
		})
		expect(rokuIdle.isError).toBeFalsy()
		expect(rokuIdle.structuredContent).toMatchObject({
			deviceId: rokuDeviceId,
			state: 'close',
			activeApp: { id: '13842' },
		})
		const rokuYouTube = await mcp.callTool('roku_play_youtube', {
			deviceId: rokuDeviceId,
			url: 'https://youtu.be/_mAxik0v1A8?is=hhvkIitGxavHyTRe',
		})
		expect(rokuYouTube.isError).toBeFalsy()
		expect(rokuYouTube.structuredContent).toMatchObject({
			launched: true,
			videoId: '_mAxik0v1A8',
			appId: '837',
			verified: false,
			youtubeActive: true,
			playerState: 'play',
		})
		const rokuPlaying = await mcp.callTool('roku_get_media_player', {
			deviceId: rokuDeviceId,
		})
		expect(rokuPlaying.structuredContent).toMatchObject({
			state: 'play',
			plugin: { id: '837', name: 'YouTube' },
			positionMs: 12345,
			activeApp: { id: '837', name: 'YouTube' },
		})
		const sonosTv = await mcp.callTool('sonos_select_tv_input', {
			playerId: sonosPlayerId,
		})
		expect(sonosTv.structuredContent).toMatchObject({
			playerId: sonosPlayerId,
			uri: expect.stringMatching(/x-sonos-htastream:.*:spdif/),
		})
		const sonosAfterTv = await mcp.callTool('sonos_get_player_status', {
			playerId: sonosPlayerId,
		})
		expect(sonosAfterTv.structuredContent).toMatchObject({
			currentUri: expect.stringMatching(/x-sonos-htastream:.*:spdif/),
		})
		expect(
			(sonosAfterTv.structuredContent as { currentUri: string }).currentUri,
		).not.toBe(
			(sonosAfterLineIn.structuredContent as { currentUri: string }).currentUri,
		)
		const sonosEnqueueUri = await mcp.callTool('sonos_enqueue_uri', {
			playerId: sonosPlayerId,
			uri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M',
			clearQueue: true,
		})
		expect(sonosEnqueueUri.structuredContent).toMatchObject({
			result: {
				firstTrackNumberEnqueued: 1,
				numTracksAdded: 2,
			},
		})
		const sonosCreatedFavorite = await mcp.callTool('sonos_create_favorite', {
			playerId: sonosPlayerId,
			title: 'MCP Favorite',
			uri: 'x-sonosapi-radio:mock-station?sid=254&flags=32',
			description: 'Radio',
		})
		expect(sonosCreatedFavorite.structuredContent).toMatchObject({
			favorite: {
				title: 'MCP Favorite',
				uri: 'x-sonosapi-radio:mock-station?sid=254&flags=32',
			},
		})
		const sonosCreatedFavoriteId = (
			sonosCreatedFavorite.structuredContent as {
				favorite: { favoriteId: string }
			}
		).favorite.favoriteId
		const sonosDeletedFavorite = await mcp.callTool('sonos_delete_favorite', {
			playerId: sonosPlayerId,
			favoriteId: sonosCreatedFavoriteId,
		})
		expect(sonosDeletedFavorite.structuredContent).toMatchObject({
			favoriteId: sonosCreatedFavoriteId,
		})

		const jellyfishScan = await mcp.callTool('jellyfish_scan_controllers')
		expect(jellyfishScan.structuredContent).toMatchObject({
			controllers: expect.any(Array),
			diagnostics: expect.anything(),
		})
		const jellyfishZones = await mcp.callTool('jellyfish_list_zones')
		expect(jellyfishZones.structuredContent).toMatchObject({
			controller: {
				hostname: 'JellyFish-F348.local',
			},
			zones: [
				{
					name: 'Zone',
				},
			],
		})
		const jellyfishPatterns = await mcp.callTool('jellyfish_list_patterns')
		expect(jellyfishPatterns.structuredContent).toMatchObject({
			patterns: expect.arrayContaining([
				expect.objectContaining({
					path: 'Christmas/Christmas Tree',
				}),
			]),
		})
		const jellyfishPattern = await mcp.callTool('jellyfish_get_pattern', {
			patternPath: 'Colors/Blue',
		})
		expect(jellyfishPattern.structuredContent).toMatchObject({
			pattern: {
				path: 'Colors/Blue',
				data: {
					type: 'Color',
				},
			},
		})
		const jellyfishRunPattern = await mcp.callTool('jellyfish_run_pattern', {
			patternPath: 'Christmas/Christmas Tree',
		})
		expect(jellyfishRunPattern.structuredContent).toMatchObject({
			controller: {
				hostname: 'JellyFish-F348.local',
			},
			zoneNames: ['Zone'],
			runPattern: {
				file: 'Christmas/Christmas Tree',
				state: 1,
				zoneName: ['Zone'],
			},
		})
		const invalidJellyfishRunPattern = await mcp.callTool(
			'jellyfish_run_pattern',
			{
				zoneNames: ['Zone'],
				state: 'on',
			},
		)
		expect(invalidJellyfishRunPattern.isError).toBe(true)
		expect(invalidJellyfishRunPattern.structuredContent).toMatchObject({
			error: {
				code: 'invalid_tool_arguments',
				message: expect.stringContaining(
					'Provide exactly one of patternPath or patternData',
				),
			},
		})
		const jellyfishSetDailyTool = tools.find(
			(tool) => tool.name === 'jellyfish_set_daily_schedule',
		)
		expect(jellyfishSetDailyTool?.annotations?.['destructiveHint']).toBe(true)
		expect(jellyfishSetDailyTool?.description).toContain(
			'Replace the entire JellyFish Daily Schedule',
		)
		const jellyfishSetCalendarTool = tools.find(
			(tool) => tool.name === 'jellyfish_set_calendar_schedule',
		)
		expect(jellyfishSetCalendarTool?.annotations?.['destructiveHint']).toBe(
			true,
		)
		expect(jellyfishSetCalendarTool?.description).toContain(
			'Replace the entire JellyFish Calendar Schedule',
		)
		const jellyfishDailySchedule = await mcp.callTool(
			'jellyfish_get_daily_schedule',
		)
		expect(jellyfishDailySchedule.structuredContent).toMatchObject({
			scheduleType: 'daily',
			events: expect.arrayContaining([
				expect.objectContaining({
					label: 'Daily Accent',
				}),
			]),
		})
		const jellyfishUpdatedDailySchedule = await mcp.callTool(
			'jellyfish_set_daily_schedule',
			{
				events: [
					{
						label: 'Birthday celebration',
						days: ['S'],
						actions: [
							{
								type: 'RUN',
								startFrom: 'time',
								hour: 18,
								minute: 30,
								patternFile: 'Colors/Blue',
								zones: ['Zone'],
							},
						],
					},
				],
			},
		)
		expect(jellyfishUpdatedDailySchedule.structuredContent).toMatchObject({
			controller: {
				hostname: 'JellyFish-F348.local',
			},
			scheduleType: 'daily',
			availableZones: [
				{
					name: 'Zone',
				},
			],
			events: [
				{
					label: 'Birthday celebration',
					days: ['S'],
				},
			],
		})
		const jellyfishCalendarSchedule = await mcp.callTool(
			'jellyfish_get_calendar_schedule',
		)
		expect(jellyfishCalendarSchedule.structuredContent).toMatchObject({
			scheduleType: 'calendar',
			events: expect.arrayContaining([
				expect.objectContaining({
					days: ['20260628'],
				}),
			]),
		})
		const jellyfishUpdatedCalendarSchedule = await mcp.callTool(
			'jellyfish_set_calendar_schedule',
			{
				events: [
					{
						label: 'Brooke birthday',
						days: ['20260628'],
						actions: [
							{
								type: 'RUN',
								startFrom: 'sunset',
								hour: 0,
								minute: -5,
								patternFile: 'Christmas/Christmas Tree',
								zones: ['Zone'],
							},
						],
					},
				],
			},
		)
		expect(jellyfishUpdatedCalendarSchedule.structuredContent).toMatchObject({
			scheduleType: 'calendar',
			events: [
				{
					label: 'Brooke birthday',
					days: ['20260628'],
				},
			],
		})

		const venstarThermostats = await mcp.callTool('venstar_list_thermostats')
		expect(venstarThermostats.structuredContent).toMatchObject({
			thermostats: expect.any(Array),
		})
		const venstarScan = await mcp.callTool('venstar_scan_thermostats')
		expect(venstarScan.structuredContent).toMatchObject({
			discovered: expect.any(Array),
			diagnostics: expect.anything(),
		})
		const addedVenstar = await mcp.callTool('venstar_add_thermostat', {
			ip: '192.168.10.41',
		})
		expect(addedVenstar.structuredContent).toMatchObject({
			thermostat: {
				name: 'Office',
				ip: '192.168.10.41',
			},
		})
		const removedVenstar = await mcp.callTool('venstar_remove_thermostat', {
			ip: '192.168.10.41',
		})
		expect(removedVenstar.structuredContent).toMatchObject({
			thermostat: {
				name: 'Office',
				ip: '192.168.10.41',
			},
		})

		const accessNetworksScan = await mcp.callTool(
			'access_networks_unleashed_scan_controllers',
		)
		expect(accessNetworksScan.structuredContent).toMatchObject({
			controllers: expect.any(Array),
			diagnostics: expect.anything(),
		})
		const accessNetworksControllers = await mcp.callTool(
			'access_networks_unleashed_list_controllers',
		)
		expect(accessNetworksControllers.structuredContent).toMatchObject({
			controllers: expect.arrayContaining([
				expect.objectContaining({
					controllerId: 'unleashed-1',
					adopted: true,
					hasStoredCredentials: true,
				}),
			]),
		})

		const accessNetworksReadResult = await mcp.callTool(
			'access_networks_unleashed_request',
			{
				action: 'getstat',
				comp: 'system',
				xmlBody: '<sysinfo/>',
				acknowledgeHighRisk: true,
				reason:
					'Operator needs raw AJAX status read to verify the controller is reachable.',
				confirmation: accessNetworksUnleashed.requestConfirmation,
			},
		)
		expect(accessNetworksReadResult.structuredContent).toMatchObject({
			action: 'getstat',
			comp: 'system',
			xml: expect.stringContaining('Access Networks Unleashed'),
			parsed: {
				'ajax-response': {
					system: { '@name': 'Access Networks Unleashed' },
				},
			},
		})
		expect(fakeAccessNetworksUnleashed.calls).toContainEqual(
			expect.objectContaining({
				action: 'getstat',
				comp: 'system',
				xmlBody: '<sysinfo/>',
			}),
		)

		const accessNetworksBlockResult = await mcp.callTool(
			'access_networks_unleashed_request',
			{
				action: 'docmd',
				comp: 'stamgr',
				xmlBody:
					"<xcmd check-ability='10' tag='client' acl-id='1' client='aa:bb:cc:dd:ee:ff' cmd='block'><client client='aa:bb:cc:dd:ee:ff' acl-id='1' hostname=''/></xcmd>",
				updater: 'block.42',
				acknowledgeHighRisk: true,
				reason:
					'The client was identified as unauthorized and must be blocked right now.',
				confirmation: accessNetworksUnleashed.requestConfirmation,
			},
		)
		expect(accessNetworksBlockResult.structuredContent).toMatchObject({
			action: 'docmd',
			comp: 'stamgr',
			updater: 'block.42',
		})
		expect(fakeAccessNetworksUnleashed.calls).toContainEqual(
			expect.objectContaining({
				action: 'docmd',
				comp: 'stamgr',
				updater: 'block.42',
			}),
		)

		const missingHighRiskAcknowledgement = await mcp.callTool(
			'access_networks_unleashed_request',
			{
				action: 'docmd',
				comp: 'stamgr',
				xmlBody: '<bogus/>',
				acknowledgeHighRisk: false,
				reason:
					'Trying to call without acknowledgement to make sure the tool rejects the request.',
				confirmation: accessNetworksUnleashed.requestConfirmation,
			},
		)
		expect(missingHighRiskAcknowledgement.isError).toBe(true)
		expect(missingHighRiskAcknowledgement.structuredContent).toMatchObject({
			error: {
				code: 'invalid_tool_arguments',
				message: expect.stringContaining('acknowledgeHighRisk'),
			},
		})

		await mcp.callTool('bond_adopt_bridge', { bridgeId: 'MOCKBOND1' })
		await bond.setToken('MOCKBOND1', 'mock-bond-token')
		const bondDevices = await mcp.callTool('bond_list_devices', {
			bridgeId: 'MOCKBOND1',
		})
		expect(bondDevices.structuredContent).toMatchObject({
			devices: expect.any(Array),
		})
		const batch = await mcp.callTool('bond_get_shade_positions', {
			deviceIds: ['mockdev1', 'missing'],
		})
		expect(batch.structuredContent).toEqual({
			positions: [
				{ deviceId: 'mockdev1', position: 100 },
				{ deviceId: 'missing', position: null },
			],
		})
		expect(
			(await mcp.callTool('bond_get_shade_positions', { deviceIds: [] }))
				.isError,
		).toBe(true)
		const shadeMove = await mcp.callTool('bond_shade_set_position', {
			bridgeId: 'MOCKBOND1',
			deviceId: 'mockdev1',
			position: 50,
		})
		expect(shadeMove.structuredContent).toMatchObject({
			argument: 50,
		})
		const bondHealth = await mcp.callTool('bond_get_bridge_health', {
			bridgeId: 'MOCKBOND1',
		})
		expect(bondHealth.structuredContent).toMatchObject({
			state: 'available',
			shouldAttemptRequests: true,
			shouldFanOut: true,
			bridge: {
				bridgeId: 'MOCKBOND1',
			},
		})

		const routerStatus = await mcp.callTool('router_get_status')
		expect(routerStatus.structuredContent).toMatchObject({
			config: {
				configured: true,
			},
			router: {
				version: {
					model: 'Island Pro',
				},
			},
		})
		const routerNeighbors = await mcp.callTool('router_run_command', {
			commandId: 'show ip neighbors',
		})
		expect(routerNeighbors.structuredContent).toMatchObject({
			commandId: 'show ip neighbors',
			commandLines: expect.arrayContaining(['show ip neighbors']),
		})
		const interfaceDetails = await mcp.callTool('router_run_command', {
			commandId: 'show interface',
			params: { interfaceName: 'en0' },
		})
		expect(interfaceDetails.structuredContent).toMatchObject({
			commandId: 'show interface',
			params: { interfaceName: 'en0' },
			commandLines: expect.arrayContaining(['show interface en0']),
		})
		const filteredLog = await mcp.callTool('router_run_command', {
			commandId: 'show log',
			query: 'carrier',
			limit: 1,
		})
		expect(filteredLog.structuredContent).toMatchObject({
			commandId: 'show log',
			lines: ['2026/05/04-13:17:58.001 4 pe-link: en1 carrier down'],
		})

		await expect(
			mcp.callTool('bond_release_bridge', { bridgeId: 'not-a-bridge' }),
		).rejects.toThrow('not-a-bridge')
	} finally {
		await storage.close()
	}
})

test('mcp server exposes island router write tools when host verification is configured', async () => {
	const config = createConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const samsungTv = createSamsungTvAdapter({
		config,
		state,
		storage,
	})
	const lutron = createLutronAdapter({
		config,
		state,
		storage,
	})
	const sonos = createSonosAdapter({
		config,
		state,
		storage,
	})
	const bond = createBondAdapter({
		config,
		state,
		storage,
	})
	const islandRouter = createIslandRouterAdapter({
		config,
		commandRunner: createIslandRouterRunner(),
	})
	const jellyfish = createJellyfishAdapter({
		config,
		state,
		storage,
	})
	const venstar = createVenstarAdapter({ config, state, storage })
	const kasa = createKasaAdapter({
		config,
		state,
		storage,
		scanPlugs: async () => ({
			plugs: [],
			diagnostics: {
				protocol: 'klap',
				discoveryUrl: '192.168.10.99/32',
				scannedAt: '2026-06-24T17:52:00.000Z',
				udpPorts: [9999, 20002],
				probes: [],
				subnetProbe: {
					cidrs: ['192.168.10.99/32'],
					hostsProbed: 0,
					shipMatches: 0,
					authenticatedMatches: 0,
				},
				credentialStatus: 'missing',
			},
		}),
	})
	const { accessNetworksUnleashed } = createAccessNetworksUnleashedFixture({
		config,
		state,
		storage,
	})
	const islandRouterApi = createIslandRouterApiAdapter({
		config,
		storage,
		fetchImpl: async () => new Response('{}'),
	})
	const mcp = createHomeConnectorMcpServer({
		config,
		state,
		samsungTv,
		lutron,
		sonos,
		bond,
		islandRouter,
		islandRouterApi,
		jellyfish,
		venstar,
		accessNetworksUnleashed,
		araknisSwitch: createAraknisSwitchAdapter({ config, storage }),
		kasa,
		phone: createPhoneAdapter({ config }),
		pjlink: createPjlinkAdapter({ config, state, storage }),
		bluray: createSonyBlurayAdapter({ config, storage }),
		nasContainer: createNasContainerAdapter({ config }),
	})

	try {
		const tools = mcp.listTools()
		expect(tools.some((tool) => tool.name === 'router_run_command')).toBe(true)
		expect(
			tools.some((tool) => tool.name === 'router_run_write_operation'),
		).toBe(false)
		expect(tools.some((tool) => tool.name === 'router_run_read_command')).toBe(
			false,
		)
		expect(
			tools.some((tool) => tool.name === 'router_renew_dhcp_clients'),
		).toBe(false)

		const runCommandTool = tools.find(
			(tool) => tool.name === 'router_run_command',
		)
		if (!runCommandTool) {
			throw new Error('Expected router_run_command tool to be defined')
		}
		const writeProperties = (
			runCommandTool.inputSchema as {
				properties?: Record<string, Record<string, unknown>>
			}
		).properties
		const writeConfirmation = writeProperties?.confirmation?.const
		expect(writeProperties?.commandId?.enum).toEqual(
			expect.arrayContaining([
				'show ip neighbors',
				'clear dhcp-client',
				'write memory',
				'ip dhcp-reserve',
				'interface description',
			]),
		)
		expect(typeof writeConfirmation).toBe('string')
		expect(runCommandTool.annotations?.['destructiveHint']).toBeUndefined()

		const renewResult = await mcp.callTool('router_run_command', {
			commandId: 'clear dhcp-client',
			reason:
				'The uplink address changed and an immediate DHCP renewal is the explicit recovery step.',
			confirmation: writeConfirmation,
		})
		expect(renewResult.structuredContent).toMatchObject({
			commandId: 'clear dhcp-client',
			catalogEntry: {
				id: 'clear dhcp-client',
				riskLevel: 'networkWrite',
				blastRadius: expect.any(String),
			},
		})

		const invalidConfirmation = await mcp.callTool('router_run_command', {
			commandId: 'write memory',
			reason:
				'Persist the currently validated maintenance change before the scheduled reboot window.',
			confirmation: 'wrong',
		})
		expect(invalidConfirmation.isError).toBe(true)
		expect(invalidConfirmation.structuredContent).toMatchObject({
			error: {
				code: 'invalid_tool_arguments',
				message: expect.stringContaining('confirmation'),
			},
		})
	} finally {
		await storage.close()
	}
})
