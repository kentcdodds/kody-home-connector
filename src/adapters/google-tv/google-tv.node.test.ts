import { createServer, type TLSSocket } from 'node:tls'
import { once } from 'node:events'
import {
	createCipheriv,
	createPublicKey,
	publicEncrypt,
	randomBytes,
	randomUUID,
	X509Certificate,
} from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, test } from 'vitest'
import { createHomeConnectorStorage } from '../../storage/index.ts'
import { connectorRuntimeSettings } from '../../storage/schema.ts'
import { createTestHomeConnectorConfig } from '../../test-home-connector-config.ts'
import { createGoogleTv, type Request } from './index.ts'
import {
	identity,
	open,
	frames,
	send,
	pairingSecret,
	encode,
	Fields,
	Editor,
} from './protocol.ts'

test('wire vectors and private fields', () => {
	expect(encode({ 10: { 1: 19, 2: 3 } }).toString('hex')).toBe('520408131003')
	expect(
		encode({ 1: 2, 2: 200, 20: { 1: { 1: 3, 2: 6 }, 3: 1 } }).toString('hex'),
	).toBe('080210c801a201080a04080310061801')
	const password = new Editor(
		new Fields(encode({ 1: { 1: 8, 2: 129 }, 2: { 1: 2 } })),
	)
	expect(password.editor).toBeUndefined()
	expect(() => password.edit('stale', 'x')).toThrow()
})
test('visible pairing, pinned persistent TLS, lease expiry, IME, wake and identity changes', async () => {
	const storage = await createHomeConnectorStorage(
		createTestHomeConnectorConfig({ dbPath: ':memory:' }),
	)
	const peer = await identity()
	const sockets = new Set<TLSSocket>()
	const commands: number[][] = []
	let on = false,
		dreaming = false
	let shown = '',
		client = '',
		edits = 0,
		pongs = 0,
		links = 0,
		refused = 0
	let control: TLSSocket | undefined, pair: TLSSocket | undefined
	const options = { ...peer, requestCert: true, rejectUnauthorized: false }
	const pairingServer = createServer(options, (s) => {
		pair = s
		sockets.add(s)
		const remote = s.getPeerX509Certificate()!
		const proof = pairingSecret(
			remote,
			new X509Certificate(peer.cert),
			Buffer.from([0xb2, 0xc3]),
		)
		shown = Buffer.from([proof[0], 0xb2, 0xc3]).toString('hex')
		frames(s, (m) => {
			if (m.num(1) !== 2 || m.num(2) !== 200) return s.destroy()
			if (m.msg(10)) send(s, { 1: 2, 2: 200, 11: {} })
			else if (m.msg(20)?.num(3) === 1) send(s, { 1: 2, 2: 200, 20: {} })
			else if (m.msg(30)?.num(2) === 1) send(s, { 1: 2, 2: 200, 31: {} })
			else if (proof.equals(m.msg(40)?.values.get(1) as Buffer)) {
				client = remote.fingerprint256
				send(s, { 1: 2, 2: 200, 41: { 1: proof } })
			} else s.destroy()
		})
	})
	const server = createServer(options, (s) => {
		sockets.add(s)
		if (s.getPeerX509Certificate()?.fingerprint256 !== client) {
			refused++
			return s.destroy()
		}
		control = s
		send(s, { 1: { 1: 0x27f } })
		frames(s, (m) => {
			if (m.msg(1)?.num(1) === 0x267) send(s, { 2: {} })
			if (m.msg(2)) {
				send(s, { 40: { 1: Number(on) } })
				send(s, { 8: { 1: 101 } })
			}
			if (m.msg(9)?.num(1) === 101) pongs++
			const key = m.msg(10)
			if (key) {
				const code = key.num(1)
				commands.push([code, key.num(2)])
				// Sleep and Wakeup are ignored. Only Power changes the display.
				if (code === 26) {
					dreaming = on
					on = true
					setTimeout(() => send(s, { 40: { 1: Number(on) } }), 100)
				}
			}
			if (m.msg(90)) links++
			const edit = m.msg(21)
			if (
				edit?.num(1) === 12 &&
				edit.num(2) === 7 &&
				edit.msg(3)?.msg(2)?.num(1) === 3
			)
				edits++
		})
	})
	for (const listener of [server, pairingServer]) {
		listener.listen(0, '127.0.0.1')
		await once(listener, 'listening')
	}
	const dial: typeof open = (host, port, id) =>
		open(
			host,
			((port === 6466 ? server : pairingServer).address() as { port: number })
				.port,
			id,
		)
	const tv = randomUUID(),
		device = '1'.repeat(64)
	const scan = async () => [{ name: 'Test', address: '127.0.0.1', device }]
	const start = () => createGoogleTv(storage, 'test', scan, dial)
	let remote = await start()
	const status = async () =>
		(
			(await remote.run({ action: 'status' })).rooms as Record<
				string,
				Record<string, string>
			>
		)[tv]
	const req = (args: Partial<Request>): Request => ({
		action: 'send',
		tv,
		nonce: randomUUID(),
		expires: Date.now() + 5000,
		...args,
	})
	const run = (args: Partial<Request>) => remote.run(req(args))
	async function sealed(key: string, id: string, value: string) {
		const pub = (await remote.run({ action: 'status' })).pub as string
		const input = req({ key, action: key === 'pair-code' ? 'finish' : 'send' })
		const raw = randomBytes(32),
			iv = randomBytes(12),
			cipher = createCipheriv('aes-256-gcm', raw, iv)
		cipher.setAAD(
			Buffer.from('remote/' + tv + '/' + key + '/' + input.nonce + '/1'),
		)
		const box = publicEncrypt(
			{
				key: createPublicKey({
					key: Buffer.from(pub, 'base64'),
					type: 'spki',
					format: 'der',
				}),
				oaepHash: 'sha256',
			},
			raw,
		)
		input.sealed = {
			iv: iv.toString('base64'),
			box: box.toString('base64'),
			data: Buffer.concat([
				cipher.update(JSON.stringify({ id, value })),
				cipher.final(),
				cipher.getAuthTag(),
			]).toString('base64'),
		}
		return remote.run(input)
	}
	try {
		const self = dial('127.0.0.1', 6466, peer)
		await once(self, 'close')
		expect(refused).toBe(1)
		await run({ action: 'pair', device })
		expect((await run({ action: 'pair', device, tv: 'other' })).sent).toBe(
			false,
		)
		const wrong = (await status()).attempt
		expect(
			(
				await sealed(
					'pair-code',
					wrong,
					(shown[0] === '0' ? '1' : '0') + shown.slice(1),
				)
			).sent,
		).toBe(false)
		expect((await sealed('pair-code', wrong, shown)).sent).toBe(false)
		await run({ action: 'pair', device })
		const expired = (await status()).attempt
		pair!.destroy()
		await expect.poll(async () => (await status()).state).toBe('expired')
		expect((await sealed('pair-code', expired, shown)).sent).toBe(false)
		await run({ action: 'pair', device })
		expect(
			(await sealed('pair-code', (await status()).attempt, shown)).sent,
		).toBe(true)
		await expect.poll(async () => (await status()).state).toBe('ready')
		await expect.poll(() => pongs).toBe(1)
		expect(
			(await storage.db.findMany(connectorRuntimeSettings))[0].value_json,
		).toMatch(/^enc:v1:/)
		const wake = req({ key: 'wake' })
		expect((await remote.run(wake)).sent).toBe(true)
		expect((await remote.run(wake)).sent).toBe(false)
		expect((await run({ key: 'wake', expires: Date.now() - 1 })).sent).toBe(
			false,
		)
		expect((await status()).on).toBe(false)
		expect((await run({ key: 'wake' })).sent).toBe(true)
		await expect.poll(async () => (await status()).on).toBe(true)
		expect((await run({ key: 'sleep' })).sent).toBe(false)
		await sleep(2000)
		expect((await run({ key: 'wake' })).sent).toBe(true)
		send(control!, { 20: { 1: { 1: 12, 2: 1 }, 2: { 1: 7, 3: 4, 4: 3 } } })
		await expect.poll(async () => (await status()).editor).toBeTruthy()
		const editor = (await status()).editor
		expect((await sealed('text', editor, 'test')).sent).toBe(true)
		expect((await sealed('link', '', 'https://example.org/')).sent).toBe(true)
		await expect.poll(() => edits + links).toBe(2)
		send(control!, { 21: { 1: 0 } })
		await expect.poll(async () => (await status()).editor).toBeUndefined()
		expect((await sealed('text', editor, 'test')).sent).toBe(false)
		const hold = { key: 'ok', hold: 'abc123456789' }
		await run({ ...hold, phase: 'down' })
		await run({ ...hold, phase: 'keep' })
		await sleep(1200)
		expect((await run({ ...hold, phase: 'keep' })).sent).toBe(false)
		expect(commands).toEqual([
			[26, 3],
			[23, 1],
			[23, 2],
		])
		expect(dreaming).toBe(false)
		remote.close()
		remote = await start()
		await expect.poll(async () => (await status()).state).toBe('ready')
		await run({ key: 'up', phase: 'down', hold: 'abc123456790' })
		await run({ action: 'forget' })
		await expect.poll(() => commands.at(-1)).toEqual([19, 2])
		expect(await status()).toBeUndefined()
		expect((await run({ action: 'forget' })).sent).toBe(true)
		await run({ action: 'pair', device })
		await sealed('pair-code', (await status()).attempt, shown)
		await expect.poll(async () => (await status()).state).toBe('ready')
		remote.close()
		server.setSecureContext(await identity())
		remote = await start()
		await expect.poll(async () => (await status()).state).toBe('repair')
		expect((await run({ key: 'ok' })).sent).toBe(false)
	} finally {
		remote.close()
		for (const s of sockets) s.destroy()
		pairingServer.close()
		server.close()
		await storage.close()
	}
}, 20000)
