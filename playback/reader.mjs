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
		async read(peer, ticket, start, length) {
			const { media } = scope(peer, ticket)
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
			scope(peer, ticket)
			if (data.length !== length) fail()
			return data
		},
	}
	return reader
}
