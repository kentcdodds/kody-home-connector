import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import * as Sentry from '@sentry/node'
import { initializeHomeConnectorSentry } from '../src/sentry.ts'

test('serialized diagnostics retain timings and error locations without request data', async (t) => {
	const sent = []
	initializeHomeConnectorSentry(
		{ CHILD_PLAYBACK: '1', SENTRY_DSN: 'https://public@example.invalid/1' },
		() => ({
			send: async (envelope) => {
				sent.push(JSON.stringify(envelope))
				return { statusCode: 200 }
			},
			flush: async () => true,
		}),
	)
	const net = await import('node:net')
	const http = await import('node:http')
	const marker = crypto.randomUUID()
	const headers = {
		'x-playback-ticket': marker,
		'x-playback-lease': marker,
		authorization: 'Bearer ' + marker,
		cookie: 'id=' + marker,
		'mcp-session-id': marker,
		'x-api-key': marker,
		'x-phone-token': marker,
	}
	const server = http.createServer((req, res) => {
		req.resume()
		req.on('end', () => {
			if (req.url.startsWith('/control')) {
				const data = {
					url: req.url,
					headers,
					query_string: marker,
					body: marker,
					sessionId: marker,
					apiKey: marker,
				}
				Sentry.addBreadcrumb({ category: 'http', message: marker, data })
				Sentry.captureException(new Error('request ' + marker), {
					extra: data,
					contexts: { request: data },
				})
				Sentry.captureMessage('message ' + marker)
			}
			res.end()
		})
	})
	t.after(async () => {
		server.close()
		await Sentry.close()
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	for (const path of [
		'/private/child-playback',
		'/private-voice/' + marker + '.wav',
		'/control?source=' + marker,
	]) {
		await new Promise((resolve, reject) => {
			const socket = net.connect(server.address().port, '127.0.0.1', () =>
				socket.write(
					[
						'POST ' + path + ' HTTP/1.1',
						'Host: localhost',
						'Connection: close',
						'Content-Type: text/plain',
						'Content-Length: ' + marker.length,
						...Object.entries(headers).map(([k, v]) => k + ': ' + v),
						'',
						marker,
					].join('\r\n'),
				),
			)
			socket.resume()
			socket.on('error', reject)
			socket.on('end', resolve)
		})
	}
	await Sentry.flush(2000)
	const data = sent.join('')
	assert.equal(
		sent
			.flatMap((s) => JSON.parse(s)[1])
			.filter(([h]) => h.type === 'transaction').length,
		1,
	)
	assert.ok(
		data.includes('transaction') &&
			data.includes('stacktrace') &&
			data.includes('breadcrumbs'),
	)
	assert.equal(data.includes(marker), false)
})
