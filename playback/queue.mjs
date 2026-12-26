// Order is a list of stable occurrence numbers, including played history.
// Equal catalog IDs are distinct. Only upcoming occurrences are shuffled.
export function initialize(s) {
	s.repeat ??= 'off'
	s.shuffle ??= false
	s.order ??= s.queue.map((_, i) => i)
	s.original ??= s.order.slice()
	return s
}
function reorder(s, from, randomize) {
	const tail = s.order.slice(from)
	if (randomize) {
		for (let i = tail.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1))
			;[tail[i], tail[j]] = [tail[j], tail[i]]
		}
		if (tail.length > 1 && tail.every((n, i) => n === s.order[from + i]))
			tail.push(tail.shift())
	} else {
		tail.sort((a, b) => s.original.indexOf(a) - s.original.indexOf(b))
	}
	const byOccurrence = new Map(s.order.map((key, i) => [key, s.queue[i]]))
	s.order.splice(from, tail.length, ...tail)
	s.queue = s.order.map((key) => byOccurrence.get(key))
}
export function shuffle(s, enabled) {
	if (s.shuffle === enabled) return
	if (enabled) s.original = s.order.slice()
	s.shuffle = enabled
	reorder(s, s.index + 1, enabled)
}
export function transition(s, action, value, position) {
	const natural = action === 'ended'
	if (natural && s.sleepEnd) return false
	let index = s.index
	let restart = false
	if (natural && s.repeat === 'one') restart = true
	else if (action === 'previous') {
		if (s.ms >= 3000 || index === 0) restart = true
		else index--
	} else if (action === 'select') {
		if (!Number.isInteger(value) || value <= index || value >= s.queue.length)
			return false
		index++
		for (const list of [s.queue, s.order])
			list.splice(index, 0, list.splice(value, 1)[0])
	} else if (++index === s.queue.length) {
		if (s.repeat !== 'queue') return false
		index = 0
		restart = true
		if (s.shuffle) reorder(s, 0, true)
	}
	delete s.undo
	s.previous = { item: s.item, index: s.index, duration: s.duration, ms: s.ms }
	s.index = index
	s.item = s.queue[index]
	s.ms = restart || s.item === s.previous.item ? 0 : position(s.player, s.item)
	if (natural) s.playing = true
	return true
}

// The editor can only remove or permute upcoming occurrences under a revision.
// It cannot introduce item IDs or move history into the future.
export function editUpcoming(s, indices) {
	if (
		!Array.isArray(indices) ||
		indices.length > s.queue.length - s.index - 1 ||
		new Set(indices).size !== indices.length ||
		!indices.every(
			(n) => Number.isInteger(n) && n > s.index && n < s.queue.length,
		)
	)
		return false
	const { order, original, index, queue } = s
	s.undo = { order, original, index, queue }
	const keep = indices.length
		? [...order.keys()].slice(0, index + 1).concat(indices)
		: [index]
	s.queue = keep.map((i) => queue[i])
	s.order = keep.map((i) => order[i])
	s.original = original.filter((n) => s.order.includes(n))
	if (!indices.length) s.index = 0
	return true
}
