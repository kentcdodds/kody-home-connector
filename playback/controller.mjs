// Serialize observation and effects per physical receiver. A timeout or
// revocation fences an operation immediately, even while its I/O is pending.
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
				if (!valid(cmd.stamp)) throw Error()
				streams.set(peer, { ...cmd, current })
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
