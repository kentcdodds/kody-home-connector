import { elapsed } from './limits.mjs'
import { setTimeout as delay } from 'node:timers/promises'

// All GETs and renewals for a receiver share one allowance. Only seconds
// actually observed on the same playing URI release more audio. Discontinuities,
// stalls, seeks and paused time never earn a fresh burst.
export function allowance(position = 0) {
	let remaining = 30000,
		reserve = 5000,
		last = elapsed(),
		ms = position
	return {
		observe(next, playing, reposition = false) {
			// Leave part of the allowance for a new Range after seek/resume. Do
			// not refill it on repeated requests or through elapsed time alone.
			if (reposition) reserve = 0
			const now = elapsed()
			if (playing && next > ms && next - ms <= now - last + 1000) {
				const credit = next - ms
				reserve = Math.min(5000, reserve + credit / 2)
				remaining = Math.min(30000, remaining + credit)
				last += credit
			}
			last = Math.max(last, now - 1000)
			ms = next
		},
		async charge(cost, check) {
			if (!Number.isFinite(cost) || cost < 0 || cost > 30000) throw Error()
			while (true) {
				const playing = check()
				if (cost === 0 || (playing && cost <= remaining - reserve)) {
					remaining -= cost
					return
				}
				await delay(100)
			}
		},
	}
}

// Layer III frame sizes vary with bitrate. Carry the next frame boundary
// across range chunks so that a partial frame is counted exactly once.
const rates = [44100, 48000, 32000]
const high = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
const low = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
export function mp3Time(data, start, cursor, final = false) {
	if (cursor.header) {
		start -= cursor.header.length
		data = Buffer.concat([cursor.header, data])
		delete cursor.header
	}
	let at = 0,
		ms = 0
	if (cursor.next !== undefined) {
		at = cursor.next - start
		if (at < 0) throw Error()
	} else if (
		!start &&
		data.length >= 10 &&
		data.toString('ascii', 0, 3) === 'ID3'
	) {
		at = 10
		let size = 0
		for (const b of data.subarray(6, 10)) {
			if (b >= 128) throw Error()
			size = size * 128 + b
		}
		at += size
	}
	let skipped = 0
	while (at + 4 <= data.length) {
		const b = data[at + 1],
			c = data[at + 2],
			version = (b >> 3) & 3
		const hz = rates[(c >> 2) & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4)
		const kbps = (version === 3 ? high : low)[c >> 4]
		if (
			data[at] !== 255 ||
			(b & 230) !== 226 ||
			version === 1 ||
			!hz ||
			!kbps
		) {
			if (++skipped > 2048) throw Error()
			at++
			continue
		}
		const samples = version === 3 ? 1152 : 576
		ms += (samples * 1000) / hz
		at += Math.floor((samples * kbps * 125) / hz) + ((c >> 1) & 1)
	}
	// An incomplete header cannot produce audio yet. Include those bytes
	// on the next pull, even when the next frame spans an origin range.
	if (at < data.length) {
		if (final) skipped += data.length - at
		else cursor.header = Buffer.from(data.subarray(at))
	}
	cursor.next = start + at
	// A seek may land inside a frame. Conservatively charge unmatched
	// bytes at the minimum Layer III bitrate, including padding.
	return ms + skipped * 1.05
}
