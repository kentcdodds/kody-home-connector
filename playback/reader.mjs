import { allowance, mp3Time } from './pacing.mjs'
import { aacIndex } from './aac.mjs'
import { bytes, deadline, valid } from './limits.mjs'
export function mediaReader(streams, send = fetch) {
	const fail = () => {
		throw Error()
	}
	function scope(peer, ticket) {
		const s = streams.get(peer)
		if (s && !s.stamp) s.stamp = deadline(s.until)
		if (s && (!valid(s.stamp) || s.current?.() === false)) {
			streams.delete(peer)
			fail()
		}
		if (!s || s.path !== '/play-on/stream/' + ticket) fail()
		return s
	}
	const reader = {
		info(peer, ticket) {
			const { media } = scope(peer, ticket)
			return { size: media.size, type: media.typeMime }
		},
		async read(peer, ticket, start, length, cursor = {}, signal) {
			const session = scope(peer, ticket)
			const { media } = session
			const pace = (session.pace ??= allowance(session.ms))
			function check() {
				const live = scope(peer, ticket)
				if (live.pace !== pace || signal?.aborted) fail()
				return live.playing !== false
			}
			async function range(start, length) {
				check()
				if (length < 1 || start < 0 || start + length > media.size) fail()
				const url = new URL(media.url)
				if (
					url.origin !== 'https://mediarss.doddsfamily.us' ||
					url.username ||
					url.password
				)
					fail()
				const end = start + length - 1
				const res = await send(url, {
					headers: { Range: 'bytes=' + start + '-' + end },
					redirect: 'error',
					signal: AbortSignal.timeout(4500),
				})
				if (
					res.status !== 206 ||
					res.headers.get('content-range') !==
						'bytes ' + start + '-' + end + '/' + media.size ||
					Number(res.headers.get('content-length')) !== length ||
					res.headers.has('content-encoding')
				) {
					await res.body?.cancel()
					fail()
				}
				const data = await bytes(res, length)
				check()
				if (data.length !== length) fail()
				return data
			}
			const mp4 = ['audio/mp4', 'audio/x-m4a', 'audio/x-m4b'].includes(
				media.typeMime,
			)
			if (
				!mp4 &&
				!['audio/mpeg', 'audio/mp3', 'audio/mpeg3'].includes(media.typeMime)
			)
				fail()
			if (mp4)
				pace.index ??= aacIndex(media.size, range).catch((error) => {
					delete pace.index
					throw error
				})
			const time = mp4 ? await pace.index : null
			// Keep origin reads efficient while sending small timed pieces to the renderer.
			const block = cursor.block ?? (await range(start, length))
			let n = Math.min(block.length, 4096)
			if (time) while (n > 1 && time(start, n) > 1000) n = Math.ceil(n / 2)
			const data = block.subarray(0, n)
			const cost = time
				? time(start, n)
				: mp3Time(data, start, cursor, n === length)
			await pace.charge(cost, check)
			check()
			cursor.block = block.length > n ? block.subarray(n) : undefined
			return data
		},
	}
	return reader
}
