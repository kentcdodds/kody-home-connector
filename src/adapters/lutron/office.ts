import { randomUUID } from 'node:crypto'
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
export const groups = [
	['32', 'Office', officeIds],
	['967', 'Exterior Lights', new Set(['1061', '1082', '1508'])],
	['1210', 'Apartment', new Set(['1231'])],
	['1240', 'Basement Family Rm', new Set(['1261'])],
] as const
export const sceneIds = new Set(['329', '333', '369'])
const allowed = new Set(groups.flatMap(([, , ids]) => [...ids]))
type Listen = (
	report: Report,
	ready: (probe: () => Promise<boolean>) => void,
	scene: (id: string) => void,
) => Promise<void>
type Payload = Record<string, unknown>
export function createOfficeWatch(
	listen: Listen,
	delivery: { notify: (payload: Payload) => Promise<number> },
) {
	const values = new Map<string, Status>()
	let probe: (() => Promise<boolean>) | undefined
	let running = false,
		subscribed = false,
		lastPush = 0,
		lastStatus = 0,
		updates = 0,
		reconnects = 0,
		lastError = ''
	let scheduled: NodeJS.Timeout | undefined
	let before: Record<string, number> | undefined
	let sending = false
	const pending: Payload[] = []
	async function drain() {
		if (sending) return
		sending = true
		while (pending.length) {
			const item = pending[0]!
			const status = await delivery.notify(item).catch(() => 0)
			lastStatus = status
			if (status === 204) lastPush = Date.now()
			else if (
				Date.now() - Number(item['at']) < 90000 &&
				pending.length === 1
			) {
				await new Promise((resolve) => setTimeout(resolve, 5000).unref())
				continue
			}
			if (pending[0] === item) pending.shift()
		}
		sending = false
	}
	function emit(fields: Payload) {
		if (pending.length >= 32) pending.shift()
		pending.push({ ...fields, at: Date.now(), id: randomUUID() })
		void drain()
	}
	function levels() {
		const result: Record<string, number> = {}
		for (const [id, s] of values) {
			const n =
				s.level ??
				(s.switchedLevel === 'On' ? 100 : s.switchedLevel === 'Off' ? 0 : null)
			if (n != null) result[id] = n
		}
		return result
	}
	function flush() {
		clearTimeout(scheduled)
		if (before) emit({ kind: 'levels', before, after: levels() })
		before = undefined
	}
	function report(id: string, status: Status) {
		if (!allowed.has(id)) return
		const prior = values.get(id)
		if (
			subscribed &&
			prior &&
			(prior.level !== status.level ||
				prior.switchedLevel !== status.switchedLevel)
		) {
			updates++
			if (!before) {
				before = levels()
				scheduled = setTimeout(flush, 120).unref()
			}
		}
		values.set(id, status)
	}
	async function run() {
		if (running) return
		running = true
		for (;;) {
			try {
				await listen(
					report,
					(check) => {
						probe = check
						lastError = ''
						subscribed = true
						emit({ kind: 'connection', connected: true })
					},
					(buttonId) => {
						if (subscribed && sceneIds.has(buttonId))
							emit({ kind: 'scene', buttonId })
					},
				)
			} catch (error) {
				lastError = error instanceof Error ? error.name : 'Disconnected'
			}
			flush()
			if (subscribed) emit({ kind: 'connection', connected: false })
			subscribed = false
			probe = undefined
			lastStatus = 0
			values.clear()
			reconnects++
			await new Promise((resolve) => setTimeout(resolve, 15000).unref())
		}
	}
	function read() {
		void run()
		return {
			zones: subscribed
				? [...values]
						.filter(([id]) => officeIds.has(id))
						.map(([zoneId, status]) => ({
							processorId: officeProcessor,
							areaId: '32',
							areaName: 'Office',
							zoneId,
							status,
						}))
				: [],
			watch: {
				subscribed,
				lastError,
				lastPush,
				lastStatus,
				updates,
				reconnects,
			},
		}
	}
	return Object.assign(read, {
		async verified() {
			void run()
			const current = probe
			const live = !!current && (await current()) && current === probe
			// While connecting, or after a failed check, report the connection
			// state without any levels.
			const result = read()
			if (live) return result
			return { zones: [], watch: { ...result.watch, subscribed: false } }
		},
		announce() {
			if (subscribed) emit({ kind: 'connection', connected: true })
		},
	})
}
