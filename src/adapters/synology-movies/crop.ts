import { promisify } from 'node:util'
import { execFile, spawn } from 'node:child_process'
import { open, unlink, statfs } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { clean } from './jpeg.ts'

export const maxBytes = 64000000
export const maxPixels = 80000000

export function rectangle(header: string) {
	const match = /^([0-9a-f]{64})(?:,(?:0|[1-9]\d{0,5}|1000000)){4}$/.exec(
		header,
	)
	if (!match) return
	const [left, top, right, bottom] = header.split(',').slice(1).map(Number)
	if (left >= right || top >= bottom) return
	return { header, source: match[1], left, top, right, bottom }
}
export type Crop = NonNullable<ReturnType<typeof rectangle>> & {
	signal: AbortSignal
}

// One decoder and at most one successor. Wait for close (including after
// SIGKILL) so rapid changes of direction cannot pile up native processes.
export function latest() {
	let running = false
	let current: AbortController | undefined
	let waiting: (() => void) | undefined
	return async function run<T>(
		signal: AbortSignal,
		task: (signal: AbortSignal) => Promise<T>,
	) {
		signal.throwIfAborted()
		current?.abort()
		const controller = new AbortController()
		current = controller
		const stop = AbortSignal.any([
			signal,
			controller.signal,
			AbortSignal.timeout(5000),
		])
		if (running) {
			waiting?.()
			await new Promise<void>((resolve) => {
				waiting = resolve
			})
		}
		stop.throwIfAborted()
		running = true
		try {
			const result = await task(stop)
			stop.throwIfAborted()
			return result
		} finally {
			running = false
			waiting?.()
			waiting = undefined
		}
	}
}

export type Format = 'jpeg_pipe' | 'png_pipe' | 'mov'

export type Decoder = { ffmpeg: string; formats: ReadonlySet<Format> }

// Probe once when starting the listener. An absent codec must not disable
// previews or advertise a crop the installed tool cannot deliver.
export async function decoder(ffmpeg: string): Promise<Decoder> {
	const formats = new Set<Format>()
	try {
		const { stdout, stderr } = await promisify(execFile)(
			ffmpeg,
			['-decoders'],
			{ timeout: 1500, killSignal: 'SIGKILL' },
		)
		const has = (name: string) =>
			stdout.split('\n').some((row) => row.trim().split(/\s+/)[1] === name)
		if (has('mjpeg') && (await rotatesJpeg(ffmpeg).catch(() => false)))
			formats.add('jpeg_pipe')
		if (has('png')) formats.add('png_pipe')
		const major = Number(/ffmpeg version (\d+)/.exec(stderr)?.[1])
		if (
			process.platform === 'linux' &&
			major >= 9 &&
			has('hevc') &&
			(await statfs('/dev/shm')).type === 0x01021994
		)
			formats.add('mov')
	} catch {
		/* Still previews do not need ffmpeg. */
	}
	return { ffmpeg, formats }
}

// Older builds list MJPEG but ignore EXIF. Run a quarter-turn through
// the real input and crop path before offering upright coordinates.
async function rotatesJpeg(ffmpeg: string) {
	const { stdout } = await promisify(execFile)(
		ffmpeg,
		[
			'-nostdin',
			'-loglevel',
			'error',
			'-f',
			'lavfi',
			'-i',
			'color=s=32x16',
			'-frames:v',
			'1',
			'-threads',
			'1',
			'-c:v',
			'mjpeg',
			'-f',
			'image2pipe',
			'pipe:1',
		],
		{
			encoding: 'buffer',
			timeout: 1500,
			killSignal: 'SIGKILL',
			maxBuffer: 65536,
		},
	)
	// Little-endian EXIF with a single Orientation (6) entry.
	const tag = Buffer.from(
		'ffe1002245786966000049492a0008000000010012010300010000000600000000000000',
		'hex',
	)
	const input = Buffer.concat([stdout.subarray(0, 2), tag, stdout.subarray(2)])
	const output = Buffer.from(
		await region(
			new Response(input).body!,
			'jpeg_pipe',
			{
				...rectangle('0'.repeat(64) + ',0,0,500000,500000')!,
				signal: AbortSignal.timeout(1500),
			},
			ffmpeg,
		),
	)
	const frame = output.indexOf(Buffer.from([255, 192]))
	return (
		frame >= 0 &&
		output.readUInt16BE(frame + 7) === 8 &&
		output.readUInt16BE(frame + 5) === 16
	)
}

// ffmpeg autorotates before user filters. Round both edges independently,
// retaining one pixel even at the extreme edge of a subpixel request.
function filters({ left, top, right, bottom }: Crop, format: Format) {
	function axis(size: string, start: number, end: number) {
		const origin = `min(${size}-1,round(${size}*${start}/1000000))`
		return { origin, length: `max(1,round(${size}*${end}/1000000)-${origin})` }
	}
	const x = axis('iw', left, right)
	const y = axis('ih', top, bottom)
	const scale = 'min(1,min(1920/iw,1080/ih))'
	// Composite on the viewer's black background before resampling so
	// invisible RGB values cannot bleed into adjacent visible pixels.
	const matte =
		format === 'png_pipe'
			? 'format=gbrap,premultiply=inplace=1:planes=7,format=gbrp,'
			: ''
	return `crop='${x.length}':'${y.length}':'${x.origin}':'${y.origin}':exact=1,${matte}scale='max(1,round(iw*${scale}))':'max(1,round(ih*${scale}))',setsar=1`
}

// A tiled HEIC needs random access to assemble the primary image. On
// Linux use only tmpfs, unlink before the first byte, and give ffmpeg
// the descriptor. The original never has a name or outlives this read.
async function scratch() {
	if ((await statfs('/dev/shm')).type !== 0x01021994) throw Error()
	const name = '/dev/shm/' + randomUUID()
	const file = await open(name, 'wx+', 0o600)
	try {
		await unlink(name)
	} catch (error) {
		await file.close()
		throw error
	}
	return file
}

async function consume(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	write: (value: Uint8Array, offset: number) => Promise<boolean>,
	signal: AbortSignal,
) {
	let total = 0
	for (;;) {
		signal.throwIfAborted()
		const { done, value } = await reader.read()
		if (done) return
		if (total + value.length > maxBytes) throw Error()
		if (!(await write(value, total))) return
		total += value.length
	}
}

export async function region(
	body: ReadableStream<Uint8Array>,
	format: Format,
	crop: Crop,
	ffmpeg: string,
) {
	const { signal } = crop
	signal.throwIfAborted()

	const reader = body.getReader()
	const cancel = () => {
		void reader.cancel().catch(() => {})
	}
	signal.addEventListener('abort', cancel, { once: true })
	try {
		if (format !== 'mov' || process.platform !== 'linux')
			return await decode(reader, format, crop, ffmpeg)
		const file = await scratch()
		try {
			await consume(
				reader,
				async (value, offset) => {
					const { bytesWritten } = await file.write(
						value,
						0,
						value.length,
						offset,
					)
					if (bytesWritten !== value.length) throw Error()
					return true
				},
				signal,
			)
			return await decode(reader, format, crop, ffmpeg, file.fd)
		} finally {
			await file.close()
		}
	} finally {
		signal.removeEventListener('abort', cancel)
		cancel()
	}
}
async function decode(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	format: Format,
	crop: Crop,
	ffmpeg: string,
	fd?: number,
) {
	const { signal } = crop
	signal.throwIfAborted()
	// On the NAS cap the entire process, including codec buffers and tiled
	// inputs. Pass arguments separately. No path or shell text from the caller.
	const args = [
		'-nostdin',
		'-loglevel',
		'error',
		'-protocol_whitelist',
		fd === undefined ? 'pipe' : 'fd',
		'-threads',
		'1',
		'-filter_complex_threads',
		'1',
		'-max_pixels',
		String(maxPixels),
		'-f',
		format,
		...(fd === undefined ? ['-i', 'pipe:0'] : ['-fd', '3', '-i', 'fd:']),
		'-frames:v',
		'1',
		'-an',
		'-sn',
		'-dn',
		'-filter_complex',
		filters(crop, format),
		'-map_metadata',
		'-1',
		'-threads',
		'1',
		'-c:v',
		'mjpeg',
		'-pix_fmt',
		'yuvj420p',
		'-q:v',
		'3',
		'-f',
		'image2pipe',
		'pipe:1',
	]
	const child =
		process.platform === 'linux'
			? spawn(
					'/bin/sh',
					[
						'-c',
						'ulimit -v 655360 || exit 1; exec nice -n 10 "$@"',
						'crop',
						ffmpeg,
						...args,
					],
					{ stdio: ['pipe', 'pipe', 'ignore', fd ?? 'ignore'] },
				)
			: spawn(ffmpeg, args, { stdio: ['pipe', 'pipe', 'ignore'] })
	const close = new Promise<number | null>((resolve) => {
		child.once('error', () => resolve(null))
		child.once('close', resolve)
	})
	const abort = () => {
		child.kill('SIGKILL')
		void reader.cancel().catch(() => {})
	}
	signal.addEventListener('abort', abort, { once: true })
	const chunks: Buffer[] = []
	let size = 0
	child.stdout!.on('data', (chunk: Buffer) => {
		size += chunk.length
		if (size > 2000000) abort()
		else chunks.push(chunk)
	})
	// -frames:v 1 may close stdin while a motion clip or gain map is
	// still arriving. Stop feeding the pipe and judge the primary frame
	// by process status and the complete JPEG below. Read errors still fail.
	const input = child.stdin!
	input.on('error', () => {})
	child.once('close', () => {
		void reader.cancel().catch(() => {})
	})
	try {
		if (fd === undefined)
			await consume(
				reader,
				(value) =>
					new Promise<boolean>((resolve) => {
						input.write(value, (error) => resolve(!error))
					}),
				signal,
			)
		input.end()
		if ((await close) !== 0 || size > 2000000) throw Error()
		signal.throwIfAborted()
		return clean(Buffer.concat(chunks), 1920)
	} finally {
		signal.removeEventListener('abort', abort)
		abort()
		await close
	}
}
