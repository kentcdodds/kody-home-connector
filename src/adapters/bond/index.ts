import { type HomeConnectorConfig } from '../../config.ts'
import { type HomeConnectorState } from '../../state.ts'
import { type HomeConnectorStorage } from '../../storage/index.ts'
import {
	bondGetDevice,
	bondGetDeviceState,
	bondGetGroup,
	bondGetGroupState,
	bondGetSysVersion,
	bondGetTokenStatus,
	bondInvokeDeviceAction,
	bondInvokeGroupAction,
	bondListDeviceIds,
	bondListGroupIds,
	buildBondBaseUrl,
} from './api-client.ts'
import { scanBondBridges } from './discovery.ts'
import {
	adoptBondBridge,
	clearBondReliabilityCooldown,
	getBondReliabilityState,
	getBondTokenSecret,
	insertBondRequestLog,
	listRecentBondRequestLogs,
	listBondBridges,
	pruneBondRequestLogs,
	pruneNonAdoptedBondBridges,
	releaseBondBridge,
	requireBondBridge,
	saveBondToken,
	saveBondReliabilityFailure,
	updateBondBridgeConnection,
	updateBondBridgeLastSeen,
	upsertDiscoveredBondBridges,
} from './repository.ts'
import {
	type BondDeviceSummary,
	type BondGroupSummary,
	type BondPersistedBridge,
} from './types.ts'
import { type HomeConnectorErrorCaptureContext } from '../../sentry.ts'

const defaultBondTransientAttemptsPerBaseUrl = 4
const defaultBondTransientRetryBaseDelayMs = 100
const bondRequestLogLimit = 200
const bondOutageFingerprintWindowMs = 60 * 60 * 1000
const maxBondCircuitBreakerCooldownMs = 15 * 60 * 1000

type BondRequestLogStatus = 'success' | 'failure' | 'cooldown'

type BondQueueState = {
	tail: Promise<void>
	nextAvailableAt: number
	cooldownUntil: number
}

type BondStateReadCacheEntry = {
	promise: Promise<Record<string, unknown>>
}

type BondBridgeRequestInput<T> = {
	bridge: BondPersistedBridge
	operation: string
	request: (baseUrl: string) => Promise<T>
	maxTransientAttemptsPerBaseUrl?: number
	attemptedBaseUrls?: Array<string>
}

type BondBridgeHealthState = 'available' | 'cooling_down'

function normalizeQuery(value: string) {
	return value.trim().toLowerCase()
}

async function mapPool<T, R>(
	items: Array<T>,
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<Array<R>> {
	const results: Array<R> = []
	for (let index = 0; index < items.length; index += limit) {
		const chunk = items.slice(index, index + limit)
		results.push(...(await Promise.all(chunk.map(fn))))
	}
	return results
}

function summarizeDevice(
	deviceId: string,
	doc: Record<string, unknown>,
): BondDeviceSummary {
	const actions = Array.isArray(doc['actions'])
		? (doc['actions'] as Array<unknown>).map((a) => String(a))
		: []
	return {
		deviceId,
		name: typeof doc['name'] === 'string' ? doc['name'] : deviceId,
		type: typeof doc['type'] === 'string' ? doc['type'] : '',
		location: typeof doc['location'] === 'string' ? doc['location'] : null,
		template: typeof doc['template'] === 'string' ? doc['template'] : null,
		subtype: typeof doc['subtype'] === 'string' ? doc['subtype'] : null,
		actions,
	}
}

function summarizeGroup(
	groupId: string,
	doc: Record<string, unknown>,
): BondGroupSummary {
	const actions = Array.isArray(doc['actions'])
		? (doc['actions'] as Array<unknown>).map((a) => String(a))
		: []
	const devices = Array.isArray(doc['devices'])
		? (doc['devices'] as Array<unknown>).map((d) => String(d))
		: []
	return {
		groupId,
		name: typeof doc['name'] === 'string' ? doc['name'] : groupId,
		devices,
		actions,
	}
}

function stripTokenFields(payload: Record<string, unknown>) {
	const copy = { ...payload }
	if ('token' in copy) delete copy['token']
	if ('v1_nonce' in copy) delete copy['v1_nonce']
	if ('nonce' in copy) delete copy['nonce']
	return copy
}

function getBridgeDiscoveredAddress(bridge: BondPersistedBridge) {
	const rawAddress = bridge.rawDiscovery?.['address']
	if (typeof rawAddress === 'string' && rawAddress.trim()) {
		return rawAddress.trim()
	}
	const mdns = bridge.rawDiscovery?.['mdns']
	if (mdns && typeof mdns === 'object' && !Array.isArray(mdns)) {
		const mdnsRecord = mdns as Record<string, unknown>
		const mdnsAddress = mdnsRecord['address']
		if (typeof mdnsAddress === 'string' && mdnsAddress.trim()) {
			return mdnsAddress.trim()
		}
		const mdnsAddresses = mdnsRecord['addresses']
		if (Array.isArray(mdnsAddresses)) {
			const firstAddress = mdnsAddresses.find(
				(entry) => typeof entry === 'string' && entry.trim(),
			)
			if (typeof firstAddress === 'string') {
				return firstAddress.trim()
			}
		}
	}
	return null
}

function getBondBridgeConnectionContext(bridge: BondPersistedBridge) {
	const discoveredAddress = getBridgeDiscoveredAddress(bridge)
	return {
		bridgeId: bridge.bridgeId,
		instanceName: bridge.instanceName,
		host: bridge.host,
		port: bridge.port,
		discoveredAddress,
		adopted: bridge.adopted,
		hasStoredToken: bridge.hasStoredToken,
		lastSeenAt: bridge.lastSeenAt,
	}
}

function createBondBaseUrlCandidates(bridge: BondPersistedBridge) {
	const primary = buildBondBaseUrl(bridge.host, bridge.port)
	const discoveredAddress = getBridgeDiscoveredAddress(bridge)
	if (!discoveredAddress) {
		return [primary]
	}
	const fallback = buildBondBaseUrl(discoveredAddress, bridge.port)
	return fallback === primary ? [primary] : [primary, fallback]
}

function getErrorCauseMessage(error: Error): string | null {
	const cause = error.cause
	if (cause instanceof Error) {
		return cause.message
	}
	if (typeof cause === 'string') {
		return cause
	}
	if (cause && typeof cause === 'object') {
		const message = (cause as { message?: unknown }).message
		if (typeof message === 'string' && message.trim()) {
			return message
		}
		if (message != null) {
			return String(message)
		}
	}
	return null
}

function getErrorMessages(error: unknown) {
	if (!(error instanceof Error)) {
		return [String(error)]
	}
	const messages = [error.message]
	const causeMessage = getErrorCauseMessage(error)
	if (causeMessage) {
		messages.push(causeMessage)
	}
	return messages
}

function isBondNetworkFailure(error: unknown) {
	if (!(error instanceof Error)) {
		return false
	}
	const errorName = error.name.toLowerCase()
	if (
		errorName === 'timeouterror' ||
		errorName.includes('abort') ||
		errorName.includes('timeout')
	) {
		return true
	}
	const cause = error.cause
	if (cause instanceof Error) {
		const causeName = cause.name.toLowerCase()
		if (causeName.includes('abort') || causeName.includes('timeout')) {
			return true
		}
	}
	const message = error.message.toLowerCase()
	if (
		message.includes('bond request timed out') ||
		message.includes('aborted') ||
		message.includes('fetch failed') ||
		message.includes('enotfound') ||
		message.includes('eai_again') ||
		message.includes('econnrefused') ||
		message.includes('econnreset') ||
		message.includes('ehostunreach') ||
		message.includes('etimedout')
	) {
		return true
	}
	const causeMessage = (getErrorCauseMessage(error) ?? '').toLowerCase()
	return (
		causeMessage.includes('enotfound') ||
		causeMessage.includes('eai_again') ||
		causeMessage.includes('econnrefused') ||
		causeMessage.includes('econnreset') ||
		causeMessage.includes('ehostunreach') ||
		causeMessage.includes('etimedout') ||
		causeMessage.includes('getaddrinfo') ||
		causeMessage.includes('aborted')
	)
}

function isBondTransientNetworkFailure(error: unknown) {
	if (!isBondNetworkFailure(error)) {
		return false
	}
	const messages = getErrorMessages(error).map((message) =>
		message.toLowerCase(),
	)
	return messages.some(
		(message) =>
			message.includes('econnreset') || message.includes('socket hang up'),
	)
}

function getBondOperationCategory(operation: string) {
	const normalized = operation.toLowerCase()
	if (normalized.includes('bridge version')) return 'bridge_version'
	if (normalized.includes('token')) return 'token'
	if (normalized === 'list devices') return 'device_list'
	if (normalized.startsWith('fetch device') && normalized.includes(' state')) {
		return 'device_state'
	}
	if (normalized.startsWith('fetch device')) return 'device'
	if (normalized.startsWith('invoke device')) return 'device_action'
	if (normalized === 'list groups') return 'group_list'
	if (normalized.startsWith('fetch group') && normalized.includes(' state')) {
		return 'group_state'
	}
	if (normalized.startsWith('fetch group')) return 'group'
	if (normalized.startsWith('invoke group')) return 'group_action'
	return 'bridge_request'
}

function getBondFailureCauseClass(error: unknown) {
	if (error instanceof Error) {
		const errorName = error.name.toLowerCase()
		if (errorName === 'timeouterror') return 'timeout'
		if (errorName === 'aborterror') return 'aborted'
	}
	const messages = getErrorMessages(error)
		.map((message) => message.toLowerCase())
		.join('\n')
	if (messages.includes('econnreset') || messages.includes('socket hang up')) {
		return 'connection_reset'
	}
	if (messages.includes('econnrefused')) return 'connection_refused'
	if (
		messages.includes('enotfound') ||
		messages.includes('eai_again') ||
		messages.includes('getaddrinfo')
	) {
		return 'dns'
	}
	if (messages.includes('ehostunreach') || messages.includes('enetunreach')) {
		return 'host_unreachable'
	}
	if (messages.includes('etimedout') || messages.includes('timed out')) {
		return 'timeout'
	}
	if (messages.includes('aborted')) return 'aborted'
	return isBondNetworkFailure(error) ? 'network' : 'non_network'
}

function getBondNumericStateValue(state: Record<string, unknown>, key: string) {
	const rawValue = state[key]
	if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
		return rawValue
	}
	if (typeof rawValue === 'string' && rawValue.trim()) {
		const parsed = Number(rawValue)
		return Number.isFinite(parsed) ? parsed : null
	}
	return null
}

function isBondPositionStateReached(
	state: Record<string, unknown>,
	position: number,
) {
	const statePosition = getBondNumericStateValue(state, 'position')
	return (
		statePosition != null && Math.round(statePosition) === Math.round(position)
	)
}

function getBondTransientRetryDelayMs(attempt: number) {
	return defaultBondTransientRetryBaseDelayMs * 2 ** Math.max(0, attempt - 1)
}

async function wait(ms: number) {
	await new Promise((resolve) => setTimeout(resolve, ms))
}

function nowIso() {
	return new Date().toISOString()
}

function formatBondFailureReason(error: unknown) {
	if (error instanceof Error) {
		const causeMessage = getErrorCauseMessage(error)
		return causeMessage
			? `${error.message}; cause=${causeMessage}`
			: error.message
	}
	return String(error)
}

function getBondOutageWindow(timestampMs = Date.now()) {
	return new Date(
		Math.floor(timestampMs / bondOutageFingerprintWindowMs) *
			bondOutageFingerprintWindowMs,
	).toISOString()
}

function getBondBridgeNextAction(bridge: BondPersistedBridge) {
	if (bridge.host.endsWith('.local')) {
		return 'The stored Bond host ends in .local, so this usually means the container cannot resolve mDNS on the LAN. If this connector runs in a NAS/container without mDNS, update the bridge host to a stable IP with bond_update_bridge_connection or restore mDNS/DNS visibility for the container.'
	}
	return 'Verify the bridge host/IP is still reachable from the home-connector container and update it with bond_update_bridge_connection if it changed.'
}

function countRecentConsecutiveBridgeFailures(
	logs: Awaited<ReturnType<typeof listRecentBondRequestLogs>>,
) {
	let failures = 0
	let sawCooldown = false
	for (const log of logs) {
		if (log.status === 'success') {
			break
		}
		if (log.status === 'failure' && !log.networkFailure) {
			break
		}
		if (log.status === 'failure' && log.networkFailure) {
			failures += 1
		}
		if (log.status === 'cooldown') {
			sawCooldown = true
		}
	}
	return failures === 0 && sawCooldown ? 1 : failures
}

function getBondCircuitBreakerCooldownMs(input: {
	baseCooldownMs: number
	consecutiveFailures: number
}) {
	const baseCooldownMs = Math.max(0, input.baseCooldownMs)
	if (baseCooldownMs === 0) return 0
	const multiplier = 2 ** Math.min(8, Math.max(0, input.consecutiveFailures))
	return Math.min(maxBondCircuitBreakerCooldownMs, baseCooldownMs * multiplier)
}

function createBondOperatorError(
	message: string,
	code: string,
	tags: Record<string, string> = {},
) {
	const error = new Error(message) as Error & {
		homeConnectorCaptureContext: HomeConnectorErrorCaptureContext
	}
	error.name = 'BondOperatorError'
	error.homeConnectorCaptureContext = {
		shouldCapture: false,
		tags: {
			connector_vendor: 'bond',
			bond_operator_error: code,
			...tags,
		},
	}
	return error
}

function createBondCooldownError(input: {
	connectorId: string
	bridge: BondPersistedBridge
	operation: string
	cooldownUntil: number
}) {
	const cooldownUntilIso = new Date(input.cooldownUntil).toISOString()
	const operationCategory = getBondOperationCategory(input.operation)
	const error = new Error(
		`Bond bridge "${input.bridge.bridgeId}" is cooling down after a recent network failure; refusing to ${input.operation} until ${cooldownUntilIso}.`,
	) as Error & {
		homeConnectorCaptureContext?: HomeConnectorErrorCaptureContext
	}
	error.name = 'BondCircuitBreakerError'
	error.homeConnectorCaptureContext = {
		tags: {
			home_connector_id: input.connectorId,
			connector_vendor: 'bond',
			bond_bridge_id: input.bridge.bridgeId,
			bond_bridge_host: input.bridge.host,
			bond_operation_category: operationCategory,
			bond_network_failure: 'true',
			bond_circuit_breaker: 'true',
			bond_circuit_breaker_state: 'open',
			bond_failure_cause_class: 'cooldown',
		},
		contexts: {
			bond_bridge: {
				connectorId: input.connectorId,
				...getBondBridgeConnectionContext(input.bridge),
				operation: input.operation,
				operationCategory,
				cooldownUntil: cooldownUntilIso,
				circuitBreakerState: 'open',
			},
		},
		extra: {
			bondOperation: input.operation,
			bondOperationCategory: operationCategory,
			bondCooldownUntil: cooldownUntilIso,
		},
		shouldCapture: false,
	}
	return error
}

function createBondActionableError(input: {
	connectorId: string
	bridge: BondPersistedBridge
	operation: string
	error: unknown
	baseUrlsTried: Array<string>
}) {
	const connection = getBondBridgeConnectionContext(input.bridge)
	const failureReason = formatBondFailureReason(input.error)
	const operationCategory = getBondOperationCategory(input.operation)
	const causeClass = getBondFailureCauseClass(input.error)
	const outageWindow = getBondOutageWindow()
	const fingerprint = [
		'home-connector',
		'bond-bridge-unreachable',
		input.connectorId,
		input.bridge.bridgeId,
		causeClass,
		outageWindow,
	]
	const nextAction = getBondBridgeNextAction(input.bridge)
	const errorMessage = `Bond bridge "${input.bridge.bridgeId}" could not be reached while trying to ${input.operation} at ${input.baseUrlsTried.join(', ')}. ${failureReason}. ${nextAction}`
	const wrappedError = new Error(errorMessage, {
		cause: input.error instanceof Error ? input.error : undefined,
	}) as Error & {
		homeConnectorCaptureContext?: HomeConnectorErrorCaptureContext
	}
	wrappedError.name = 'BondRequestError'
	wrappedError.homeConnectorCaptureContext = {
		tags: {
			home_connector_id: input.connectorId,
			connector_vendor: 'bond',
			bond_bridge_id: input.bridge.bridgeId,
			bond_bridge_host: input.bridge.host,
			bond_operation_category: operationCategory,
			bond_network_failure: isBondNetworkFailure(input.error)
				? 'true'
				: 'false',
			bond_host_is_local: input.bridge.host.endsWith('.local')
				? 'true'
				: 'false',
			bond_circuit_breaker_state: 'opened',
			bond_failure_cause_class: causeClass,
			bond_outage_window: outageWindow,
		},
		contexts: {
			bond_bridge: {
				connectorId: input.connectorId,
				...connection,
				baseUrlsTried: input.baseUrlsTried,
				operation: input.operation,
				operationCategory,
				circuitBreakerState: 'opened',
				failureCauseClass: causeClass,
				outageWindow,
				nextAction,
			},
		},
		extra: {
			bondOperation: input.operation,
			bondOperationCategory: operationCategory,
			bondBaseUrlsTried: input.baseUrlsTried,
			bondFailureReason: failureReason,
			bondFailureCauseClass: causeClass,
			bondNextAction: nextAction,
		},
		fingerprint,
		level: 'error',
		dedupe: {
			key: fingerprint.join(':'),
			ttlMs: bondOutageFingerprintWindowMs,
		},
	}
	return wrappedError
}

async function withBondBridgeRequest<T>(input: {
	connectorId: string
	bridge: BondPersistedBridge
	operation: string
	request: (baseUrl: string) => Promise<T>
	maxTransientAttemptsPerBaseUrl?: number
	attemptedBaseUrls?: Array<string>
}) {
	const baseUrls = createBondBaseUrlCandidates(input.bridge)
	const attemptedBaseUrls: Array<string> = []
	let lastError: unknown = null
	const maxTransientAttemptsPerBaseUrl = Math.max(
		1,
		Math.floor(input.maxTransientAttemptsPerBaseUrl ?? 1),
	)
	for (let index = 0; index < baseUrls.length; index += 1) {
		const baseUrl = baseUrls[index]!
		attemptedBaseUrls.push(baseUrl)
		input.attemptedBaseUrls?.push(baseUrl)
		for (
			let attempt = 1;
			attempt <= maxTransientAttemptsPerBaseUrl;
			attempt += 1
		) {
			try {
				return await input.request(baseUrl)
			} catch (error) {
				lastError = error
				if (!isBondNetworkFailure(error)) {
					throw error
				}
				if (
					attempt < maxTransientAttemptsPerBaseUrl &&
					isBondTransientNetworkFailure(error)
				) {
					await wait(getBondTransientRetryDelayMs(attempt))
					continue
				}
				break
			}
		}
		const canRetryWithFallback = index === 0 && baseUrls.length > 1
		if (!canRetryWithFallback) {
			break
		}
	}
	throw createBondActionableError({
		connectorId: input.connectorId,
		bridge: input.bridge,
		operation: input.operation,
		error: lastError,
		baseUrlsTried: attemptedBaseUrls,
	})
}

export function createBondAdapter(input: {
	config: HomeConnectorConfig
	state: HomeConnectorState
	storage: HomeConnectorStorage
}) {
	const connectorId = input.config.homeConnectorId
	const queueStates = new Map<string, BondQueueState>()
	function requestPaceMs() {
		return input.config.bondRequestPaceMs
	}
	function circuitBreakerCooldownMs() {
		return input.config.bondCircuitBreakerCooldownMs
	}
	const stateReadCache = new Map<string, BondStateReadCacheEntry>()

	function getQueueState(bridgeId: string) {
		let state = queueStates.get(bridgeId)
		if (!state) {
			state = {
				tail: Promise.resolve(),
				nextAvailableAt: 0,
				cooldownUntil: 0,
			}
			queueStates.set(bridgeId, state)
		}
		return state
	}

	async function markBridgeSeen(bridge: BondPersistedBridge) {
		await updateBondBridgeLastSeen({
			storage: input.storage,
			connectorId,
			bridgeId: bridge.bridgeId,
			lastSeenAt: new Date().toISOString(),
		})
	}

	async function pruneRequestLogs(bridgeId: string) {
		await pruneBondRequestLogs({
			storage: input.storage,
			connectorId,
			bridgeId,
			limit: bondRequestLogLimit,
		})
	}

	async function runBestEffortPersistence(
		description: string,
		fn: () => Promise<void>,
	) {
		try {
			await fn()
		} catch (error) {
			console.warn(`Bond reliability persistence failed: ${description}`, error)
		}
	}

	async function writeRequestLog(inputLog: {
		bridge: BondPersistedBridge
		operation: string
		status: BondRequestLogStatus
		startedAt: string
		startedAtMs: number
		baseUrlsTried: Array<string>
		error?: unknown
	}) {
		const finishedAtMs = Date.now()
		const error = inputLog.error instanceof Error ? inputLog.error : undefined
		await insertBondRequestLog(input.storage, {
			connectorId,
			bridgeId: inputLog.bridge.bridgeId,
			operation: inputLog.operation,
			status: inputLog.status,
			startedAt: inputLog.startedAt,
			finishedAt: nowIso(),
			durationMs: finishedAtMs - inputLog.startedAtMs,
			baseUrlsTried: inputLog.baseUrlsTried,
			errorName: error?.name ?? null,
			errorMessage:
				inputLog.error == null ? null : formatBondFailureReason(inputLog.error),
			networkFailure: isBondNetworkFailure(inputLog.error),
		})
		await pruneRequestLogs(inputLog.bridge.bridgeId)
	}

	function writeRequestLogBestEffort(
		inputLog: Parameters<typeof writeRequestLog>[0],
	) {
		return runBestEffortPersistence('write request log', () =>
			writeRequestLog(inputLog),
		)
	}

	async function syncPersistedCooldown(
		bridge: BondPersistedBridge,
		queueState: BondQueueState,
	) {
		const persisted = await getBondReliabilityState(
			input.storage,
			connectorId,
			bridge.bridgeId,
		)
		if (!persisted?.cooldownUntil) return
		const persistedUntil = Date.parse(persisted.cooldownUntil)
		if (Number.isFinite(persistedUntil) && persistedUntil > Date.now()) {
			queueState.cooldownUntil = Math.max(
				queueState.cooldownUntil,
				persistedUntil,
			)
		}
	}

	async function getBridgeHealthSnapshot(bridge: BondPersistedBridge) {
		const queueState = getQueueState(bridge.bridgeId)
		await syncPersistedCooldown(bridge, queueState)
		const now = Date.now()
		const cooldownUntilMs =
			queueState.cooldownUntil > now ? queueState.cooldownUntil : 0
		const retryAfterMs =
			cooldownUntilMs > 0 ? Math.max(0, cooldownUntilMs - now) : 0
		const state: BondBridgeHealthState =
			cooldownUntilMs > 0 ? 'cooling_down' : 'available'
		const nextRecommendedAttemptAt =
			cooldownUntilMs > 0 ? new Date(cooldownUntilMs).toISOString() : null
		const bridgeContext = getBondBridgeConnectionContext(bridge)
		const persisted = await getBondReliabilityState(
			input.storage,
			connectorId,
			bridge.bridgeId,
		)
		const guidance =
			state === 'cooling_down'
				? `Bond bridge "${bridge.bridgeId}" is cooling down after a network failure. Do not fan out across devices or retry bridge actions until ${nextRecommendedAttemptAt}.`
				: `Bond bridge "${bridge.bridgeId}" is available for one bridge-scoped request. Re-check this health before multi-device fanout or retries.`
		return {
			connectorId,
			bridge: bridgeContext,
			state,
			shouldAttemptRequests: state === 'available',
			shouldFanOut: state === 'available',
			shouldRetryNow: state === 'available',
			cooldownUntil: nextRecommendedAttemptAt,
			retryAfterMs,
			nextRecommendedAttemptAt,
			lastFailureAt: persisted?.lastFailureAt ?? null,
			lastFailureReason: persisted?.lastFailureReason ?? null,
			guidance,
		}
	}

	async function runQueuedBondBridgeRequest<T>(
		requestInput: BondBridgeRequestInput<T>,
	) {
		const queueState = getQueueState(requestInput.bridge.bridgeId)
		const previousTail = queueState.tail
		let releaseQueue: () => void = () => {}
		queueState.tail = new Promise<void>((resolve) => {
			releaseQueue = resolve
		})

		await previousTail.catch(() => undefined)
		const startedAtMs = Date.now()
		const startedAt = new Date(startedAtMs).toISOString()
		const baseUrlsTried: Array<string> = []
		try {
			await syncPersistedCooldown(requestInput.bridge, queueState)
			const now = Date.now()
			if (queueState.cooldownUntil > now) {
				const error = createBondCooldownError({
					connectorId,
					bridge: requestInput.bridge,
					operation: requestInput.operation,
					cooldownUntil: queueState.cooldownUntil,
				})
				await writeRequestLogBestEffort({
					bridge: requestInput.bridge,
					operation: requestInput.operation,
					status: 'cooldown',
					startedAt,
					startedAtMs,
					baseUrlsTried,
					error,
				})
				throw error
			}
			const waitMs = queueState.nextAvailableAt - now
			if (waitMs > 0) {
				await wait(waitMs)
			}
			const result = await withBondBridgeRequest({
				...requestInput,
				connectorId,
				attemptedBaseUrls: baseUrlsTried,
			})
			await runBestEffortPersistence('mark bridge seen', () =>
				markBridgeSeen(requestInput.bridge),
			)
			await runBestEffortPersistence('clear reliability cooldown', () =>
				clearBondReliabilityCooldown({
					storage: input.storage,
					connectorId,
					bridgeId: requestInput.bridge.bridgeId,
				}),
			)
			await writeRequestLogBestEffort({
				bridge: requestInput.bridge,
				operation: requestInput.operation,
				status: 'success',
				startedAt,
				startedAtMs,
				baseUrlsTried,
			})
			return result
		} catch (error) {
			if (
				isBondNetworkFailure(error) &&
				(!(error instanceof Error) || error.name !== 'BondCircuitBreakerError')
			) {
				const consecutiveFailures = countRecentConsecutiveBridgeFailures(
					await listRecentBondRequestLogs({
						storage: input.storage,
						connectorId,
						bridgeId: requestInput.bridge.bridgeId,
						limit: bondRequestLogLimit,
					}),
				)
				const cooldownMs = getBondCircuitBreakerCooldownMs({
					baseCooldownMs: circuitBreakerCooldownMs(),
					consecutiveFailures,
				})
				const cooldownUntil = Date.now() + cooldownMs
				queueState.cooldownUntil = Math.max(
					queueState.cooldownUntil,
					cooldownUntil,
				)
				await runBestEffortPersistence('save reliability failure', () =>
					saveBondReliabilityFailure({
						storage: input.storage,
						connectorId,
						bridgeId: requestInput.bridge.bridgeId,
						cooldownUntil: new Date(queueState.cooldownUntil).toISOString(),
						failureAt: nowIso(),
						failureReason: formatBondFailureReason(error),
					}),
				)
			}
			if (
				!(error instanceof Error) ||
				error.name !== 'BondCircuitBreakerError'
			) {
				await writeRequestLogBestEffort({
					bridge: requestInput.bridge,
					operation: requestInput.operation,
					status: 'failure',
					startedAt,
					startedAtMs,
					baseUrlsTried,
					error,
				})
			}
			throw error
		} finally {
			queueState.nextAvailableAt = Date.now() + requestPaceMs()
			releaseQueue()
		}
	}

	async function withTrackedBondBridgeRequest<T>(
		requestInput: BondBridgeRequestInput<T>,
	) {
		return await runQueuedBondBridgeRequest(requestInput)
	}

	function listPublicBridges(): Promise<Array<BondPersistedBridge>> {
		return listBondBridges(input.storage, connectorId)
	}

	async function resolveBridge(
		bridgeId?: string,
	): Promise<BondPersistedBridge> {
		if (bridgeId) {
			return requireBondBridge(input.storage, connectorId, bridgeId)
		}
		const all = await listPublicBridges()
		const adopted = all.filter((bridge) => bridge.adopted)
		if (adopted.length === 1) return adopted[0]
		if (all.length === 1) return all[0]
		if (adopted.length > 1 || all.length > 1) {
			throw createBondOperatorError(
				'Multiple Bond bridges are available. Specify a bridgeId.',
				'multiple_bridges',
			)
		}
		throw createBondOperatorError(
			'No Bond bridges are currently known. Run bond_scan_bridges first.',
			'no_bridges',
		)
	}

	async function requireAdoptedBridge(
		bridgeId?: string,
	): Promise<BondPersistedBridge> {
		const bridge = await resolveBridge(bridgeId)
		if (!bridge.adopted) {
			throw createBondOperatorError(
				`Bond bridge "${bridge.bridgeId}" must be adopted before control.`,
				'bridge_not_adopted',
				{ bond_bridge_id: bridge.bridgeId },
			)
		}
		return bridge
	}

	async function requireToken(bridge: BondPersistedBridge) {
		const token = await getBondTokenSecret(
			input.storage,
			connectorId,
			bridge.bridgeId,
		)
		if (!token) {
			throw createBondOperatorError(
				`Bond bridge "${bridge.bridgeId}" is missing a stored token. Save one in the home connector admin UI (/bond/setup), or call bond_authentication_guide for full steps.`,
				'missing_token',
				{ bond_bridge_id: bridge.bridgeId },
			)
		}
		return token
	}

	async function resolveDeviceId(
		bridge: BondPersistedBridge,
		token: string,
		deviceId?: string,
		deviceName?: string,
	) {
		if (deviceId) return deviceId
		if (!deviceName) {
			throw createBondOperatorError(
				'Specify deviceId or deviceName.',
				'device_selector_required',
				{ bond_bridge_id: bridge.bridgeId },
			)
		}
		const devices = await listDeviceSummaries(bridge, token)
		const normalized = normalizeQuery(deviceName)
		const exact = devices.find(
			(device) => normalizeQuery(device.name) === normalized,
		)
		if (exact) return exact.deviceId

		const substringMatches = devices.filter((device) =>
			normalizeQuery(device.name).includes(normalized),
		)
		if (substringMatches.length === 1) {
			return substringMatches[0].deviceId
		}
		if (substringMatches.length > 1) {
			const sample = substringMatches
				.slice(0, 12)
				.map((device) => device.name)
				.join('; ')
			const extra =
				substringMatches.length > 12
					? ` (+${String(substringMatches.length - 12)} more)`
					: ''
			throw createBondOperatorError(
				`Multiple Bond devices matched "${deviceName}": ${sample}${extra}. Pass deviceId.`,
				'multiple_devices',
				{ bond_bridge_id: bridge.bridgeId },
			)
		}
		throw createBondOperatorError(
			`No Bond device matched name "${deviceName}".`,
			'device_not_found',
			{ bond_bridge_id: bridge.bridgeId },
		)
	}

	async function listDeviceSummaries(
		bridge: BondPersistedBridge,
		token: string,
	) {
		return await withTrackedBondBridgeRequest({
			bridge,
			operation: 'list devices',
			request: async (baseUrl) => {
				const ids = await bondListDeviceIds({ baseUrl, token })
				const docs = await mapPool(ids, 8, async (id) => {
					const doc = await bondGetDevice({ baseUrl, token, deviceId: id })
					return summarizeDevice(id, doc)
				})
				return docs
			},
		})
	}

	function readDeviceStateWithCoalescing(
		bridge: BondPersistedBridge,
		token: string,
		deviceId: string,
	) {
		const cacheKey = `${bridge.bridgeId}:${deviceId}`
		const cached = stateReadCache.get(cacheKey)
		if (cached) {
			return cached.promise
		}
		const promise = withTrackedBondBridgeRequest({
			bridge,
			operation: `fetch device ${deviceId} state`,
			maxTransientAttemptsPerBaseUrl: defaultBondTransientAttemptsPerBaseUrl,
			request: async (baseUrl) =>
				await bondGetDeviceState({
					baseUrl,
					token,
					deviceId,
				}),
		})
		stateReadCache.set(cacheKey, {
			promise,
		})
		const cleanup = () => {
			const current = stateReadCache.get(cacheKey)
			if (current?.promise === promise) {
				stateReadCache.delete(cacheKey)
			}
		}
		promise.then(cleanup, cleanup)
		return promise
	}

	// As with listDevices, the bridge queue owns the entire operation. Two
	// independent readers let a slow device time out without blocking its peers.
	// Nothing from a completed scan is reused by another read or an action.
	async function getShadePositions(
		bridgeId: string | undefined,
		deviceIds: string[],
	) {
		if (
			!deviceIds.length ||
			deviceIds.length > 32 ||
			new Set(deviceIds).size !== deviceIds.length ||
			deviceIds.some((id) => !/^[a-zA-Z0-9_-]{1,64}$/.test(id))
		) {
			throw new Error('Expected 1 to 32 distinct Bond device IDs.')
		}
		// Allows a full scan ahead of this one and the configured bridge pace.
		// Callers have normally given up after four seconds.
		const queuedUntil = Date.now() + 4000 + requestPaceMs()
		let deadline = 0
		const bridge = await requireAdoptedBridge(bridgeId)
		const token = await requireToken(bridge)
		return withTrackedBondBridgeRequest({
			bridge,
			operation: 'read shade positions',
			request: async (baseUrl) => {
				// The scan budget starts with the first address and covers the
				// fallback. Time spent in the queue never counts as an outage.
				if (!deadline) {
					if (Date.now() >= queuedUntil)
						throw new Error('Shade read expired in queue.')
					deadline = Date.now() + 2000
				}
				let networkError: unknown
				let authError: unknown
				const positions = deviceIds.map((deviceId) => ({
					deviceId,
					position: null as number | null,
				}))
				let cursor = 0
				let received = false
				let stop = false
				// An address gets this long to answer anything. One reader waits
				// for a slow bridge while the other moves on to more devices, so
				// two bad devices cannot make a working bridge look unreachable.
				const answerBy = Date.now() + 950
				async function worker(firstTimeoutMs: number) {
					while (!stop && cursor < positions.length) {
						const remaining = deadline - Date.now()
						if (remaining <= 0) return
						const item = positions[cursor++]!
						try {
							const state = await bondGetDeviceState({
								baseUrl,
								token,
								deviceId: item.deviceId,
								timeoutMs: Math.min(
									received
										? 450
										: Math.min(firstTimeoutMs, answerBy - Date.now()),
									remaining,
								),
							})
							received = true
							const value = state?.['position']
							if (
								typeof value === 'number' &&
								Number.isInteger(value) &&
								value >= 0 &&
								value <= 100 &&
								!state['error'] &&
								!state['assumed'] &&
								!state['position_assumed'] &&
								!state['unknown'] &&
								state['position_valid'] !== false &&
								state['ok'] !== false &&
								!state['estimated'] &&
								!state['stale'] &&
								(state['source'] === undefined ||
									state['source'] === 'reported')
							) {
								item.position = value
							}
						} catch (error) {
							// Every device shares one token, so a rejected token
							// belongs to the bridge rather than to this device.
							if (
								error instanceof Error &&
								error.message.startsWith('Bond HTTP 401 ')
							) {
								authError = error
								stop = true
							}
							// Even an HTTP error confirms reachability. Only retry a
							// different address when the entire bridge was unreachable.
							if (
								error instanceof Error &&
								error.message.startsWith('Bond HTTP ')
							)
								received = true
							else if (isBondNetworkFailure(error)) {
								networkError = error
								// Leave the remaining budget for the fallback address.
								if (!received && Date.now() + 50 >= answerBy) return
							}
							// Do not continue a burst against a rate-limited bridge.
							if (
								error instanceof Error &&
								error.message.startsWith('Bond HTTP 429 ')
							)
								stop = true
						}
						if (cursor < positions.length && !stop) await wait(50)
					}
				}
				await Promise.all([worker(900), worker(450)])
				if (authError) throw authError
				// Preserve normal bridge outage handling and persisted cooldown.
				if (!received && networkError) throw networkError
				return { positions }
			},
		})
	}

	const bondApi = {
		getShadePositions,
		async getStatus() {
			const bridges = await listPublicBridges()
			return {
				bridges,
				diagnostics: input.state.bondDiscoveryDiagnostics,
				adopted: bridges.filter((bridge) => bridge.adopted),
				discovered: bridges.filter((bridge) => !bridge.adopted),
			}
		},
		async scan() {
			const discovered = await scanBondBridges(input.state, input.config)
			await upsertDiscoveredBondBridges(input.storage, connectorId, discovered)
			return listPublicBridges()
		},
		adoptBridge(bridgeId: string) {
			return adoptBondBridge(input.storage, connectorId, bridgeId)
		},
		async releaseBridge(bridgeId: string) {
			await releaseBondBridge(input.storage, connectorId, bridgeId)
		},
		async pruneDiscoveredBridges() {
			await pruneNonAdoptedBondBridges(input.storage, connectorId)
			return listPublicBridges()
		},
		async setToken(bridgeId: string, token: string) {
			await requireBondBridge(input.storage, connectorId, bridgeId)
			await saveBondToken({
				storage: input.storage,
				connectorId,
				bridgeId,
				token: token.trim(),
				lastVerifiedAt: new Date().toISOString(),
				lastAuthError: null,
			})
			return requireBondBridge(input.storage, connectorId, bridgeId)
		},
		updateBridgeConnection(
			bridgeId: string,
			connection: { host: string; port?: number },
		) {
			return updateBondBridgeConnection(
				input.storage,
				connectorId,
				bridgeId,
				connection,
			)
		},
		async getBridgeHealth(bridgeId?: string) {
			const bridge = await resolveBridge(bridgeId)
			return getBridgeHealthSnapshot(bridge)
		},
		async getReliabilityStatus(
			inputStatus: {
				bridgeId?: string
				limit?: number
			} = {},
		) {
			const bridge = await resolveBridge(inputStatus.bridgeId)
			const queueState = getQueueState(bridge.bridgeId)
			await syncPersistedCooldown(bridge, queueState)
			const limit =
				inputStatus.limit == null
					? 50
					: Math.max(1, Math.min(200, Math.floor(inputStatus.limit)))
			const paceMs = requestPaceMs()
			const cooldownMs = circuitBreakerCooldownMs()
			return {
				health: await getBridgeHealthSnapshot(bridge),
				config: {
					requestPaceMs: paceMs,
					circuitBreakerCooldownMs: cooldownMs,
					maxCircuitBreakerCooldownMs:
						cooldownMs === 0 ? 0 : maxBondCircuitBreakerCooldownMs,
					coalescesInFlightStateReads: true,
				},
				queue: {
					nextAvailableAt:
						queueState.nextAvailableAt > 0
							? new Date(queueState.nextAvailableAt).toISOString()
							: null,
					cooldownUntil:
						queueState.cooldownUntil > 0
							? new Date(queueState.cooldownUntil).toISOString()
							: null,
				},
				persisted: await getBondReliabilityState(
					input.storage,
					connectorId,
					bridge.bridgeId,
				),
				recentRequestLogs: await listRecentBondRequestLogs({
					storage: input.storage,
					connectorId,
					bridgeId: bridge.bridgeId,
					limit,
				}),
			}
		},
		async fetchBridgeVersion(bridgeId?: string) {
			const bridge = await resolveBridge(bridgeId)
			return await withTrackedBondBridgeRequest({
				bridge,
				operation: 'fetch bridge version',
				request: async (baseUrl) => await bondGetSysVersion({ baseUrl }),
			})
		},
		async getTokenStatus(bridgeId?: string) {
			const bridge = await resolveBridge(bridgeId)
			const existing = await getBondTokenSecret(
				input.storage,
				connectorId,
				bridge.bridgeId,
			)
			const raw = (await withTrackedBondBridgeRequest({
				bridge,
				operation: 'read token status',
				request: async (baseUrl) =>
					await bondGetTokenStatus({
						baseUrl,
						token: existing,
					}),
			})) as Record<string, unknown>
			return stripTokenFields(raw)
		},
		async syncTokenFromBridge(bridgeId?: string) {
			const bridge = bridgeId
				? await requireBondBridge(input.storage, connectorId, bridgeId)
				: await resolveBridge()
			const raw = (await withTrackedBondBridgeRequest({
				bridge,
				operation: 'retrieve token from bridge',
				request: async (baseUrl) =>
					await bondGetTokenStatus({
						baseUrl,
						token: null,
					}),
			})) as Record<string, unknown>
			const token =
				typeof raw['token'] === 'string' ? (raw['token'] as string) : null
			if (!token) {
				throw createBondOperatorError(
					'Bond did not return a token (endpoint may be locked). Unlock in the Bond app or power-cycle the bridge and retry.',
					'token_endpoint_locked',
					{ bond_bridge_id: bridge.bridgeId },
				)
			}
			await saveBondToken({
				storage: input.storage,
				connectorId,
				bridgeId: bridge.bridgeId,
				token,
				lastVerifiedAt: new Date().toISOString(),
				lastAuthError: null,
			})
			return { bridgeId: bridge.bridgeId, stored: true }
		},
		async listDevices(bridgeId?: string) {
			const bridge = await requireAdoptedBridge(bridgeId)
			const token = await requireToken(bridge)
			return await listDeviceSummaries(bridge, token)
		},
		async getDevice(
			bridgeId: string | undefined,
			deviceId: string,
		): Promise<Record<string, unknown>> {
			const bridge = await requireAdoptedBridge(bridgeId)
			const token = await requireToken(bridge)
			return await withTrackedBondBridgeRequest({
				bridge,
				operation: `fetch device ${deviceId}`,
				request: async (baseUrl) =>
					await bondGetDevice({
						baseUrl,
						token,
						deviceId,
					}),
			})
		},
		async getDeviceState(
			bridgeId: string | undefined,
			deviceId: string,
		): Promise<Record<string, unknown>> {
			const bridge = await requireAdoptedBridge(bridgeId)
			const token = await requireToken(bridge)
			return await readDeviceStateWithCoalescing(bridge, token, deviceId)
		},
		async invokeDeviceAction(input: {
			bridgeId?: string
			deviceId?: string
			deviceName?: string
			action: string
			argument?: number | string | boolean | null
		}) {
			const bridge = await requireAdoptedBridge(input.bridgeId)
			const token = await requireToken(bridge)
			const deviceId = await resolveDeviceId(
				bridge,
				token,
				input.deviceId,
				input.deviceName,
			)
			const doc = await withTrackedBondBridgeRequest({
				bridge,
				operation: `fetch device ${deviceId} before action`,
				request: async (baseUrl) =>
					await bondGetDevice({
						baseUrl,
						token,
						deviceId,
					}),
			})
			const rawActions = doc['actions']
			if (!Array.isArray(rawActions) || rawActions.length === 0) {
				throw createBondOperatorError(
					`Bond device "${deviceId}" returned no usable actions list; refusing unvalidated invoke. Use bond_get_device to inspect this device.`,
					'device_actions_unavailable',
					{ bond_bridge_id: bridge.bridgeId },
				)
			}
			const actions = new Set(rawActions.map((entry) => String(entry)))
			if (!actions.has(input.action)) {
				throw createBondOperatorError(
					`Device "${deviceId}" does not advertise action "${input.action}".`,
					'device_action_unsupported',
					{ bond_bridge_id: bridge.bridgeId },
				)
			}
			const operation = `invoke device ${deviceId} action ${input.action}`
			try {
				return await withTrackedBondBridgeRequest({
					bridge,
					operation,
					request: async (baseUrl) =>
						await bondInvokeDeviceAction({
							baseUrl,
							token,
							deviceId,
							action: input.action,
							argument: input.argument,
						}),
				})
			} catch (error) {
				if (
					input.action === 'SetPosition' &&
					typeof input.argument === 'number' &&
					isBondTransientNetworkFailure(error)
				) {
					try {
						const state = await bondApi.getDeviceState(
							bridge.bridgeId,
							deviceId,
						)
						if (isBondPositionStateReached(state, input.argument)) {
							return {
								confirmed: true,
								recoveredFrom: 'transient_action_network_failure',
								state,
							}
						}
					} catch {
						// Preserve the action failure; the follow-up read is only diagnostic.
					}
				}
				throw error
			}
		},
		async shadeOpen(input: {
			bridgeId?: string
			deviceId?: string
			deviceName?: string
		}) {
			return await bondApi.invokeDeviceAction({
				bridgeId: input.bridgeId,
				deviceId: input.deviceId,
				deviceName: input.deviceName,
				action: 'Open',
			})
		},
		async shadeClose(input: {
			bridgeId?: string
			deviceId?: string
			deviceName?: string
		}) {
			return await bondApi.invokeDeviceAction({
				bridgeId: input.bridgeId,
				deviceId: input.deviceId,
				deviceName: input.deviceName,
				action: 'Close',
			})
		},
		async shadeStop(input: {
			bridgeId?: string
			deviceId?: string
			deviceName?: string
		}) {
			return await bondApi.invokeDeviceAction({
				bridgeId: input.bridgeId,
				deviceId: input.deviceId,
				deviceName: input.deviceName,
				action: 'Stop',
			})
		},
		async shadeSetPosition(input: {
			bridgeId?: string
			deviceId?: string
			deviceName?: string
			position: number
		}) {
			return await bondApi.invokeDeviceAction({
				bridgeId: input.bridgeId,
				deviceId: input.deviceId,
				deviceName: input.deviceName,
				action: 'SetPosition',
				argument: input.position,
			})
		},
		async listGroups(bridgeId?: string) {
			const bridge = await requireAdoptedBridge(bridgeId)
			const token = await requireToken(bridge)
			return await withTrackedBondBridgeRequest({
				bridge,
				operation: 'list groups',
				request: async (baseUrl) => {
					const ids = await bondListGroupIds({ baseUrl, token })
					return await mapPool(ids, 6, async (groupId) => {
						const doc = await bondGetGroup({ baseUrl, token, groupId })
						return summarizeGroup(groupId, doc)
					})
				},
			})
		},
		async getGroup(bridgeId: string | undefined, groupId: string) {
			const bridge = await requireAdoptedBridge(bridgeId)
			const token = await requireToken(bridge)
			return await withTrackedBondBridgeRequest({
				bridge,
				operation: `fetch group ${groupId}`,
				request: async (baseUrl) =>
					await bondGetGroup({
						baseUrl,
						token,
						groupId,
					}),
			})
		},
		async getGroupState(bridgeId: string | undefined, groupId: string) {
			const bridge = await requireAdoptedBridge(bridgeId)
			const token = await requireToken(bridge)
			return await withTrackedBondBridgeRequest({
				bridge,
				operation: `fetch group ${groupId} state`,
				request: async (baseUrl) =>
					await bondGetGroupState({
						baseUrl,
						token,
						groupId,
					}),
			})
		},
		async invokeGroupAction(input: {
			bridgeId?: string
			groupId: string
			action: string
			argument?: number | string | boolean | null
		}) {
			const bridge = await requireAdoptedBridge(input.bridgeId)
			const token = await requireToken(bridge)
			const doc = await withTrackedBondBridgeRequest({
				bridge,
				operation: `fetch group ${input.groupId} before action`,
				request: async (baseUrl) =>
					await bondGetGroup({
						baseUrl,
						token,
						groupId: input.groupId,
					}),
			})
			const rawActions = doc['actions']
			if (!Array.isArray(rawActions) || rawActions.length === 0) {
				throw createBondOperatorError(
					`Bond group "${input.groupId}" returned no usable actions list; refusing unvalidated invoke. Use bond_get_group to inspect this group.`,
					'group_actions_unavailable',
					{ bond_bridge_id: bridge.bridgeId },
				)
			}
			const actions = new Set(rawActions.map((entry) => String(entry)))
			if (!actions.has(input.action)) {
				throw createBondOperatorError(
					`Group "${input.groupId}" does not advertise action "${input.action}".`,
					'group_action_unsupported',
					{ bond_bridge_id: bridge.bridgeId },
				)
			}
			return await withTrackedBondBridgeRequest({
				bridge,
				operation: `invoke group ${input.groupId} action ${input.action}`,
				request: async (baseUrl) =>
					await bondInvokeGroupAction({
						baseUrl,
						token,
						groupId: input.groupId,
						action: input.action,
						argument: input.argument,
					}),
			})
		},
	}
	return bondApi
}
