// Use the same monotonic epoch in the supervisor and its network thread.
export const elapsed = () => Number(process.hrtime.bigint() / 1000000n)
export function deadline(until, wall = Date.now(), mono = elapsed()) {
	if (!Number.isSafeInteger(until) || until <= wall || until > wall + 10000)
		throw Error()
	return { until, offset: wall - mono, limit: mono + (until - wall) }
}
export function valid(stamp, wall = Date.now(), mono = elapsed()) {
	return (
		mono < stamp.limit &&
		wall < stamp.until &&
		Math.abs(wall - mono - stamp.offset) < 1000
	)
}
export async function bytes(reply, limit = 1048576) {
	const reader = reply.body?.getReader()
	if (!reader) throw Error()
	try {
		const length = Number(reply.headers.get('content-length') ?? 0)
		if (
			!reply.ok ||
			!Number.isSafeInteger(length) ||
			length < 0 ||
			length > limit
		)
			throw Error()
		let data = Buffer.alloc(Math.min(limit, length || 4096))
		let total = 0
		for (;;) {
			const { value, done } = await reader.read()
			if (done) return data.subarray(0, total)
			if (value.byteLength > limit - total) throw Error()
			if (total + value.byteLength > data.length) {
				const next = Buffer.alloc(
					Math.min(limit, Math.max(data.length * 2, total + value.byteLength)),
				)
				data.copy(next, 0, 0, total)
				data = next
			}
			data.set(value, total)
			total += value.byteLength
		}
	} catch {
		void reader.cancel().catch(() => {})
		throw Error('Invalid playback response')
	} finally {
		reader.releaseLock()
	}
}
export async function json(reply) {
	return JSON.parse((await bytes(reply)).toString('utf8'))
}
