import type { localGrants } from './local-grants.ts'
import { MissingPairing, MissingShare, type library } from './library.ts'

export type StillGrant = {
	kind: 'stills' | 'extend'
	album: string
	count: number
	next: string
	refresh?: boolean
	until: number
}
type Read = ReturnType<typeof library>['photo']
type Frame = Awaited<ReturnType<Read>>
type Lease = StillGrant & { checkAt: number; removed?: boolean }

// Scope caches to this binding and listener. Every hit still requires a live
// lease. Count in-flight work separately from retained JPEGs.
export function stills(
	read: Read | undefined,
	now: () => number,
	redeem: (ticket: string) => Promise<StillGrant | null>,
	journal?: ReturnType<typeof localGrants>,
) {
	const leases = new Map<string, Lease>()
	const cache = new Map<string, { frame: Frame; until: number }>()
	const pending = new Map<
		string,
		{ result: Promise<Frame>; holders: Set<Lease> }
	>()
	let bytes = 0
	let active = 0
	const waiting: Array<() => void> = []
	async function run(fetchFrame: () => Promise<Frame>) {
		if (active >= 4) await new Promise<void>((resolve) => waiting.push(resolve))
		else active++
		try {
			return await fetchFrame()
		} finally {
			const next = waiting.shift()
			if (next) next()
			else active--
		}
	}
	function valid(g: StillGrant) {
		return (
			/^[a-f0-9]{64}$/.test(g.album) &&
			Number.isSafeInteger(g.count) &&
			g.count > 0 &&
			g.count <= 1000000 &&
			/^h[rc]1_[a-f0-9]{64}$/.test(g.next) &&
			Number.isSafeInteger(g.until) &&
			g.until > now()
		)
	}
	// Clamp instead of refusing, because the authority's clock can run ahead.
	function lease(g: StillGrant): Lease {
		return {
			...g,
			until: Math.min(
				g.until,
				now() + (g.next.startsWith('hc1_') ? 12 * 3600000 : 45000),
			),
			checkAt: now() + 15000,
		}
	}
	for (const [id, g] of journal?.load() ?? []) {
		if (
			leases.size < 256 &&
			/^[a-f0-9]{64}$/.test(id) &&
			valid(g) &&
			g.next.startsWith('hc1_')
		)
			leases.set(id, { ...lease(g), checkAt: now() })
	}
	function persist() {
		journal?.save(
			[...leases].filter(
				([, g]) => g.until > now() && g.next.startsWith('hc1_'),
			),
		)
	}
	function register(id: string, g: StillGrant) {
		for (const [key, value] of leases)
			if (value.until <= now()) leases.delete(key)
		if (!read || leases.size >= 256 || !valid(g)) throw Error()
		leases.set(id, lease(g))
		if (g.next.startsWith('hc1_')) persist()
	}
	async function renew(held: Lease) {
		const deadline = held.until
		const stale = held.refresh
		const local = held.next.startsWith('hc1_')
		held.checkAt = deadline
		try {
			const g = await redeem(held.next)
			// The share disappeared while this exchange was in flight.
			if (held.until !== deadline) return
			if (
				!g ||
				g.kind !== 'extend' ||
				!valid(g) ||
				g.album !== held.album ||
				g.count !== held.count ||
				now() >= deadline
			) {
				held.until = 0
				held.removed = local && g === null
			} else {
				const refresh = held.refresh || g.refresh
				Object.assign(held, lease(g), { refresh })
			}
			if (local && (held.until !== deadline || stale !== held.refresh))
				persist()
		} catch {
			// Only a read-only status handle is repeatable. A lost one-use
			// exchange still expires at its original short deadline.
			if (local) held.checkAt = now() + 15000
		}
	}
	function drop(key: string) {
		const hit = cache.get(key)
		if (hit && cache.delete(key)) bytes -= hit.frame?.bytes.length ?? 0
	}
	// Without an album, end every lease on this listener.
	function revoke(album?: string) {
		for (const held of leases.values())
			if (!album || held.album === album) {
				held.until = 0
				held.removed = true
			}
		persist()
		for (const key of cache.keys())
			if (!album || key.startsWith(album + ':')) drop(key)
	}
	function load(lease: Lease, position: number, videoStill: boolean) {
		const { album } = lease
		const key =
			album + ':' + lease.count + ':' + position + (videoStill ? ':still' : '')
		const hit = cache.get(key)
		if (hit && hit.until > now()) return Promise.resolve(hit.frame)
		const started = pending.get(key)
		if (started) {
			started.holders.add(lease)
			return started.result
		}
		if (!read || pending.size >= 12) throw Error()
		const until = now() + 10000
		// Callers share this read. It stays wanted while any of them has access.
		const holders = new Set([lease])
		const wanted = () => [...holders].some((held) => held.until > now())
		const result = run(() => {
			if (!wanted()) throw Error()
			return read(album, position, videoStill)
		})
			.then((frame) => {
				if (now() >= until || !wanted()) return frame
				drop(key)
				cache.set(key, { frame, until })
				setTimeout(() => {
					if (cache.get(key)?.until === until) drop(key)
				}, until - now()).unref()
				bytes += frame?.bytes.length ?? 0
				while (bytes > 24000000 || cache.size > 64) {
					const first = cache.keys().next().value!
					drop(first)
				}
				return frame
			})
			.finally(() => pending.delete(key))
		pending.set(key, { result, holders })
		return result
	}
	function authorize(id: string, raw: string, playback = false) {
		const lease = leases.get(id)
		if (
			!lease ||
			lease.until <= now() ||
			!/^(0|[1-9]\d{0,5})$/.test(raw) ||
			Number(raw) >= lease.count
		)
			return undefined
		if (now() >= lease.checkAt) void renew(lease)
		if (lease.refresh && !playback) return undefined
		return lease
	}
	async function get(id: string, raw: string, videoStill: boolean) {
		const lease = authorize(id, raw)
		if (!lease) {
			// Legacy leases report a known removal on the detecting request
			// only. Local policy refusals arrive between requests.
			const prior = leases.get(id)
			return prior?.removed && prior.next.startsWith('hc1_')
				? ('removed' as const)
				: undefined
		}
		try {
			const frame = await load(lease, Number(raw), videoStill)
			return !lease.refresh && now() < lease.until ? frame : undefined
		} catch (error) {
			if (!(error instanceof MissingShare)) throw error
			revoke(error instanceof MissingPairing ? undefined : lease.album)
			return 'removed' as const
		}
	}
	return { register, get, authorize, revoke }
}
