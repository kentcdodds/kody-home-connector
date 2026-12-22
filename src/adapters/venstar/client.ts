import {
	type VenstarControlRequest,
	type VenstarControlResponse,
	type VenstarInfoResponse,
	type VenstarManagedThermostat,
	type VenstarRuntimesResponse,
	type VenstarSensorsResponse,
	type VenstarSettingsRequest,
	type VenstarSettingsResponse,
} from './types.ts'

const venstarRequestTimeoutMs = 5_000
type VenstarThermostatConfig = Pick<VenstarManagedThermostat, 'ip'>

function buildThermostatBaseUrl(
	thermostat: Pick<VenstarManagedThermostat, 'ip'>,
) {
	const normalized = thermostat.ip.trim().replace(/^https?:\/\//i, '')
	return `http://${normalized.replace(/\/$/, '')}`
}

function buildThermostatUrl(
	thermostat: Pick<VenstarManagedThermostat, 'ip'>,
	pathname: string,
) {
	const path = pathname.startsWith('/') ? pathname : `/${pathname}`
	return `${buildThermostatBaseUrl(thermostat)}${path}`
}

function createFormBody(payload: Record<string, string | number | boolean>) {
	const params = new URLSearchParams()
	for (const [key, value] of Object.entries(payload)) {
		params.set(key, String(value))
	}
	return params.toString()
}

async function parseJsonResponse<T>(response: Response, label: string) {
	if (!response.ok) {
		throw new Error(`${label} failed with status ${response.status}.`)
	}
	return (await response.json()) as T
}

async function fetchWithTimeout(input: {
	url: string
	init?: RequestInit
	label: string
}) {
	let response: Response
	const controller = new AbortController()
	const timeout = setTimeout(() => controller.abort(), venstarRequestTimeoutMs)
	try {
		response = await fetch(input.url, {
			...input.init,
			signal: controller.signal,
		})
	} catch (error) {
		if (
			error instanceof Error &&
			(error.name === 'TimeoutError' || error.name === 'AbortError')
		) {
			throw new Error(
				`${input.label} timed out after ${venstarRequestTimeoutMs}ms.`,
			)
		}
		throw error
	} finally {
		clearTimeout(timeout)
	}
	return response
}

export async function fetchVenstarInfo(
	thermostat: VenstarThermostatConfig,
): Promise<VenstarInfoResponse> {
	const response = await fetchWithTimeout({
		url: buildThermostatUrl(thermostat, '/query/info'),
		label: 'Venstar info request',
	})
	return await parseJsonResponse<VenstarInfoResponse>(
		response,
		'Venstar info request',
	)
}

export async function fetchVenstarSensors(
	thermostat: VenstarThermostatConfig,
): Promise<VenstarSensorsResponse> {
	const response = await fetchWithTimeout({
		url: buildThermostatUrl(thermostat, '/query/sensors'),
		label: 'Venstar sensors request',
	})
	return await parseJsonResponse<VenstarSensorsResponse>(
		response,
		'Venstar sensors request',
	)
}

export async function fetchVenstarRuntimes(
	thermostat: VenstarThermostatConfig,
): Promise<VenstarRuntimesResponse> {
	const response = await fetchWithTimeout({
		url: buildThermostatUrl(thermostat, '/query/runtimes'),
		label: 'Venstar runtimes request',
	})
	return await parseJsonResponse<VenstarRuntimesResponse>(
		response,
		'Venstar runtimes request',
	)
}

export async function postVenstarControl(
	thermostat: VenstarThermostatConfig,
	payload: VenstarControlRequest,
): Promise<VenstarControlResponse> {
	const mappedPayload: Record<string, string | number | boolean> = {}
	if (payload.mode != null) mappedPayload['mode'] = payload.mode
	if (payload.fan != null) mappedPayload['fan'] = payload.fan
	if (payload.heattemp != null) mappedPayload['heattemp'] = payload.heattemp
	if (payload.cooltemp != null) mappedPayload['cooltemp'] = payload.cooltemp
	const response = await fetchWithTimeout({
		url: buildThermostatUrl(thermostat, '/control'),
		label: 'Venstar control request',
		init: {
			method: 'POST',
			headers: {
				'Content-Type': 'application/x-www-form-urlencoded',
			},
			body: createFormBody(mappedPayload),
		},
	})
	return await parseJsonResponse<VenstarControlResponse>(
		response,
		'Venstar control request',
	)
}

export async function postVenstarSettings(
	thermostat: VenstarThermostatConfig,
	payload: VenstarSettingsRequest,
): Promise<VenstarSettingsResponse> {
	const mappedPayload: Record<string, string | number | boolean> = {}
	if (payload.away != null) mappedPayload['away'] = payload.away
	if (payload.schedule != null) mappedPayload['schedule'] = payload.schedule
	if (payload.tempunits != null) mappedPayload['tempunits'] = payload.tempunits
	// Venstar reports measured humidity in hum. Only *_setpoint changes a target.
	// https://developer.venstar.com/documentation/#settings
	if (payload.humidify != null) {
		const value = payload.humidify
		if (!Number.isInteger(value) || value < 0 || value > 60)
			throw new RangeError(
				'Humidify target must be a whole percentage from 0 to 60.',
			)
		mappedPayload['hum_setpoint'] = value
	}
	if (payload.dehumidify != null) {
		const value = payload.dehumidify
		if (!Number.isInteger(value) || value < 25 || value > 99)
			throw new RangeError(
				'Dehumidify target must be a whole percentage from 25 to 99.',
			)
		mappedPayload['dehum_setpoint'] = value
	}
	const response = await fetchWithTimeout({
		url: buildThermostatUrl(thermostat, '/settings'),
		label: 'Venstar settings request',
		init: {
			method: 'POST',
			headers: {
				'Content-Type': 'application/x-www-form-urlencoded',
			},
			body: createFormBody(mappedPayload),
		},
	})
	return await parseJsonResponse<VenstarSettingsResponse>(
		response,
		'Venstar settings request',
	)
}
