import { Worker } from 'node:worker_threads'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { HomeConnectorConfig } from '../../config.ts'

// Keep Photos selectors out of process-wide HTTP instrumentation. The
// worker has no telemetry preload, no stdio output and no other adapters.
export function movies(config: HomeConnectorConfig) {
	const path = join(config.dataPath, 'synology-movies.enc')
	let worker: Worker | undefined
	let serial = 0
	const pending = new Map<number, (value?: Record<string, unknown>) => void>()
	function start() {
		const child = new Worker(new URL('./worker.ts', import.meta.url), {
			workerData: {
				path,
				booksRoot: config.audiobookLibraryPath,
				ffmpeg: config.ffmpegPath,
				sharedSecret: config.sharedSecret,
			},
			execArgv: [],
			env: { PATH: process.env.PATH },
			stdout: true,
			stderr: true,
		})
		worker = child
		child.on('message', ({ id, value }) => pending.get(id)?.(value))
		child.on('error', () => {})
		child.on('exit', () => {
			worker = undefined
			for (const complete of pending.values()) complete()
		})
		child.unref()
	}
	if (config.sharedSecret && existsSync(path)) start()
	return async (action: string, args: Record<string, unknown>) => {
		if (!worker && action === 'status' && !existsSync(path))
			return { prepared: false, bound: false, enabled: false }
		if (!worker && action !== 'prepare' && !existsSync(path))
			return action === 'album_probe'
				? { failed: 'pairing', paired: false }
				: undefined
		if (!config.sharedSecret || pending.size >= 32) return
		if (!worker) start()
		return new Promise<Record<string, unknown> | undefined>((resolve) => {
			const id = ++serial
			const child = worker!
			// Setup may read and decode several clips from a slow NAS.
			const timeout =
				action === 'register'
					? 2400
					: action === 'album_probe'
						? 90000
						: action === 'probe' || action === 'enable'
							? 60000
							: 30000
			// Leave time to close a provisional listener and deliver the reply.
			const deadline = Date.now() + timeout - 100
			const timer = setTimeout(() => {
				child.postMessage({ id, cancel: true })
				complete()
			}, timeout)
			function complete(value?: Record<string, unknown>) {
				clearTimeout(timer)
				pending.delete(id)
				resolve(
					value ??
						(action === 'album_probe'
							? { failed: 'worker', paired: false }
							: undefined),
				)
			}
			pending.set(id, complete)
			child.postMessage({ id, action, args, deadline })
		})
	}
}
