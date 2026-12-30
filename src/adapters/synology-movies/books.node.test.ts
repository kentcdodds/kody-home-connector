import { afterEach, expect, test, vi } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
	mkdtemp,
	mkdir,
	readFile,
	writeFile,
	symlink,
	rm,
	rename,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { get } from 'node:https'
import { listen } from './tls.ts'
import { createInterface } from 'node:readline'
import { bookshelf } from './books.ts'
import { readSource } from './book-rss.ts'

const address = 'https://example.invalid/feed/fixture'
function xml(files: string[]) {
	return (
		'<rss version="2.0"><channel><title>Fixture</title>' +
		files
			.map(
				(file) =>
					'<item><enclosure url="https://example.invalid/media/fixture/audiobooks/' +
					encodeURIComponent(file) +
					'"/></item>',
			)
			.join('') +
		'</channel></rss>'
	)
}
function serve(files: string[]) {
	vi.stubGlobal('fetch', async () => new Response(xml(files)))
}
afterEach(() => {
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

test.skipIf(
	['ffmpeg', 'ffprobe'].some(
		(tool) => spawnSync(tool, ['-version'], { stdio: 'ignore' }).status !== 0,
	),
)(
	'private audio grants, original ranges, chapters, jacket, restart and household resume',
	async () => {
		const dir = await mkdtemp(join(tmpdir(), 'audio-lab-'))
		const root = join(dir, 'library'),
			data = join(dir, 'data')
		const random = () => randomBytes(32).toString('hex')
		const secret = random(),
			a = random(),
			b = random(),
			active = [a, b]
		let shelf = bookshelf(root, data, secret)
		try {
			await mkdir(root)
			const file = join(root, 'fixture.m4b'),
				meta = join(dir, 'tags.txt')
			await writeFile(
				meta,
				';FFMETADATA1\nartist=Example\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=One\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1000\nEND=2000\ntitle=Two\n',
			)
			execFileSync(
				'ffmpeg',
				[
					'-v',
					'error',
					'-f',
					'lavfi',
					'-i',
					'sine=d=2',
					'-f',
					'lavfi',
					'-i',
					'color=s=180x180:d=0.04',
					'-i',
					meta,
					'-map',
					'0:a',
					'-map',
					'1:v',
					'-map_metadata',
					'2',
					'-map_chapters',
					'2',
					'-c:a',
					'aac',
					'-c:v',
					'mjpeg',
					'-disposition:v',
					'attached_pic',
					'-threads',
					'1',
					'-f',
					'mp4',
					file,
				],
				{ stdio: 'ignore' },
			)
			await symlink(file, join(root, 'link.m4b'))
			const original = await readFile(file)
			await shelf.start()
			const issue = async (device: string) => {
				const grant = await shelf.grant({ active, device })
				if (!('key' in grant)) throw Error()
				return grant.key!
			}
			const first = await issue(a),
				second = await issue(b)
			const id = createHash('sha256').update('fixture.m4b').digest('hex')
			function request(
				key: string,
				path = '',
				headers: Record<string, string> = {},
			) {
				return shelf.request(
					new Request('https://localhost/books' + path, {
						method: path === '/place' ? 'POST' : 'GET',
						headers: {
							Authorization: 'Bearer ' + key,
							'X-Book': id,
							...headers,
						},
					}),
				)
			}
			expect((await request(random())).status).toBe(403)
			// The existing listener and bearers work unchanged before setup.
			await expect
				.poll(async () => (await (await request(first)).json()).books.length)
				.toBe(1)
			expect((await (await request(first)).json()).books[0].id).toBe(id)
			serve(['fixture.m4b'])
			await shelf.setFeed(address)
			expect(
				(await readFile(join(data, 'source'), 'utf8')).startsWith('enc:v1:'),
			).toBe(true)
			const item = await (await request(first, '/item')).json()
			expect(item.file).toBeUndefined()
			expect(item.chapters.map((c: { start: number }) => c.start)).toEqual([
				0, 1000,
			])
			expect((await request(first, '/cover')).status).toBe(200)
			expect(
				(await request(first, '/audio', { Range: 'bytes=0-99999999' })).status,
			).toBe(416)
			const range = await request(first, '/audio', { Range: 'bytes=2-13' })
			expect(range.status).toBe(206)
			expect(
				Buffer.from(await range.arrayBuffer()).equals(original.subarray(2, 14)),
			).toBe(true)
			expect(
				(await request(first, '/place', { 'x-position': '1234' })).status,
			).toBe(200)
			expect((await (await request(second, '/item')).json()).at).toBe(1234)
			const listing = await shelf.grant({ active: [a, b], query: '' })
			expect(!!listing.books?.[0]?.image).toBe(true)
			expect(!!listing.books?.[0]?.resumeChapter).toBe(true)
			expect(!!(await shelf.grant({ active: [a, b], id })).book?.image).toBe(
				true,
			)
			shelf.close()
			shelf = bookshelf(root, data, secret)
			await shelf.start()
			expect((await (await request(first, '/item')).json()).at).toBe(1234)
			const changes = (await request(second, '/events')).body!.getReader()
			const read = async () =>
				new TextDecoder().decode((await changes.read()).value).trim()
			expect(JSON.parse(await read())).toEqual({ revision: 1, ids: [id] })
			// Same members in a fresh response do not send a second frame.
			await shelf.setFeed(address)
			let cancelled = false
			const pending = await shelf.request(
				new Request('https://localhost/books/audio', {
					headers: {
						authorization: 'Bearer ' + second,
						'x-book': id,
						range: 'bytes=0-1',
					},
				}),
				() => {
					cancelled = true
				},
			)
			expect(pending.status).toBe(206)
			serve([])
			await shelf.setFeed(address)
			expect(cancelled).toBe(true)
			expect(JSON.parse(await read())).toEqual({ revision: 2, ids: [] })
			vi.stubGlobal('fetch', async () => {
				throw Error(address)
			})
			await expect(shelf.setFeed(address)).rejects.toThrow(/^Feed unavailable$/)
			expect((await (await request(first)).json()).books).toEqual([])
			for (const path of ['/item', '/place', '/cover', '/audio']) {
				expect(
					(
						await request(second, path, {
							'x-position': '15',
							range: 'bytes=0-1',
						})
					).status,
				).toBe(404)
			}
			expect((await shelf.grant({ active, id })).book).toBeNull()
			expect((await shelf.grant({ active, check: id })).allowed).toBe(false)
			expect((await shelf.grant({ active, query: '' })).total).toBe(0)
			await changes.cancel()
			serve(['fixture.m4b'])
			await shelf.setFeed(address)
			await shelf.grant({ active: [b] })
			expect((await (await request(second, '/item')).json()).at).toBe(1234)
			expect((await request(first, '/item')).status).toBe(403)
			expect(
				(await readFile(join(data, 'index'), 'utf8')).startsWith('enc:v1:'),
			).toBe(true)
			expect((await readFile(file)).equals(original)).toBe(true)
			// A shorter recording under the same name must not resume past its end.
			const shorter = join(dir, 'shorter.m4b')
			execFileSync('ffmpeg', [
				'-v',
				'error',
				'-f',
				'lavfi',
				'-i',
				'sine=d=1',
				'-c:a',
				'aac',
				'-f',
				'mp4',
				shorter,
			])
			await rename(shorter, file)
			// Some mounts accept fs.watch but do not emit replacement events.
			await shelf.scan()
			await expect
				.poll(
					async () => {
						const row = await (await request(second, '/item')).json()
						return row.duration < 1234 && row.at === undefined
					},
					{ timeout: 8000 },
				)
				.toBe(true)
			await rename(root, join(dir, 'offline'))
			await expect(
				request(second, '/audio', { Range: 'bytes=0-2' }),
			).rejects.toThrow()
		} finally {
			shelf.close()
			await rm(dir, { recursive: true, force: true })
		}
	},
	15000,
)

test('private listener delivers a large first grant and live removal without polling', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'audio-events-'))
	const shelf = bookshelf(
		dir,
		join(dir, 'data'),
		randomBytes(32).toString('hex'),
	)
	await shelf.start()
	const handler = vi.fn(shelf.request)
	const { server } = await listen(
		'127.0.0.1',
		{ request: async () => new Response(), register: async () => [] },
		0,
		undefined,
		undefined,
		handler,
	)
	try {
		const device = 'a'.repeat(64),
			active = [device]
		const files = Array.from({ length: 1200 }, (_, n) => String(n) + '.m4b')
		serve(files)
		await shelf.setFeed('https://example.invalid/feed/fixture')
		const { key } = await shelf.grant({ device, active })
		const address = server.address()
		if (!address || typeof address === 'string') throw Error()
		const subscribe = () =>
			new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
				get(
					{
						host: '127.0.0.1',
						port: address.port,
						path: '/books/events',
						rejectUnauthorized: false,
						headers: { authorization: 'Bearer ' + key },
					},
					resolve,
				).on('error', reject)
			})
		server.prependOnceListener('request', (_req, res) => res.destroy())
		await expect(subscribe()).rejects.toThrow()
		expect(handler).not.toHaveBeenCalled()
		vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
		const response = await subscribe()
		const lines = createInterface({ input: response })[Symbol.asyncIterator]()
		expect(JSON.parse((await lines.next()).value ?? '').ids.length).toBe(
			files.length,
		)
		vi.advanceTimersByTime(15000)
		expect(JSON.parse((await lines.next()).value ?? '')).toEqual({
			revision: -2,
			ids: [],
		})
		serve([])
		await shelf.setFeed('https://example.invalid/feed/fixture')
		expect(JSON.parse((await lines.next()).value ?? '')).toEqual({
			revision: 2,
			ids: [],
		})
		await shelf.grant({ active: [] })
		expect((await lines.next()).done).toBe(true)
	} finally {
		vi.useRealTimers()
		server.closeAllConnections()
		server.close()
		shelf.close()
		await rm(dir, { recursive: true, force: true })
	}
})

test('RSS accepts complete snapshots, rejects partial responses and never follows enclosures', async () => {
	const name = 'A & É.m4b'
	serve([name, name, 'sub/nested.m4b', 'not.txt'])
	const first = await readSource(address)
	expect(first?.ids).toEqual([createHash('sha256').update(name).digest('hex')])
	const empty = xml([])
	vi.stubGlobal(
		'fetch',
		async () => new Response(xml([name]).replace('/audiobooks/', '/other/')),
	)
	expect((await readSource(address))?.ids).toEqual([])
	for (const response of [
		new Response(''),
		new Response(empty.slice(0, -4)),
		new Response('<rss/>'),
		new Response(empty, { status: 503 }),
		new Response(empty, { status: 206 }),
		new Response(empty, { headers: { 'content-length': '999' } }),
		new Response(empty.replace('</channel>', '<item/></channel>')),
		new Response(
			empty.replace(
				'</channel>',
				'<item><enclosure url="bad"/></item></channel>',
			),
		),
		new Response(' '.repeat(8 * 1024 * 1024) + empty),
	]) {
		vi.stubGlobal('fetch', async () => response)
		expect(await readSource(address, first)).toBeUndefined()
	}
	serve([])
	expect((await readSource(address, first))?.ids).toEqual([])
})

test('catalog opens are immediate, single flight and conditional after an offline restart', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'rss-cache-'))
	const secret = randomBytes(32).toString('hex')
	const create = () => bookshelf(dir, join(dir, 'data'), secret)
	let shelf = create()
	const device = 'a'.repeat(64),
		active = [device]
	try {
		await shelf.start()
		const { key } = await shelf.grant({ active, device })
		const open = async () =>
			(
				await shelf.request(
					new Request('https://localhost/books', {
						headers: { authorization: 'Bearer ' + key },
					}),
				)
			).json()
		const modified = 'Mon, 01 Jan 2024 00:00:00 GMT'
		vi.stubGlobal(
			'fetch',
			async () =>
				new Response(xml(['abc.m4b']), {
					headers: { etag: '"1"', 'last-modified': modified },
				}),
		)
		await shelf.setFeed(address)
		shelf.close()
		shelf = create()
		await shelf.start()
		const pending = Promise.withResolvers<Response>()
		const fetcher = vi.fn((_url: URL, _init: RequestInit) => pending.promise)
		vi.stubGlobal('fetch', fetcher)
		expect((await open()).revision).toBe(1)
		await open()
		expect(fetcher).toHaveBeenCalledTimes(1)
		const headers = new Headers(fetcher.mock.calls[0]![1].headers)
		expect(headers.get('if-none-match')).toBe('"1"')
		expect(headers.get('if-modified-since')).toBe(modified)
		pending.resolve(new Response(null, { status: 304 }))
		await new Promise((resolve) => setImmediate(resolve))
		await open()
		expect(fetcher).toHaveBeenCalledTimes(1)
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31000)
		serve([])
		expect((await open()).revision).toBe(1)
		await expect.poll(async () => (await open()).revision).toBe(2)
	} finally {
		shelf.close()
		await rm(dir, { recursive: true, force: true })
	}
})

test('only the newest live subscription per device occupies a slot', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'audio-slots-'))
	const shelf = bookshelf(
		dir,
		join(dir, 'data'),
		randomBytes(32).toString('hex'),
	)
	try {
		await shelf.start()
		const active = Array.from({ length: 13 }, () =>
			randomBytes(32).toString('hex'),
		)
		const keys: (string | undefined)[] = []
		for (const device of active)
			keys.push((await shelf.grant({ device, active })).key)
		const abort = vi.fn()
		const open = (index: number, signal?: AbortSignal) =>
			shelf.request(
				new Request('https://localhost/books/events', {
					headers: { authorization: 'Bearer ' + keys[index] },
					signal,
				}),
				abort,
			)
		const streams = []
		for (let i = 0; i < 12; i++) streams.push(await open(i))
		expect((await open(12)).status).toBe(503)
		expect((await open(0, AbortSignal.abort())).status).toBe(503)
		expect(abort).not.toHaveBeenCalled()
		const replacement = await open(0)
		expect(replacement.status).toBe(200)
		expect(abort).toHaveBeenCalledTimes(1)
		await streams[0]!.body!.cancel()
		expect((await open(12)).status).toBe(503)
		await replacement.body!.cancel()
		expect((await open(12)).status).toBe(200)
	} finally {
		shelf.close()
		await rm(dir, { recursive: true, force: true })
	}
})
