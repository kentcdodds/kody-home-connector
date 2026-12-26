import { mkdirSync, statSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { redeem } from './bridge.mjs'
import { supervisor } from './runtime.mjs'
import { network } from './output.mjs'
process.umask(0o077)
const dir = process.env.PLAYBACK_PATH
mkdirSync(dir, { recursive: true, mode: 0o700 })
if (statSync(dir).mode & 0o077) throw Error()
const db = new DatabaseSync(join(dir, 'sessions.sqlite'))
db.exec(
	'PRAGMA synchronous=FULL; PRAGMA cache_size=-1024; PRAGMA secure_delete=ON',
)
const path = join(dir, 'receivers.json')
const config = existsSync(path)
	? JSON.parse(readFileSync(path, 'utf8'))
	: { rooms: [] }
const { run, tick } = supervisor(db, config, network(config))
// Liveness means a supervision pass returned, not merely that IPC responded.
setInterval(() => {
	tick()
	process.send({ heartbeat: true })
}, 500)
process.on('disconnect', () => process.exit())
process.on('message', async ({ id, ticket }) => {
	try {
		const grant = await redeem(ticket)
		process.send({ id, result: run(grant) })
	} catch {
		process.send({ id })
	}
})
process.send({ ready: true })
