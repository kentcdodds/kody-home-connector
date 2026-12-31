import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, X509Certificate } from 'node:crypto'
import { createServer } from 'node:https'
import { isIPv4 } from 'node:net'
import { once } from 'node:events'
import type { gateway } from './gateway.ts'

// Linux uses the default route with the lowest metric.
export function defaultInterface(routes: string) {
	return routes
		.split('\n')
		.map((line) => line.trim().split(/\s+/))
		.filter((route) => route[1] === '00000000' && route.length > 6)
		.sort((a, b) => Number(a[6]) - Number(b[6]))[0]?.[0]
}

export async function identity(host: string, signal?: AbortSignal) {
	if (!isIPv4(host)) throw Error()
	const { stdout } = await promisify(execFile)(
		'openssl',
		[
			'req',
			'-x509',
			'-newkey',
			'ec',
			'-pkeyopt',
			'ec_paramgen_curve:P-256',
			'-nodes',
			'-days',
			'3650',
			'-subj',
			'/CN=movies',
			'-addext',
			'subjectAltName=IP:' + host,
			'-keyout',
			'-',
			'-out',
			'-',
		],
		{ signal },
	)
	const at = stdout.indexOf('-----BEGIN CERTIFICATE-----')
	const cert = stdout.slice(at),
		key = stdout.slice(0, at)
	const pin = createHash('sha256')
		.update(
			new X509Certificate(cert).publicKey.export({
				format: 'der',
				type: 'spki',
			}),
		)
		.digest('hex')
	return { cert, key, pin }
}

export async function listen(
	host: string,
	serve: ReturnType<typeof gateway>,
	port = 9443,
	signal?: AbortSignal,
	saved?: Awaited<ReturnType<typeof identity>>,
	books?: (req: Request, abort: () => void) => Promise<Response>,
	thumbnails?: (req: Request) => Promise<Response>,
) {
	const { key, cert, pin } = saved ?? (await identity(host, signal))
	signal?.throwIfAborted()
	// Separate limits, so photo preloading cannot refuse a playing movie.
	const active = {
		events: 0,
		crop: 0,
		photo: 0,
		movie: 0,
		book: 0,
		thumbnails: 0,
	}
	const server = createServer(
		{
			key,
			cert,
			minVersion: 'TLSv1.2',
			handshakeTimeout: 5000,
			headersTimeout: 5000,
			requestTimeout: 10000,
			maxHeaderSize: 2048,
		},
		async (req, res) => {
			const book = books && req.url?.startsWith('/books')
			const covers = thumbnails && req.url === '/thumbnails'
			const kind = covers
				? 'thumbnails'
				: book
					? req.url === '/books/events'
						? 'events'
						: 'book'
					: req.url === '/photo'
						? req.headers['x-photo-crop'] !== undefined
							? 'crop'
							: 'photo'
						: 'movie'
			if (
				// Limit event streams by authenticated device so reconnects can replace a full slot.
				(kind !== 'events' && active[kind] >= 12) ||
				(host !== '127.0.0.1' &&
					!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(
						req.socket.remoteAddress ?? '',
					)) ||
				req.headers['transfer-encoding'] ||
				(req.headers['content-length'] ?? '0') !== '0' ||
				!(
					(book &&
						(req.method === 'GET' ||
							(req.method === 'POST' && req.url === '/books/place'))) ||
					((req.url === '/ticket' ||
						req.url === '/open' ||
						req.url === '/renew') &&
						req.method === 'POST') ||
					((covers || req.url === '/range' || req.url === '/photo') &&
						req.method === 'GET')
				)
			) {
				res.writeHead(403, { Connection: 'close' }).end()
				return
			}
			active[kind]++
			try {
				const controller = new AbortController()
				res.once('close', () => controller.abort())
				if (res.destroyed || res.closed || req.socket.destroyed) return
				const response = await (
					covers
						? thumbnails!
						: book
							? (request: Request) => books!(request, () => res.destroy())
							: serve.request
				)(
					new Request('https://localhost' + req.url, {
						signal: controller.signal,
						method: req.method,
						headers: req.headers as Record<string, string>,
					}),
				)
				if (controller.signal.aborted || res.destroyed || res.closed) {
					controller.abort()
					await response.body?.cancel()
					return
				}
				res.writeHead(response.status, Object.fromEntries(response.headers))
				if (kind === 'events' && response.body) {
					req.socket.setKeepAlive(true, 10000)
					res.setTimeout(45000)
					const reader = response.body.getReader()
					try {
						while (!res.destroyed) {
							const packet = await reader.read()
							if (packet.done) break
							if (!res.write(packet.value))
								await once(res, 'drain', { signal: controller.signal })
						}
					} finally {
						await reader.cancel()
					}
					res.end()
				} else res.end(Buffer.from(await response.arrayBuffer()))
			} catch {
				res.destroy()
			} finally {
				active[kind]--
			}
		},
	)
	server.maxConnections = 32
	server.setTimeout(30000)
	server.listen(port, host)
	await once(server, 'listening')
	return { server, pin }
}
