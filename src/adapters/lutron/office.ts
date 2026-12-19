import { generateKeyPairSync, sign } from 'node:crypto'
import type { LutronZoneStatus } from './types.ts'

export const officeProcessor = 'lutron-192-168-0-41'
export const officeIds = new Set([
	'595',
	'559',
	'547',
	'495',
	'512',
	'524',
	'1194',
	'755',
	'611',
	'1166',
	'1396',
])
type Status = Pick<LutronZoneStatus, 'level' | 'switchedLevel'>
type Report = (id: string, status: Status) => void
type Listen = (report: Report, ready: () => void) => Promise<void>

// A fixed destination, never supplied by a tool caller. Only a timestamped
// invalidation leaves the connector. The verification key travels over MCP.
export function officeNotifier() {
	const { publicKey, privateKey } = generateKeyPairSync('ec', {
		namedCurve: 'prime256v1',
	})
	return {
		verifyKey: publicKey
			.export({ format: 'der', type: 'spki' })
			.toString('base64'),
		async notify() {
			const stamp = String(Date.now())
			const signature = sign('sha256', Buffer.from('desk-refresh:' + stamp), {
				key: privateKey,
				dsaEncoding: 'ieee-p1363',
			}).toString('base64')
			const response = await fetch(
				'https://desk-frame--kentcdodds.kody.run/api/office-event',
				{
					method: 'POST',
					redirect: 'error',
					signal: AbortSignal.timeout(8000),
					headers: { 'x-office-time': stamp, 'x-office-signature': signature },
				},
			)
			await response.body?.cancel()
			return response.status
		},
	}
}

export function createOfficeWatch(listen: Listen, delivery = officeNotifier()) {
	const values = new Map<string, Status>()
	let running = false,
		subscribed = false,
		lastRead = 0,
		lastPush = 0,
		lastStatus = 0,
		updates = 0,
		reconnects = 0
	let scheduled: NodeJS.Timeout | undefined
	let sequence = 0
	let lastError = ''

	function push(delay = 120) {
		clearTimeout(scheduled)
		const current = ++sequence
		scheduled = setTimeout(async () => {
			const status = await delivery.notify().catch(() => 0)
			if (current !== sequence) return
			lastStatus = status
			if (status === 204) lastPush = Date.now()
			else if (subscribed && Date.now() - lastRead < 900000)
				push(status === 401 ? 30000 : 5000)
		}, delay)
		scheduled.unref()
	}
	function report(id: string, status: Status) {
		if (!officeIds.has(id)) return
		const prior = values.get(id)
		values.set(id, status)
		if (
			subscribed &&
			(prior?.level !== status.level ||
				prior?.switchedLevel !== status.switchedLevel)
		) {
			updates++
			push()
		}
	}
	async function run() {
		if (running) return
		running = true
		while (Date.now() - lastRead < 900000) {
			values.clear()
			try {
				await listen(report, () => {
					lastError = ''
					subscribed = true
					push()
				})
			} catch (error) {
				lastError =
					error instanceof Error &&
					['Office not found', 'Office mapping changed'].includes(error.message)
						? error.message
						: error instanceof Error
							? error.name
							: 'Disconnected'
				// A failed or incomplete subscription never supplies a dark reading.
			}
			subscribed = false
			values.clear()
			reconnects++
			await new Promise((resolve) => setTimeout(resolve, 15000).unref())
		}
		running = false
	}
	return () => {
		lastRead = Date.now()
		void run()
		return {
			zones: subscribed
				? [...values].map(([zoneId, status]) => ({
						processorId: officeProcessor,
						areaId: '32',
						areaName: 'Office',
						zoneId,
						status,
					}))
				: [],
			watch: {
				subscribed,
				verifyKey: delivery.verifyKey,
				lastError,
				lastPush,
				lastStatus,
				updates,
				reconnects,
			},
		}
	}
}
