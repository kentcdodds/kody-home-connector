import test from 'node:test'
import assert from 'node:assert/strict'
import {
	mkdtempSync,
	writeFileSync,
	existsSync,
	rmSync,
	statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { playbackHost } from './host.ts'
import { redeem, bridge } from './bridge.mjs'
import { DatabaseSync } from 'node:sqlite'
const ticket = 'home.' + crypto.randomUUID().replaceAll('-', '').repeat(2)
const request = () =>
	new Request('https://example.invalid/private/child-playback', {
		method: 'POST',
		headers: { 'x-playback-ticket': ticket },
	})
function host(t, source, enabled = true) {
	const dir = mkdtempSync(join(tmpdir(), 'supervisor-'))
	const file = join(dir, 'fixture.mjs')
	if (source) writeFileSync(file, source)
	const h = playbackHost(
		dir,
		enabled,
		source ? pathToFileURL(file) : undefined,
		40,
	)
	t.after(() => {
		h.close()
		rmSync(dir, { recursive: true, force: true })
	})
	return { h, dir }
}
test('disabled startup has no process state or listener', async (t) => {
	const { h, dir } = host(t, null, false)
	assert.equal((await h.handle(request())).status, 503)
	assert.equal(existsSync(join(dir, 'child-playback')), false)
})
test('private database and no ordinary connector credential accepted', async (t) => {
	const { h, dir } = host(t)
	const path = join(dir, 'child-playback', 'sessions.sqlite')
	for (
		let n = 0;
		n < 100 &&
		(!existsSync(path) ||
			(await h.handle(new Request('https://example.invalid'))).status === 503);
		n++
	)
		await delay(20)
	assert.equal(statSync(path).mode & 0o077, 0)
	const req = request()
	req.headers.set('authorization', 'Bearer invalid')
	assert.equal((await h.handle(req)).status, 404)
})
test('failed startup and crash during a write leave the parent responsive and never replay', async (t) => {
	const { h } = host(
		t,
		`
 import {existsSync,writeFileSync} from 'node:fs'
 const file=process.env.PLAYBACK_PATH
 if(!existsSync(file)){writeFileSync(file,'');throw Error()}
 process.send({ready:true})
 process.on('message',({id})=>{
 if(!existsSync(file+'.crash')){writeFileSync(file+'.crash','');process.exit(1)}
 process.send({id,result:{ok:true,isolated:!process.env.HOME&& !process.env.PATH}})
 })`,
	)
	const probe = () => h.handle(new Request('https://example.invalid'))
	for (let n = 0; n < 100 && (await probe()).status === 503; n++)
		await delay(20)
	assert.equal((await probe()).status, 404)
	assert.equal((await h.handle(request())).status, 503)
	for (let n = 0; n < 100 && (await probe()).status === 503; n++)
		await delay(20)
	assert.deepEqual(await (await h.handle(request())).json(), {
		ok: true,
		isolated: true,
	})
})
test('pinned issuer, expiry, command separation and replay', async (t) => {
	const db = new DatabaseSync(':memory:')
	t.after(() => db.close())
	let writes = 0
	const run = bridge(
		db,
		{
			manage() {
				writes++
			},
		},
		() => {},
	)
	const grant = {
		issuer: 'home',
		expires: Date.now() + 5000,
		action: { kind: 'manage', requestId: crypto.randomUUID() },
	}
	const send = async (url, init) => {
		assert.equal(new URL(url).host, 'home--dodds-family.kody.run')
		assert.equal(init.redirect, 'error')
		return Response.json(grant)
	}
	run(await redeem(ticket, send))
	assert.throws(() => run(grant))
	assert.throws(() => run({ ...grant, issuer: 'os' }))
	await assert.rejects(
		redeem(ticket, async () => Response.json({ ...grant, issuer: 'os' })),
	)
	await assert.rejects(
		redeem(ticket, async () => Response.json({ ...grant, expires: 0 })),
	)
	assert.equal(writes, 1)
})
