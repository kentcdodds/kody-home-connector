import { test, expect } from 'vitest'
import { spawnSync, execFileSync } from 'node:child_process'
import { gateway } from './gateway.ts'
import { library, opaque } from './library.ts'
import { rectangle, region } from './crop.ts'
import { clean } from './jpeg.ts'

const available = spawnSync('ffmpeg', ['-version']).status === 0
const whole = '0,0,1000000,1000000'
const source = 'a'.repeat(64)
const album = opaque('home.album.v1', 1, 'sample')
function options(coords: string) {
	return {
		...rectangle(source + ',' + coords)!,
		signal: new AbortController().signal,
	}
}
function convert(input: Buffer, args: string[], output: string[]) {
	return execFileSync(
		'ffmpeg',
		[
			'-loglevel',
			'error',
			'-threads',
			'1',
			'-filter_threads',
			'1',
			...args,
			'-i',
			'pipe:0',
			'-frames:v',
			'1',
			'-threads',
			'1',
			...output,
			'pipe:1',
		],
		{ input },
	)
}
function picture(codec = 'mjpeg', width = 160, height = 96) {
	const gray = Buffer.alloc(width * height)
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++)
			gray[y * width + x] =
				32 + (x >= width / 2 ? 64 : 0) + (y >= height / 2 ? 128 : 0)
	return convert(
		gray,
		['-f', 'rawvideo', '-pix_fmt', 'gray', '-s', width + 'x' + height],
		['-f', 'image2pipe', '-c:v', codec],
	)
}
function dimensions(bytes: Uint8Array) {
	const jpg = Buffer.from(bytes)
	const at = jpg.indexOf(Buffer.from([255, 192]))
	expect(at).toBeGreaterThan(0)
	return [jpg.readUInt16BE(at + 7), jpg.readUInt16BE(at + 5)]
}
test.skipIf(!available)(
	'upright top left in all eight EXIF orientations, with no metadata or upscale',
	async () => {
		const jpeg = picture()
		for (let i = 1; i <= 8; i++) {
			const exif = Buffer.from(
				'ffe1002245786966000049492a0008000000010012010300010000000' +
					i +
					'00000000000000',
				'hex',
			)
			const body = new Response(
				Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]),
			).body!
			const result = await region(
				body,
				'jpeg_pipe',
				options('0,0,500000,500000'),
				'ffmpeg',
			)
			expect(dimensions(result)).toEqual(i <= 4 ? [80, 48] : [48, 80])
			expect(Buffer.compare(result, clean(result))).toBe(0)
			const pixels = convert(
				Buffer.from(result),
				[],
				['-pix_fmt', 'gray', '-f', 'rawvideo'],
			)
			expect(
				Math.abs(pixels[500] - [32, 96, 224, 160, 32, 160, 224, 96][i - 1]),
			).toBeLessThan(6)
		}
	},
)
test.skipIf(!available)(
	'panorama fits, including the final pixel and tiny edge requests',
	async () => {
		const png = picture('png', 8000, 900)
		for (const [coords, size] of [
			[whole, [1920, 216]],
			['999999,999999,1000000,1000000', [1, 1]],
			['750000,500000,1000000,1000000', [1920, 432]],
		] as const) {
			expect(
				dimensions(
					await region(
						new Response(png).body!,
						'png_pipe',
						options(coords),
						'ffmpeg',
					),
				),
			).toEqual(size)
		}
	},
)
test('refuses malformed or reversed rectangles', () => {
	for (const bad of [
		'',
		whole + ',',
		'00,0,1,1',
		'0, 0,1,1',
		'-1,1,2,2',
		'0,0,0,1',
		'2,0,1,1',
		'0,2,1,1',
		'0,0,1,1000001',
		'0,0,1.0,2',
		'0,0,1e2,3',
	])
		expect(rectangle(source + ',' + bad)).toBeUndefined()
	expect(rectangle(source.toUpperCase() + ',' + whole)).toBeUndefined()
})
async function fixture(
	read: Pick<ReturnType<typeof library>, 'photo' | 'crop'>,
) {
	let now = 0
	const server = gateway({
		...read,
		now: () => now,
		async resolve() {
			throw Error()
		},
		async redeem() {
			return {
				kind: 'stills',
				album,
				count: 2,
				until: 45000,
				next: 'hr1_' + source,
			}
		},
	})
	const [key] = await server.register('hr1_' + source)
	function get(crop?: string, signal?: AbortSignal, position = '0') {
		return server.request(
			new Request('https://localhost/photo', {
				signal,
				headers: {
					authorization: 'Bearer ' + key,
					'x-position': position,
					'x-photo-removal': '1',
					...(crop !== undefined && { 'x-photo-crop': crop }),
				},
			}),
		)
	}
	return {
		get,
		expire() {
			now = 45000
		},
	}
}
test.skipIf(!available)(
	'fresh album and revision checks before and after decoding, even on a cached position',
	async () => {
		const jpeg = picture()
		let shared = true,
			downloads = 0,
			change = false
		const item = {
			id: 7,
			filename: 'sample.JPG',
			type: 'photo',
			additional: {
				thumbnail: { unit_id: 3, cache_key: 'first', xl: 'ready' },
			},
		}
		const read = library(
			{ album: 1, share: 'sample', sid: 'sample' },
			async (_, init) => {
				const fields = new URLSearchParams(String(init?.body))
				const rows = (list: unknown[]) =>
					Response.json({ success: true, data: { list } })
				switch (fields.get('api')) {
					case 'SYNO.Foto.UserInfo':
						return Response.json({ success: true, data: { id: 5 } })
					case 'SYNO.Foto.Browse.Album':
						return rows(
							shared
								? [
										{
											id: 1,
											passphrase: 'sample',
											item_count: 2,
											name: 'Example',
										},
									]
								: [],
						)
					case 'SYNO.Foto.Browse.Item':
						return rows([item])
					case 'SYNO.Foto.Download':
						expect(fields.get('item_id')).toBe('[7]')
						expect(fields.get('_sharing_id')).toBe('sample')
						expect(fields.get('download_type')).toBe('source')
						downloads++
						if (change) item.id++
						break
					case 'SYNO.Foto.Thumbnail':
						break
					default:
						throw Error()
				}
				return new Response(new Uint8Array(jpeg), {
					headers: { 'Content-Type': 'image/jpeg' },
				})
			},
		)
		const { get } = await fixture(read)
		const revision = (await get()).headers.get('x-photo-source')
		expect(revision).toMatch(/^[0-9a-f]{64}$/)
		const header = revision + ',0,0,500000,500000'
		expect((await get(header, undefined, '2')).status).toBe(403)
		expect((await get(header + ',')).status).toBe(400)
		const result = await get(header)
		expect(result.headers.get('x-photo-crop')).toBe(header)
		expect(dimensions(new Uint8Array(await result.arrayBuffer()))).toEqual([
			80, 48,
		])
		item.additional.thumbnail.cache_key = 'second'
		expect((await get(header)).status).toBe(409)
		expect(downloads).toBe(1)
		item.additional.thumbnail.cache_key = 'first'
		change = true
		expect((await get(header)).status).toBe(409)
		item.type = 'video'
		expect(
			(await read.photo(album, 0, true))?.headers['X-Photo-Source'],
		).toBeUndefined()
		item.type = 'photo'
		item.filename = 'sample.raw'
		expect(
			(await read.photo(album, 0))?.headers['X-Photo-Source'],
		).toBeUndefined()
		shared = false
		expect((await get(header)).status).toBe(410)
		expect((await get()).status).toBe(403)
	},
)
test('disconnects and overload cancel work, keep only newest and leave previews independent', async () => {
	const header = source + ',' + whole
	let active = 0,
		high = 0,
		starts = 0
	const { get, expire } = await fixture({
		async photo() {
			return null
		},
		async crop(_, __, { signal }) {
			high = Math.max(high, ++active)
			if (++starts <= 2)
				await new Promise<void>((resolve) =>
					signal.addEventListener('abort', () => resolve(), { once: true }),
				)
			active--
			return new Uint8Array(1)
		},
	})
	const stop = new AbortController()
	const first = get(header, stop.signal)
	expect((await get()).status).toBe(204)
	stop.abort()
	expect((await first).status).toBe(503)
	const burst = await Promise.all(Array.from({ length: 20 }, () => get(header)))
	expect(burst.map((r) => r.status)).toEqual([...Array(19).fill(503), 200])
	expect([high, starts]).toEqual([1, 3])
	expire()
	expect((await get(header)).status).toBe(403)
})

test.skipIf(!available)(
	'disconnect while streaming the original cancels the body and decoder',
	async () => {
		const start = Promise.withResolvers<void>()
		let cancelled = false
		const body = new ReadableStream<Uint8Array>({
			pull() {
				start.resolve()
			},
			cancel() {
				cancelled = true
			},
		})
		const stop = new AbortController()
		const result = region(
			body,
			'jpeg_pipe',
			{ ...options(whole), signal: stop.signal },
			'ffmpeg',
		)
		await start.promise
		stop.abort()
		await expect(result).rejects.toThrow()
		expect(cancelled).toBe(true)
	},
)
test('lease expiry during a crop discards the response', async () => {
	const started = Promise.withResolvers<void>()
	const finish = Promise.withResolvers<void>()
	const { get, expire } = await fixture({
		async photo() {
			return null
		},
		async crop() {
			started.resolve()
			await finish.promise
			return new Uint8Array(1)
		},
	})
	const pending = get(source + ',' + whole)
	await started.promise
	expire()
	finish.resolve()
	expect((await pending).status).toBe(403)
})
