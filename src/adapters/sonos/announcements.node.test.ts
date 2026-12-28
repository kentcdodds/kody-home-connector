import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { createHomeConnectorStorage } from '../../storage/index.ts'
import { createTestHomeConnectorConfig } from '../../test-home-connector-config.ts'
import { createAnnouncements, recording } from './announcements.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'

function wav(n = 3200) {
	const b = Buffer.alloc(44 + n)
	b.write('RIFF')
	b.writeUInt32LE(36 + n, 4)
	b.write('WAVEfmt ', 8)
	b.writeUInt32LE(16, 16)
	b.writeUInt16LE(1, 20)
	b.writeUInt16LE(1, 22)
	b.writeUInt32LE(16000, 24)
	b.writeUInt32LE(32000, 28)
	b.writeUInt16LE(2, 32)
	b.writeUInt16LE(16, 34)
	b.write('data', 36)
	b.writeUInt32LE(n, 40)
	return b
}
it('rejects malformed, short, oversized and non-PCM audio', () => {
	expect(recording(wav(960000).toString('base64')).length).toBe(960044)
	for (const n of [3198, 960002, 3201])
		expect(() => recording(wav(n).toString('base64'))).toThrow()
	for (const i of [0, 4, 8, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
		const bad = wav()
		bad[i] ^= 1
		expect(() => recording(bad.toString('base64'))).toThrow()
	}
})
it('serializes competing saves, persists encrypted clips, and scopes in-flight streams to the player even during deletion', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'library-'))
	const config = createTestHomeConnectorConfig({
		port: 80,
		dbPath: join(dir, 'library.sqlite'),
	})
	let db = await createHomeConnectorStorage(config)
	let now = 0
	let library = createAnnouncements(config, db, () => now)
	let url = ''
	const host = '192.168.5.2'
	const call = async (body: object) =>
		(await library.call(JSON.stringify(body), async (_, request) => {
			if ('uri' in request) url = new URL(request.uri).pathname
			return { state: 'accepted', clipId: 'sample' }
		})) as {
			state: string
			revision: number
			items: { id: string; name: string }[]
			undo?: string
		}
	async function save(revision: number) {
		const upload = randomUUID()
		expect(
			(
				await call({
					action: 'part',
					upload,
					part: 0,
					data: wav().toString('base64'),
				})
			).state,
		).toBe('staged')
		return call({
			action: 'save',
			upload,
			revision,
			name: 'Synthetic test',
			rooms: ['den'],
			volume: 35,
		})
	}
	try {
		expect((await call({ action: 'live-capability' })).state).toBe('live-v1')
		const open = { action: 'live-open', session: 'a'.repeat(64), host }
		expect((await call({ ...open, host: '203.0.113.5' })).state).toBe(
			'unavailable',
		)
		expect((await call(open)).state).toBe('stream')
		expect((await call(open)).state).toBe('unavailable')
		expect(
			(
				await call({
					action: 'live-data',
					session: open.session,
					part: 0,
					end: true,
					data: '',
				})
			).state,
		).toBe('unavailable')
		const upload = randomUUID()
		const write = {
			action: 'save',
			upload,
			revision: 0,
			name: 'Example',
			rooms: ['den'],
			volume: 35,
		}
		await call({
			action: 'part',
			upload,
			part: 0,
			data: wav().toString('base64'),
		})
		const fixture = new DatabaseSync(config.dbPath)
		try {
			fixture.exec(
				"CREATE TRIGGER fail_save BEFORE INSERT ON sonos_libraries BEGIN SELECT RAISE(ABORT, 'test'); END",
			)
			expect((await call(write)).state).toBe('unavailable')
			fixture.exec('DROP TRIGGER fail_save')
			expect((await call(write)).revision).toBe(1)
			expect((await call({ ...write, revision: 1 })).state).toBe('unavailable')
		} finally {
			fixture.close()
		}
		for (let i = 1; i < 14; i++) expect((await save(i)).revision).toBe(i + 1)
		expect(
			(await Promise.all([save(14), save(14)])).map((x) => x.state).sort(),
		).toEqual(['changed', 'ok'])
		expect((await save(15)).state).toBe('full')
		await db.close()
		expect(readFileSync(config.dbPath).includes('Synthetic test')).toBe(false)
		db = await createHomeConnectorStorage(config)
		library = createAnnouncements(config, db, () => now)
		const { items } = await call({ action: 'list' })
		expect(items).toHaveLength(15)
		const id = items[0].id
		const playId = randomUUID()
		expect(
			(
				await call({
					action: 'play',
					playId,
					id,
					revision: 15,
					volume: 30,
					playerId: 'test',
					host,
				})
			).state,
		).toBe('accepted')
		expect(
			(
				await call({
					action: 'play',
					playId,
					id,
					revision: 15,
					volume: 30,
					playerId: 'test',
					host,
				})
			).state,
		).toBe('unknown')
		const removed = await call({ action: 'delete', revision: 15, id })
		expect(removed.items).toHaveLength(14)
		function get(remoteAddress: string, range?: string) {
			let status = 0,
				size = 0
			const res = {
				writeHead(code: number) {
					status = code
					return this
				},
				end(b?: Buffer) {
					size = b?.length ?? 0
				},
			}
			library.serve(
				{
					url,
					method: 'GET',
					socket: { remoteAddress },
					headers: { range },
				} as unknown as IncomingMessage,
				res as unknown as ServerResponse,
			)
			return [status, size]
		}
		expect(get('192.168.5.3')).toEqual([404, 0])
		expect(get(host)).toEqual([200, wav().length])
		expect(get(host, 'bytes=4-9')).toEqual([206, 6])
		expect(
			(await call({ action: 'undo', undo: removed.undo, revision: 16 })).items,
		).toHaveLength(15)
		now += 60001
		expect(get(host)).toEqual([404, 0])
	} finally {
		await db.close()
		rmSync(dir, { recursive: true, force: true })
	}
})
