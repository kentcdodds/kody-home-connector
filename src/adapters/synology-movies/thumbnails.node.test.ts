import { test, expect } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import { library, MissingShare, opaque } from './library.ts'
import { thumbnails } from './thumbnails.ts'

const key = () => randomBytes(32).toString('hex')
const bearer = key(),
	album = key()
const hash = createHash('sha256').update(bearer).digest('hex')
const request = (length: number, token = bearer) =>
	new Request('https://localhost/thumbnails', {
		headers: {
			authorization: 'Bearer ' + token,
			'x-positions': Array.from({ length }, (_, i) => album + ':' + i).join(
				',',
			),
		},
	})
test('scoped credential, strict limits, ordered partial results and mid-read revocation', async () => {
	let active = [hash],
		calls = 0,
		max = 0,
		running = 0
	const serve = thumbnails(
		() => active,
		() => async (_, offset) => {
			calls++
			running++
			max = Math.max(max, running)
			await new Promise((r) => setTimeout(r, 1))
			running--
			if (offset === 1) throw new MissingShare()
			if (offset === 2) throw Error()
			if (offset === 3) return { key: key(), bytes: new Uint8Array(131073) }
			if (offset === 4) return { key: key(), bytes: new Uint8Array(8) }
			return null
		},
	)
	expect((await serve(request(1, key()))).status).toBe(403)
	expect((await serve(request(13))).status).toBe(400)
	expect(calls).toBe(0)
	const result = await serve(request(12))
	expect(result.headers.get('cache-control')).toContain('no-store')
	expect(
		(await result.json()).tiles
			.slice(0, 5)
			.map((item: { status: string }) => item.status),
	).toEqual(['empty', 'removed', 'retry', 'retry', 'ok'])
	expect(max).toBe(3)
	const pending = serve(request(12))
	active = []
	expect((await pending).status).toBe(403)
	expect(calls).toBe(15)
})
test('batch shares permission checks, strips metadata, requests only small stills and rejects oversized output', async () => {
	let checks = 0,
		large = false
	const source = key()
	const readers = library(
		{ sid: key(), share: source, album: 1 },
		async (_, init) => {
			const fields = Object.fromEntries(new URLSearchParams(String(init?.body)))
			const rows = (list: unknown[]) =>
				Response.json({ success: true, data: { list } })
			if (fields.api === 'SYNO.Foto.Browse.Album') {
				checks++
				return rows([
					{ id: 1, name: 'Sample', passphrase: source, item_count: 3 },
				])
			}
			if (fields.api === 'SYNO.FotoTeam.Browse.Item') {
				expect(fields.additional).toBe('["thumbnail"]')
				return rows([
					{
						type: 'video',
						additional: {
							thumbnail: {
								unit_id: 2,
								cache_key: 'sample',
								xl: 'ready',
								sm: 'ready',
							},
						},
					},
				])
			}
			expect(fields.size).toBe('sm')
			return new Response(
				Uint8Array.from([
					255,
					216,
					255,
					225,
					0,
					4,
					77,
					77,
					255,
					192,
					0,
					7,
					8,
					0,
					1,
					large ? 4 : 0,
					1,
					255,
					218,
					0,
					2,
					1,
					255,
					217,
				]),
				{ headers: { 'content-type': 'image/jpeg' } },
			)
		},
	)
	const team = opaque('home.team.v1', 1, source)
	const batch = readers.thumbnails()
	const [first, second] = await Promise.all([batch(team, 0), batch(team, 1)])
	expect(checks).toBe(1)
	expect(first?.key).toBeTruthy()
	expect(first?.key === second?.key).toBe(true)
	expect(first?.bytes.includes(77)).toBe(false)
	large = true
	await expect(readers.thumbnails()(team, 0)).rejects.toThrow()
	expect(checks).toBe(2)
})
