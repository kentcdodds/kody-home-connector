import { expect, test } from 'vitest'
import { gateway } from './gateway.ts'
import { library, opaque, PastEnd } from './library.ts'
import { movies } from './index.ts'
import { defaultInterface } from './tls.ts'
import { createTestHomeConnectorConfig } from '../../test-home-connector-config.ts'
import { randomUUID, randomBytes } from 'node:crypto'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('off until explicitly prepared, encrypted persistence and no plaintext setup', async () => {
	const dataPath = await mkdtemp(join(tmpdir(), 'movies-'))
	try {
		const config = createTestHomeConnectorConfig({
			dataPath,
			sharedSecret: randomUUID(),
		})
		const run = movies(config)
		expect(await run('status', {})).toMatchObject({ prepared: false })
		expect(await run('register', {})).toBeUndefined()
		const result = await run('prepare', {})
		expect(typeof result?.publicKey).toBe('string')
		expect(
			(
				await readFile(join(dataPath, 'synology-movies.enc'), 'utf8')
			).startsWith('enc:v1:'),
		).toBe(true)
		expect(await run('bind', { envelope: 'invalid' })).toBeUndefined()
		expect(await movies(config)('status', {})).toEqual({
			prepared: true,
			bound: false,
			enabled: false,
		})
		const recipient = join(dataPath, 'synology-movies.enc.recipient')
		await writeFile(recipient, '7')
		expect(await run('disable', {})).toEqual({ enabled: false })
		await expect(readFile(recipient)).rejects.toThrow()
	} finally {
		await rm(dataPath, { force: true, recursive: true })
	}
}, 15000)

function fixture() {
	let now = 0,
		offline = false,
		denied = false
	const grant = 'hr1_' + randomBytes(32).toString('hex')
	const service = gateway({
		now: () => now,
		async redeem(value) {
			if (offline) throw Error()
			if (denied) return null
			return {
				kind: value === grant ? 'movie' : 'renew',
				album: 'example',
				offset: 0,
				clips: [null, 'e'.repeat(64) + '.3'],
				next: 'renew',
				until: now + 90000,
			}
		},
		async resolve(album, index, stamp) {
			expect([album, index, stamp]).toEqual(['example', 1, 'e'.repeat(64)])
			return {
				size: 300000,
				async read(start, end) {
					return new Uint8Array(end - start + 1)
				},
			}
		},
	})
	const call = (path: string, key: string, range?: string) =>
		service.request(
			new Request('https://example.invalid/' + path, {
				method: range ? 'GET' : 'POST',
				headers: {
					Authorization: 'Bearer ' + key,
					...(range && { Range: range }),
				},
			}),
		)
	return {
		register: async () => (await service.register(grant))[1]!,
		call,
		advance: (ms: number) => {
			now += ms
		},
		deny: () => {
			denied = true
		},
		disconnect: () => {
			offline = true
		},
	}
}
test('a paused stream renews past its initial deadline and a revoked resume fails', async () => {
	const f = fixture()
	const opened = await f.call('open', await f.register())
	const lease = opened.headers.get('x-playback')!
	for (let i = 0; i < 3; i++) {
		f.advance(40000)
		expect((await f.call('renew', lease)).status).toBe(204)
	}
	expect((await f.call('range', lease, 'bytes=42-43')).status).toBe(206)
	f.deny()
	expect((await f.call('renew', lease)).status).toBe(403)
	expect((await f.call('range', lease, 'bytes=42-43')).status).toBe(403)
})

test('one-use open, bounded seeks and revocation', async () => {
	const f = fixture(),
		ticket = await f.register()
	const responses = await Promise.all([
		f.call('open', ticket),
		f.call('open', ticket),
	])
	expect(responses.map((r) => r.status).sort()).toEqual([204, 403])
	const lease = responses.find((r) => r.ok)!.headers.get('x-playback')!
	for (const range of [
		'bytes=0-',
		'bytes=3-2',
		'bytes=0-262144',
		'bytes=0-1,2-3',
		'bytes=0-300000',
	])
		expect((await f.call('range', lease, range)).status).toBe(416)
	const r = await f.call('range', lease, 'bytes=276000-276009')
	expect(r.status).toBe(206)
	expect(r.headers.get('content-range')).toBe('bytes 276000-276009/300000')
	f.advance(15000)
	f.deny()
	expect((await f.call('range', lease, 'bytes=0-0')).status).toBe(403)
})
test('registered movies open offline and stop at the last authorized deadline', async () => {
	const f = fixture(),
		ticket = await f.register()
	f.disconnect()
	f.advance(20000)
	const r = await f.call('open', ticket)
	expect(r.status).toBe(204)
	const lease = r.headers.get('x-playback')!
	expect((await f.call('range', lease, 'bytes=0-0')).status).toBe(206)
	f.advance(70000)
	expect((await f.call('range', lease, 'bytes=0-0')).status).toBe(403)
})

for (const team of [true, false])
	test('fresh share and exact streaming response, team=' + team, async () => {
		let now = 0,
			removed = false,
			changed = false,
			status = 206
		const binding = { sid: randomUUID(), album: 1, share: randomUUID() }
		const album = opaque(
			team ? 'home.team.v1' : 'home.album.v1',
			binding.album,
			binding.share,
		)
		const stamp = opaque('home.video.v1.' + album, 2, 'sample')
		const transport: typeof fetch = async (url, options) => {
			const list = (items: unknown[]) =>
				Response.json({ success: true, data: { list: items } })
			if (options?.method === 'POST') {
				const params = new URLSearchParams(String(options.body))
				if (params.get('method') === 'me')
					return Response.json({ success: true, data: { id: 6 } })
				if (params.get('api')?.endsWith('Album')) {
					expect(params.get('category')).toBe('"normal_share_with_me"')
					return list(
						removed
							? []
							: [
									{
										name: 'Example',
										item_count: 3,
										id: 1,
										passphrase: binding.share,
									},
								],
					)
				}
				return list([
					{
						type: 'video',
						id: changed ? 3 : 2,
						additional: {
							thumbnail: { unit_id: 2, cache_key: 'sample', m: 'ready' },
							video_convert: [{ quality: 'high' }],
						},
					},
				])
			}
			const target = new URL(String(url))
			expect(target.searchParams.get('api')).toBe(
				team ? 'SYNO.FotoTeam.Streaming' : 'SYNO.Foto.Streaming',
			)
			expect(target.searchParams.get('quality')).toBe('high')
			expect(target.searchParams.has('passphrase')).toBe(!team)
			expect(target.searchParams.has('sid')).toBe(false)
			return new Response(Uint8Array.of(1), {
				status,
				headers: {
					'content-type': 'video/mp4',
					'content-range': 'bytes 0-0/200',
					'content-length': '1',
				},
			})
		}
		const { resolve } = library(binding, transport, () => now)
		const file = await resolve(album, 0, stamp)
		expect(file.size).toBe(200)
		await expect(file.read(1, 1)).rejects.toThrow()
		status = 200
		await expect(file.read(0, 0)).rejects.toThrow()
		status = 206
		now += 15000
		changed = true
		for (const pause of [0, 3600000, 15000, 15000]) {
			now += pause
			expect((await file.read(0, 0)).length).toBe(1)
		}
		now += 15000
		await expect(file.read(0, 0)).rejects.toBeInstanceOf(PastEnd)
		changed = false
		removed = true
		await expect(file.read(0, 0)).rejects.toThrow()
	})

test('an expired queued command cannot persist setup', async () => {
	const { Worker } = await import('node:worker_threads')
	const { once } = await import('node:events')
	const dataPath = await mkdtemp(join(tmpdir(), 'movies-'))
	const path = join(dataPath, 'test.enc')
	const child = new Worker(new URL('./worker.ts', import.meta.url), {
		workerData: { path, sharedSecret: randomUUID() },
		execArgv: [],
	})
	try {
		child.postMessage({
			id: 1,
			action: 'prepare',
			args: {},
			deadline: Date.now() - 1,
		})
		expect(await once(child, 'message')).toEqual([{ id: 1 }])
		await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' })
	} finally {
		await child.terminate()
		await rm(dataPath, { force: true, recursive: true })
	}
})

test('cancelling a probe interrupts the outstanding request', async () => {
	const controller = new AbortController()
	const transport: typeof fetch = async (_, init) =>
		new Promise((_, reject) => {
			init!.signal!.addEventListener('abort', () => reject(Error('cancelled')))
		})
	const probe = library(
		{ album: 1, share: randomUUID(), sid: randomUUID() },
		transport,
		Date.now,
		controller.signal,
	).probe()
	controller.abort()
	await expect(probe).rejects.toThrow('cancelled')
})

test('abandoned streams stop counting once their access expires', async () => {
	const f = fixture()
	for (let i = 0; i < 256; i++)
		expect((await f.call('open', await f.register())).status).toBe(204)
	expect((await f.call('open', await f.register())).status).toBe(403)
	f.advance(90000)
	expect((await f.call('open', await f.register())).status).toBe(204)
})

test('a probe tries later clips when the first cannot prove playback', async () => {
	const binding = { sid: randomUUID(), album: 1, share: randomUUID() }
	const streamed: string[] = []
	const clip = (id: number) => ({
		type: 'video',
		id,
		additional: { thumbnail: { unit_id: id, cache_key: 'c' + id, m: 'ready' } },
	})
	const transport: typeof fetch = async (url, options) => {
		if (options?.method !== 'POST') {
			streamed.push(new URL(String(url)).searchParams.get('id')!)
			return new Response(null, { status: 404 })
		}
		const params = new URLSearchParams(String(options.body))
		const clips = [clip(5), clip(6), clip(7)]
		const at = Number(params.get('offset'))
		const list = params.get('api')?.endsWith('Album')
			? [{ name: 'A', item_count: 3, id: 1, passphrase: binding.share }]
			: clips.slice(at, at + Number(params.get('limit')))
		return Response.json({ success: true, data: { list } })
	}
	await expect(library(binding, transport).probe()).rejects.toThrow()
	expect(streamed).toEqual(['5', '6', '7'])
})

test('the listener follows the preferred default route', () => {
	const row = (name: string, to: string, metric: number) =>
		[name, to, '0101A8C0', '0003', 0, 0, metric, '00000000'].join('\t')
	expect(
		defaultInterface(
			[
				'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask',
				row('backup0', '00000000', 200),
				row('eth1', '0001A8C0', 0),
				row('eth0', '00000000', 100),
			].join('\n'),
		),
	).toBe('eth0')
	expect(defaultInterface('')).toBeUndefined()
})

test.each([true, false])(
	'the same clip survives additions and deletions before it, team=%s',
	async (team) => {
		let now = 0,
			added = 1,
			removed = false
		const binding = { sid: randomUUID(), album: 1, share: randomUUID() }
		const album = opaque(
			team ? 'home.team.v1' : 'home.album.v1',
			binding.album,
			binding.share,
		)
		const video = (id: number) => ({
			type: 'video',
			id,
			additional: { thumbnail: { unit_id: id, cache_key: 'c', m: 'ready' } },
		})
		const transport: typeof fetch = async (_, options) => {
			if (options?.method !== 'POST')
				return new Response(Uint8Array.of(1), {
					status: 206,
					headers: {
						'content-type': 'video/mp4',
						'content-range': 'bytes 0-0/200',
						'content-length': '1',
					},
				})
			const params = new URLSearchParams(String(options.body))
			if (params.get('method') === 'me')
				return Response.json({ success: true, data: { id: 6 } })
			if (params.get('method') === 'count')
				return Response.json({ success: true, data: { count: added + 1 } })
			const at = Number(params.get('offset'))
			const items = Array.from({ length: added }, () => ({ type: 'photo' }))
			const list = params.get('api')?.endsWith('Album')
				? [
						{
							name: 'A',
							item_count: added + 1,
							id: 1,
							passphrase: binding.share,
						},
					]
				: [...items, ...(removed ? [] : [video(2)])].slice(
						at,
						at + Number(params.get('limit')),
					)
			return Response.json({ success: true, data: { list } })
		}
		const file = await library(binding, transport, () => now).resolve(
			album,
			1,
			opaque('home.video.v1.' + album, 2, 'c'),
			2,
		)
		added = 3
		now += 15000
		expect((await file.read(0, 0)).length).toBe(1)
		added = 301
		now += 15000
		expect((await file.read(0, 0)).length).toBe(1)
		// The old last position is now out of bounds.
		added = 0
		now += 15000
		expect((await file.read(0, 0)).length).toBe(1)
		// A ticket without a count still follows edits in both directions.
		added = 200
		const legacy = await library(binding, transport, () => now).resolve(
			album,
			200,
			opaque('home.video.v1.' + album, 2, 'c'),
		)
		for (added of [245, 160]) {
			now += 15000
			expect((await legacy.read(0, 0)).length).toBe(1)
		}
		// A brief miss keeps playing. A lasting one ends the film.
		removed = true
		now += 15000
		expect((await file.read(0, 0)).length).toBe(1)
		removed = false
		now += 60000
		expect((await file.read(0, 0)).length).toBe(1)
		removed = true
		now += 15000
		for (const pause of [0, 3600000, 15000, 15000]) {
			now += pause
			expect((await file.read(0, 0)).length).toBe(1)
		}
		now += 15000
		await expect(file.read(0, 0)).rejects.toBeInstanceOf(PastEnd)
	},
)

for (const space of ['SYNO.Foto', 'SYNO.FotoTeam'])
	test(
		'an owned album is read by number, with members from ' + space,
		async () => {
			const binding = { sid: randomUUID(), album: 1, share: randomUUID() }
			const share = randomUUID()
			const album = opaque('home.album.v1', 9, share)
			const stamp = opaque('home.video.v1.' + album, 2, 'sample')
			const transport: typeof fetch = async (url, options) => {
				const list = (items: unknown[]) =>
					Response.json({ success: true, data: { list: items } })
				if (options?.method === 'POST') {
					const params = new URLSearchParams(String(options.body))
					if (params.get('method') === 'me')
						return Response.json({ success: true, data: { id: 6 } })
					const made = {
						name: 'Made',
						type: 'normal',
						shared: true,
						item_count: 1,
						id: 9,
						owner_user_id: 6,
						passphrase: share,
						additional: {
							sharing_info: {
								privacy_type: 'private',
								permission: [{ type: 'user', db_id: 5 }],
							},
						},
					}
					if (params.get('api')?.endsWith('Album'))
						return list(
							params.get('category') === '"normal"'
								? [made]
								: [
										made,
										{
											name: 'Example',
											item_count: 1,
											id: 1,
											owner_user_id: 5,
											passphrase: binding.share,
										},
									],
						)
					expect(params.get('album_id')).toBe('9')
					expect(params.get('version')).toBe('1')
					expect(params.has('passphrase')).toBe(false)
					return list([
						{
							type: 'video',
							id: 2,
							additional: {
								thumbnail: { unit_id: 2, cache_key: 'sample', m: 'ready' },
								video_convert: [{ quality: 'high' }],
							},
						},
					])
				}
				const { searchParams } = new URL(String(url))
				const api = searchParams.get('api')
				expect(searchParams.has('passphrase')).toBe(false)
				expect(searchParams.get('album_id')).toBe(
					api === 'SYNO.Foto.Streaming' ? '9' : null,
				)
				if (api !== space + '.Streaming')
					return Response.json({ success: false, error: { code: 120 } })
				return new Response(Uint8Array.of(1), {
					status: 206,
					headers: {
						'content-type': 'video/mp4',
						'content-range': 'bytes 0-0/200',
						'content-length': '1',
					},
				})
			}
			const file = await library(binding, transport).resolve(album, 0, stamp)
			expect(file.size).toBe(200)
		},
	)
