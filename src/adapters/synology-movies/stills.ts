import { MissingShare, type library } from './library.ts'

export type StillGrant = {
	kind: 'stills' | 'extend'
	album: string
	count: number
	next: string
	until: number
}
type Read = ReturnType<typeof library>['photo']
type Frame = Awaited<ReturnType<Read>>
type Lease = StillGrant & { checkAt: number }

// Scope caches to this binding and listener. Every hit still requires a live
// lease. Count in-flight work separately from retained JPEGs.
export function stills(
	read: Read | undefined,
	now: () => number,
	redeem: (ticket: string) => Promise<StillGrant | null>,
) {
	const leases = new Map<string, Lease>()
	const cache = new Map<string, { frame: Frame; until: number }>()
	const pending = new Map<string, Promise<Frame>>()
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
			/^hr1_[a-f0-9]{64}$/.test(g.next) &&
			Number.isSafeInteger(g.until) &&
			g.until > now() &&
			g.until <= now() + 60000
		)
	}
	function register(id: string, g: StillGrant) {
		for (const [key, value] of leases)
			if (value.until <= now()) leases.delete(key)
		if (!read || leases.size >= 256 || !valid(g)) throw Error()
		leases.set(id, { ...g, checkAt: now() + 15000 })
	}
	async function renew(lease: Lease) {
		const deadline = lease.until
		lease.checkAt = deadline
		try {
			const g = await redeem(lease.next)
			// The share disappeared while this exchange was in flight.
			if (lease.until !== deadline) return
			if (
				!g ||
				g.kind !== 'extend' ||
				!valid(g) ||
				g.album !== lease.album ||
				g.count !== lease.count ||
				now() >= deadline
			)
				lease.until = 0
			else Object.assign(lease, g, { checkAt: now() + 15000 })
		} catch {
			/* An indeterminate exchange cannot extend or replay this proof. */
		}
	}
	function drop(key: string) {
		const hit = cache.get(key)
		if (hit && cache.delete(key)) bytes -= hit.frame?.bytes.length ?? 0
	}
	function revoke(album: string) {
		for (const lease of leases.values())
			if (lease.album === album) lease.until = 0
		for (const key of cache.keys()) if (key.startsWith(album + ':')) drop(key)
	}
	function load(lease: Lease, position: number) {
		const { album } = lease
		const key = album + ':' + position
		const hit = cache.get(key)
		if (hit && hit.until > now()) return Promise.resolve(hit.frame)
		const started = pending.get(key)
		if (started) return started
		if (!read || pending.size >= 12) throw Error()
		const until = now() + 10000
		const result = run(() => {
			if (lease.until <= now()) throw Error()
			return read(album, position)
		})
			.then((frame) => {
				if (now() >= until || now() >= lease.until) return frame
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
		pending.set(key, result)
		return result
	}
	async function get(id: string, raw: string) {
		const lease = leases.get(id)
		if (
			!lease ||
			lease.until <= now() ||
			!/^(0|[1-9]\d{0,5})$/.test(raw) ||
			Number(raw) >= lease.count
		)
			return undefined
		if (now() >= lease.checkAt) void renew(lease)
		try {
			const frame = await load(lease, Number(raw))
			return now() < lease.until ? frame : undefined
		} catch (error) {
			if (!(error instanceof MissingShare)) throw error
			revoke(lease.album)
			return undefined
		}
	}
	return { register, get }
}
