import { createGoogleTv } from './adapters/google-tv/index.ts'
import { movies } from './adapters/synology-movies/index.ts'
import { createAccessNetworksUnleashedAdapter } from './adapters/access-networks-unleashed/index.ts'
import { createAraknisSwitchAdapter } from './adapters/araknis-switch/index.ts'
import { createBondAdapter } from './adapters/bond/index.ts'
import { createIslandRouterApiAdapter } from './adapters/island-router-api/index.ts'
import { createIslandRouterAdapter } from './adapters/island-router/index.ts'
import { createJellyfishAdapter } from './adapters/jellyfish/index.ts'
import { createKasaAdapter } from './adapters/kasa/index.ts'
import { createNasContainerAdapter } from './adapters/nas-container/index.ts'
import { createPhoneAdapter } from './adapters/phone/index.ts'
import { createPjlinkAdapter } from './adapters/pjlink/index.ts'
import { createRokuAdapter } from './adapters/roku/index.ts'
import { createSonyBlurayAdapter } from './adapters/sony-bluray/index.ts'
import { createLutronAdapter } from './adapters/lutron/index.ts'
import { createSamsungTvAdapter } from './adapters/samsung-tv/index.ts'
import { createSonosAdapter } from './adapters/sonos/index.ts'
import { createVenstarAdapter } from './adapters/venstar/index.ts'
import { createHomeConnectorMcpServer } from './mcp/server.ts'
import { loadHomeConnectorConfig } from './config.ts'
import { createHomeConnectorLogger } from './logging/index.ts'
import { createRuntimeConfigService } from './runtime-config/index.ts'
import { createAppState, updateConnectionState } from './state.ts'
import { createHomeConnectorStorage } from './storage/index.ts'

export async function createHomeConnectorApp() {
	const config = loadHomeConnectorConfig()
	const state = createAppState()
	const storage = await createHomeConnectorStorage(config)
	const runtimeConfig = createRuntimeConfigService({ config, storage })
	await runtimeConfig.applyStoredOverrides()
	const logger = createHomeConnectorLogger({
		config,
		storage,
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
	})
	const islandRouterApi = createIslandRouterApiAdapter({
		config,
		storage,
	})
	const jellyfish = createJellyfishAdapter({
		config,
		state,
		storage,
	})
	const venstar = createVenstarAdapter({ config, state, storage })
	const accessNetworksUnleashed = createAccessNetworksUnleashedAdapter({
		config,
		state,
		storage,
	})
	const araknisSwitch = createAraknisSwitchAdapter({
		config,
		storage,
	})
	const kasa = createKasaAdapter({
		config,
		state,
		storage,
	})
	const phone = createPhoneAdapter({
		config,
		storage,
		logger,
	})
	const pjlink = createPjlinkAdapter({
		config,
		state,
		storage,
	})
	const roku = createRokuAdapter({
		config,
		state,
		storage,
	})
	await roku.hydrate()
	const bluray = createSonyBlurayAdapter({
		config,
		storage,
	})
	const nasContainer = createNasContainerAdapter({
		config,
	})
	const googleTv = await createGoogleTv(storage, config.homeConnectorId)
	const mcp = createHomeConnectorMcpServer({
		googleTv,
		movies: movies(config),
		config,
		state,
		logger,
		runtimeConfig,
		samsungTv,
		lutron,
		sonos,
		bond,
		islandRouter,
		islandRouterApi,
		jellyfish,
		venstar,
		accessNetworksUnleashed,
		araknisSwitch,
		kasa,
		phone,
		pjlink,
		roku,
		bluray,
		nasContainer,
	})
	const toolRegistry = mcp.createToolRegistry()
	updateConnectionState(state, {
		connectorId: config.homeConnectorId,
		mcpUrl: config.mcpUrl,
		listening: false,
		mocksEnabled: config.mocksEnabled,
		localToolCount: toolRegistry.list().length,
	})

	return {
		googleTv,
		config,
		state,
		storage,
		logger,
		runtimeConfig,
		samsungTv,
		lutron,
		sonos,
		bond,
		islandRouter,
		islandRouterApi,
		jellyfish,
		venstar,
		accessNetworksUnleashed,
		araknisSwitch,
		kasa,
		phone,
		pjlink,
		roku,
		bluray,
		nasContainer,
		mcp,
		toolRegistry,
	}
}

export async function startHomeConnectorApp() {
	const app = await createHomeConnectorApp()
	await app.lutron.startLighting()
	updateConnectionState(app.state, { listening: true })
	app.logger.info(
		'server.mcp.ready',
		`Home MCP server ready at ${app.config.mcpUrl}`,
		{
			mcpUrl: app.config.mcpUrl,
			localToolCount: app.state.connection.localToolCount,
		},
	)
	return app
}
