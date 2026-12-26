// Serialize observation and effects per physical receiver. A timeout or
// revocation fences an operation immediately, even while its I/O is pending.
import { allowance } from './pacing.mjs'
import { valid } from './limits.mjs'
export function roomController(output, streams, peer) {
	let tail = Promise.resolve()
	let epoch = 0
	return (op, args, alive) => {
		if (op === 'revoke') {
			epoch++
			streams.delete(peer)
			return Promise.resolve(true)
		}
		const generation = epoch
		const current = () => generation === epoch && alive()
		const run = async () => {
			if (!current()) throw Error()
			if (op === 'inspect') return output.inspect()
			if (op !== 'apply') throw Error()
			const cmd = args[2]
			if (cmd.stop) streams.delete(peer)
			else {
				const previous = streams.get(peer)
				if (
					!valid(cmd.stamp) ||
					(cmd.priorUntil &&
						(!previous ||
							previous.until !== cmd.priorUntil ||
							!valid(previous.stamp) ||
							!previous.current()))
				)
					throw Error()
				const same = previous && previous.path === cmd.path
				const pace = same ? previous.pace : allowance(cmd.ms)
				if (same) {
					if (
						previous.media?.size !== cmd.media?.size ||
						previous.media?.typeMime !== cmd.media?.typeMime ||
						previous.media?.url !== cmd.media?.url
					)
						throw Error()
					const moving =
						cmd.playing &&
						previous.playing &&
						cmd.intent !== 'seek' &&
						cmd.intent !== 'chapter'
					pace.observe(
						moving ? cmd.observedMs : cmd.ms,
						moving,
						['play', 'seek', 'chapter'].includes(cmd.intent),
					)
				}
				streams.set(peer, { ...cmd, current, pace })
			}
			const mine = streams.get(peer)
			try {
				await output.apply(...args, current)
				if (!current()) throw Error()
				return true
			} catch {
				if (streams.get(peer) === mine) streams.delete(peer)
				throw Error()
			}
		}
		const result = tail.then(run)
		tail = result.catch(() => {})
		return result
	}
}
