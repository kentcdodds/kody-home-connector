// Mount only in the private, authenticated receiver listener. Resolve the
// paired peer from the connection before calling. Never log the request URL.
export function serveItem(service, peer, request) {
	const headers = {
		'Cache-Control': 'private, no-store',
		'Referrer-Policy': 'no-referrer',
		'Accept-Ranges': 'bytes',
		'X-Content-Type-Options': 'nosniff',
	}
	try {
		const url = new URL(request.url)
		const match = /^\/play-on\/stream\/([a-f0-9-]{36})$/.exec(url.pathname)
		if (!match || url.search || !['GET', 'HEAD'].includes(request.method))
			throw Error()
		const ticket = match[1]
		const { size, type } = service.info(peer, ticket)
		const range = request.headers.get('range')
		let start = 0,
			end = size - 1
		if (range !== null) {
			const parsed = /^bytes=(\d*)-(\d*)$/.exec(range)
			if (!parsed || (!parsed[1] && !parsed[2]))
				return new Response(null, { status: 416, headers })
			if (!parsed[1]) start = Math.max(0, size - Number(parsed[2]))
			else {
				start = Number(parsed[1])
				if (parsed[2]) end = Math.min(end, Number(parsed[2]))
			}
			if (
				start > end ||
				!Number.isSafeInteger(start) ||
				!Number.isSafeInteger(end)
			)
				return new Response(null, {
					status: 416,
					headers: { ...headers, 'Content-Range': 'bytes */' + size },
				})
			headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size
		}
		headers['Content-Length'] = String(end - start + 1)
		headers['Content-Type'] = type
		const cursor = {}
		let at = start
		const body =
			request.method === 'HEAD'
				? null
				: new ReadableStream(
						{
							async pull(controller) {
								try {
									const n = Math.min(65536, end - at + 1)
									const data = await service.read(
										peer,
										ticket,
										at,
										n,
										cursor,
										request.signal,
									)
									if (
										!(data instanceof Uint8Array) ||
										!data.length ||
										data.length > n ||
										request.signal.aborted
									)
										throw Error()
									service.info(peer, ticket)
									controller.enqueue(data)
									at += data.length
									if (at > end) controller.close()
								} catch {
									controller.error(new Error('Playback ended'))
								}
							},
						},
						{ highWaterMark: 0 },
					)
		return new Response(body, { status: range === null ? 200 : 206, headers })
	} catch {
		return new Response(null, { status: 404, headers })
	}
}
