// Copy only image coding segments, including multiple scans. Discard APPn
// (EXIF, location, embedded thumbnails, XMP, ICC) and COM everywhere.
export function clean(input: Uint8Array, edge = 2560) {
	const fail = () => {
		throw new Error('Invalid preview')
	}
	if (input.length > 6000000 || input[0] !== 255 || input[1] !== 216) fail()
	const out = new Uint8Array(input.length)
	out.set([255, 216])
	let at = 2,
		n = 2,
		frame = false,
		scan = false
	const copy = (end: number) => {
		out.set(input.subarray(at, end), n)
		n += end - at
		at = end
	}
	while (at < input.length) {
		if (input[at] !== 255) fail()
		// Any number of fill bytes may come before a marker.
		while (input[at + 1] === 255) at++
		const marker = input[at + 1]
		if (marker === 217 && frame && scan) {
			copy(at + 2)
			return out.slice(0, n)
		}
		const length = input[at + 2] * 256 + input[at + 3],
			end = at + length + 2
		if (!Number.isFinite(length) || length < 2 || end > input.length) fail()
		if (marker === 254 || (marker >= 224 && marker <= 239)) {
			at = end
			continue
		}
		if (![192, 194, 196, 219, 221, 218].includes(marker)) fail()
		if (marker === 192 || marker === 194) {
			const h = input[at + 5] * 256 + input[at + 6],
				w = input[at + 7] * 256 + input[at + 8]
			if (frame || !w || !h || w > edge || h > edge || w * h > 5000000) fail()
			frame = true
		}
		copy(end)
		if (marker === 218) {
			if (!frame) fail()
			scan = true
			let j = at
			while (j < input.length) {
				if (input[j] !== 255) {
					j++
					continue
				}
				const next = input[j + 1]
				if (next !== 0 && (next < 208 || next > 215)) break
				j += 2
			}
			copy(j)
		}
	}
	throw new Error('Truncated preview')
}
