import { fork, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const unavailable = () =>
	new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } })
type Reply = {
	id: string
	result?: unknown
	ready?: boolean
	heartbeat?: boolean
}

// Start after the main server is listening. A failed child has no access to
// connector handles, MCP dispatch, Sentry, integration secrets or stdio.
export function playbackHost(
	dataPath: string,
	enabled: boolean,
	entry = new URL('./worker.mjs', import.meta.url),
	retryMs = 1000,
	heartbeatMs = 6500,
) {
	let child: ChildProcess | undefined,
		ready = false,
		closed = false,
		failures = 0
	let retry: NodeJS.Timeout | undefined
	const pending = new Map<string, (response: Response) => void>()
	function failed() {
		ready = false
		child = undefined
		for (const finish of pending.values()) finish(unavailable())
		if (!closed)
			retry = setTimeout(
				start,
				Math.min(60000, retryMs * 2 ** Math.min(6, failures++)),
			).unref()
	}
	function start() {
		try {
			const worker = fork(entry, [], {
				execArgv: ['--max-old-space-size=48'],
				env: { PLAYBACK_PATH: join(dataPath, 'child-playback') },
				silent: true,
				stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
			})
			child = worker
			const startup = setTimeout(() => worker.kill('SIGKILL'), 10000).unref()
			let lastBeat = performance.now()
			const watchdog = setInterval(
				() => {
					if (ready && performance.now() - lastBeat >= heartbeatMs) {
						ready = false
						worker.kill('SIGKILL')
					}
				},
				Math.min(250, heartbeatMs / 2),
			).unref()
			const settled = setTimeout(() => {
				if (ready) failures = 0
			}, 60000).unref()
			worker.on('error', () => {
				worker.kill('SIGKILL')
			})
			worker.once('close', () => {
				clearTimeout(startup)
				clearTimeout(settled)
				clearInterval(watchdog)
				failed()
			})
			worker.on('message', (reply: Reply) => {
				if (!reply || closed) return
				if (reply.heartbeat === true) {
					lastBeat = performance.now()
					return
				}
				if (reply.ready === true) {
					lastBeat = performance.now()
					clearTimeout(startup)
					ready = true
					return
				}
				const finish = pending.get(reply.id)
				if (finish)
					finish(
						reply.result === undefined
							? unavailable()
							: Response.json(reply.result, {
									headers: { 'cache-control': 'no-store' },
								}),
					)
			})
		} catch {
			failed()
		}
	}
	if (enabled) start()
	return {
		close() {
			closed = true
			ready = false
			clearTimeout(retry)
			child?.kill()
		},
		async handle(request: Request) {
			if (!ready || !child || pending.size >= 8 || closed) return unavailable()
			const ticket = request.headers.get('x-playback-ticket')
			if (
				request.method !== 'POST' ||
				(request.headers.get('content-length') ?? '0') !== '0' ||
				request.headers.has('transfer-encoding') ||
				new URL(request.url).search ||
				!ticket ||
				!/^(home|os)\.[a-f0-9]{64}$/.test(ticket) ||
				['origin', 'cookie', 'authorization', 'kody-synthetic'].some((k) =>
					request.headers.has(k),
				)
			)
				return new Response(null, { status: 404 })
			const worker = child
			return new Promise<Response>((resolve) => {
				const id = randomUUID()
				const timeout = setTimeout(() => finish(unavailable()), 8000)
				function finish(response: Response) {
					clearTimeout(timeout)
					pending.delete(id)
					resolve(response)
				}
				pending.set(id, finish)
				try {
					worker.send({ id, ticket }, (error) => {
						if (error) finish(unavailable())
					})
				} catch {
					finish(unavailable())
				}
			})
		},
	}
}
