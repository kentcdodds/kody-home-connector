// Non-fragmented AAC audiobooks. Read only the movie index and top-level
// box headers through the same scoped range reader. Never infer audio time
// from average bitrate. Cap both the index and work on untrusted lengths.
function check(ok) {
	if (!ok) throw Error()
}
function boxes(buffer, type) {
	const result = []
	for (let p = 0; p < buffer.length; ) {
		const n = buffer.readUInt32BE(p)
		check(n >= 8 && p + n <= buffer.length)
		if (buffer.toString('latin1', p + 4, p + 8) === type) {
			check(result.length < 64)
			result.push(buffer.subarray(p + 8, p + n))
		}
		p += n
	}
	return result
}
function one(buffer, type) {
	const matches = boxes(buffer, type)
	check(matches.length === 1)
	return matches[0]
}
export async function aacIndex(size, read) {
	check(size <= 0xffffffff)
	let moov
	for (let at = 0, i = 0; at < size; i++) {
		check(i < 32)
		const header = await read(at, 8)
		const n = header.readUInt32BE()
		check(n >= 8 && at + n <= size)
		const type = header.toString('latin1', 4, 8)
		if (type === 'moov') {
			check(!moov && n <= 12 * 1024 * 1024)
			moov = await read(at + 8, n - 8)
		}
		at += n
	}
	check(moov && !boxes(moov, 'mvex').length)
	const audio = boxes(moov, 'trak')
		.map((track) => one(track, 'mdia'))
		.filter((m) => one(m, 'hdlr').toString('latin1', 8, 12) === 'soun')
	check(audio.length === 1)
	const mdhd = one(audio[0], 'mdhd')
	const scale = mdhd.readUInt32BE(mdhd[0] === 1 ? 20 : 12)
	const table = one(one(audio[0], 'minf'), 'stbl')
	const desc = one(table, 'stsd')
	check(
		scale &&
			desc.readUInt32BE(4) === 1 &&
			desc.toString('latin1', 12, 16) === 'mp4a',
	)
	const offsets = one(table, 'stco'),
		runs = one(table, 'stsc'),
		sizes = one(table, 'stsz'),
		times = one(table, 'stts')
	const samples = sizes.readUInt32BE(8),
		chunks = offsets.readUInt32BE(4),
		count = runs.readUInt32BE(4)
	check(
		samples &&
			chunks &&
			count &&
			sizes.readUInt32BE(4) === 0 &&
			sizes.length === 12 + 4 * samples &&
			offsets.length === 8 + 4 * chunks &&
			runs.length === 8 + 12 * count,
	)
	const delta = times.readUInt32BE(12)
	check(delta > 0 && (delta * 1000) / scale <= 150)
	// A shorter final packet is charged at the normal packet duration.
	const rows = times.readUInt32BE(4)
	check(
		(rows === 1 && times.readUInt32BE(8) === samples) ||
			(rows === 2 &&
				times.readUInt32BE(8) === samples - 1 &&
				times.readUInt32BE(16) === 1 &&
				times.readUInt32BE(20) <= delta),
	)
	// Reuse the sample-size table for absolute packet starts instead of
	// keeping a second, unbounded list of JS objects.
	let run = 0,
		sample = 0,
		last = 0
	check(runs.readUInt32BE(8) === 1)
	for (let i = 0; i < chunks; i++) {
		if (run + 1 < count && runs.readUInt32BE(8 + (run + 1) * 12) === i + 1)
			run++
		const n = runs.readUInt32BE(12 + run * 12)
		let pos = offsets.readUInt32BE(8 + i * 4)
		check(
			pos >= last &&
				n > 0 &&
				sample + n <= samples &&
				runs.readUInt32BE(16 + run * 12) === 1,
		)
		for (let j = 0; j < n; j++, sample++) {
			const p = 12 + sample * 4
			const length = sizes.readUInt32BE(p)
			check(length > 0 && pos + length <= size)
			sizes.writeUInt32BE(pos, p)
			pos += length
		}
		last = pos
	}
	check(sample === samples && run === count - 1)
	function before(byte) {
		let a = 0,
			b = samples
		while (a < b) {
			const mid = (a + b) >>> 1
			if (sizes.readUInt32BE(12 + 4 * mid) < byte) a = mid + 1
			else b = mid
		}
		return a
	}
	return (start, length) =>
		((before(start + length) - before(start)) * delta * 1000) / scale
}
