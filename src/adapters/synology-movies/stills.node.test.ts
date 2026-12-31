import { test, expect } from 'vitest'
import { gateway } from './gateway.ts'
import { clean } from './jpeg.ts'
import { library, opaque, MissingPairing, MissingShare } from './library.ts'
import { captionPlace } from './caption-place.ts'

const album = opaque('home.album.v1', 1, 'sample')
const proof = 'hr1_' + '0'.repeat(64)
function request(token: string, position: string, path = '/photo') {
	return new Request('https://localhost' + path, {
		headers: { authorization: 'Bearer ' + token, 'x-position': position },
	})
}
test('single-purpose position grants, read coalescing, offline deadline and denial', async () => {
	let now = 0,
		reads = 0,
		exchanges = 0,
		denied = false
	const service = gateway({
		now: () => now,
		async resolve() {
			throw Error()
		},
		async redeem(ticket) {
			exchanges++
			if (ticket === proof)
				return {
					kind: 'stills',
					album,
					count: 8,
					until: now + 45000,
					next: 'hr1_' + '1'.repeat(64),
				}
			if (denied) return null
			throw Error()
		},
		async photo(_, position, videoStill) {
			if (position === 2 && !videoStill) return null
			reads++
			return { bytes: new Uint8Array(600000), headers: {} }
		},
	})
	const [key] = await service.register(proof)
	for (const position of ['8', '-1', '00', '1.5', '/', ''])
		expect((await service.request(request(key!, position))).status).toBe(403)
	expect((await service.request(request(key!, '1', '/range'))).status).toBe(403)
	expect((await service.request(request(key!, '1', '/photo?x'))).status).toBe(
		403,
	)
	expect(reads).toBe(0)
	const get = () => service.request(request(key!, '1'))
	await Promise.all([get(), get(), get()])
	expect((await get()).status).toBe(200)
	expect(reads).toBe(1)
	const still = request(key!, '2')
	still.headers.set('x-video-still', '1')
	expect((await service.request(request(key!, '2'))).status).toBe(204)
	expect((await service.request(still)).status).toBe(200)
	expect((await service.request(request(key!, '2'))).status).toBe(204)
	now = 16000
	expect((await get()).status).toBe(200)
	now = 44999
	expect((await get()).status).toBe(200)
	expect(exchanges).toBe(2)
	now++
	expect((await get()).status).toBe(403)
	denied = true
	const [next] = await service.register(proof)
	now += 16000
	await service.request(request(next!, '1'))
	expect((await service.request(request(next!, '1'))).status).toBe(403)
})
test('overlapping windows use four NAS reads and do not release late replies', async () => {
	let active = 0,
		high = 0,
		now = 0
	const service = gateway({
		now: () => now,
		async resolve() {
			throw Error()
		},
		async redeem() {
			return { kind: 'stills', album, count: 20, until: 45000, next: proof }
		},
		async photo() {
			high = Math.max(high, ++active)
			await new Promise((resolve) => setImmediate(resolve))
			active--
			return null
		},
	})
	const [key] = await service.register(proof)
	const get = (i: number) => service.request(request(key!, String(i)))
	const results = await Promise.all(Array.from({ length: 9 }, (_, i) => get(i)))
	expect(results.every((r) => r.status === 204)).toBe(true)
	expect(high).toBe(4)
	const last = get(10)
	now = 45000
	expect((await last).status).toBe(403)
})
test('share selection, XL cleanup, wall clock, coarse place and no video bytes', async () => {
	let shared = true,
		type = 'photo',
		downloads = 0
	const reader = library(
		{ album: 1, share: 'sample', sid: 'sample' },
		async (_, init) => {
			const fields = Object.fromEntries(new URLSearchParams(String(init?.body)))
			const rows = (list: unknown[]) =>
				Response.json({ success: true, data: { list } })
			if (fields.api === 'SYNO.Foto.UserInfo')
				return Response.json({ success: true, data: { id: 20 } })
			if (fields.api === 'SYNO.Foto.Browse.Album')
				return rows(
					shared
						? [{ id: 1, name: 'Sample', passphrase: 'sample', item_count: 2 }]
						: [],
				)
			if (fields.api === 'SYNO.Foto.Browse.Item') {
				expect(fields.passphrase).toBe('"sample"')
				return rows([
					{
						type,
						time: 1609459200,
						additional: {
							address: { city: 'Example', street: 'Hidden' },
							thumbnail: { unit_id: 2, cache_key: 'sample', xl: 'ready' },
						},
					},
				])
			}
			expect(fields.api).toBe('SYNO.Foto.Thumbnail')
			expect(fields.size).toBe('xl')
			downloads++
			return new Response(
				Uint8Array.from([
					255, 216, 255, 225, 0, 4, 77, 77, 255, 192, 0, 7, 8, 0, 1, 0, 1, 255,
					218, 0, 2, 1, 255, 217,
				]),
				{ headers: { 'content-type': 'image/jpeg' } },
			)
		},
	)
	const frame = await reader.photo(album, 0)
	expect(frame?.headers).toEqual({
		'X-Photo-Day': '2021-01-01',
		'X-Photo-Place': 'Example',
		'X-Photo-Time': '00:00',
	})
	expect(frame?.bytes.includes(77)).toBe(false)
	type = 'motion_photo'
	expect(await reader.photo(album, 0)).toEqual(frame)
	type = 'video'
	expect(await reader.photo(album, 1)).toBeNull()
	expect(await reader.photo(album, 1, true)).toEqual(frame)
	expect(await reader.photo(album, 2)).toBeNull()
	shared = false
	await expect(reader.photo(album, 0)).rejects.toThrow()
	expect(downloads).toBe(3)
})

test('one renewal across lanes and share removal invalidates cached positions', async () => {
	let now = 0,
		exchanges = 0
	const service = gateway({
		now: () => now,
		async resolve() {
			throw Error()
		},
		async redeem() {
			exchanges++
			return {
				kind: exchanges === 1 ? 'stills' : 'extend',
				album,
				count: 5,
				until: now + 45000,
				next: 'hr1_' + String(exchanges).repeat(64),
			}
		},
		async photo(_, position) {
			if (position === 3) throw new MissingShare()
			return { bytes: new Uint8Array(8), headers: {} }
		},
	})
	const [key] = await service.register(proof)
	const get = (i: number) => service.request(request(key!, String(i)))
	now = 16000
	await Promise.all([get(0), get(1), get(2)])
	expect(exchanges).toBe(2)
	now = 45001
	expect((await get(0)).status).toBe(200)
	const removed = request(key!, '3')
	removed.headers.set('x-photo-removal', '1')
	expect((await service.request(removed)).status).toBe(410)
	expect((await get(0)).status).toBe(403)
})

test('a renewal in flight cannot restore a removed share', async () => {
	let now = 0
	let finish = () => {}
	const service = gateway({
		now: () => now,
		async resolve() {
			throw Error()
		},
		async redeem(ticket) {
			const first = ticket === proof
			if (!first) await new Promise<void>((resolve) => (finish = resolve))
			return {
				kind: first ? 'stills' : 'extend',
				album,
				count: 5,
				until: now + 45000,
				next: 'hr1_' + '1'.repeat(64),
			}
		},
		async photo(_, position) {
			if (position === 3) throw new MissingShare()
			return { bytes: new Uint8Array(8), headers: {} }
		},
	})
	const [key] = await service.register(proof)
	const get = (i: number) => service.request(request(key!, String(i)))
	now = 16000
	expect((await get(0)).status).toBe(200)
	expect((await get(3)).status).toBe(403)
	finish()
	await new Promise((resolve) => setImmediate(resolve))
	expect((await get(0)).status).toBe(403)
})

function shared(photo: (album: string, position: number) => Promise<null>) {
	const clock = { now: 0 }
	const other = opaque('home.album.v1', 2, 'other')
	const service = gateway({
		now: () => clock.now,
		async resolve() {
			throw Error()
		},
		async redeem(ticket) {
			if (ticket !== proof && ticket !== second) throw Error()
			return {
				kind: 'stills',
				album: ticket === proof ? album : other,
				count: 20,
				until: clock.now + 60000,
				next: 'hr1_' + '1'.repeat(64),
			}
		},
		photo,
	})
	const get = (key: string | null, i: number) =>
		service.request(request(key!, String(i)))
	return { clock, service, get }
}
const second = 'hr1_' + '2'.repeat(64)
test('a lease ends after 45 seconds whatever the authority sends', async () => {
	const { clock, service, get } = shared(async () => null)
	const [key] = await service.register(proof)
	clock.now = 44999
	expect((await get(key!, 0)).status).toBe(204)
	clock.now = 45000
	expect((await get(key!, 0)).status).toBe(403)
})
test('losing the pairing ends every album, losing a share ends only its own', async () => {
	for (const [error, status] of [
		[new MissingPairing(), 403],
		[new MissingShare(), 204],
	] as const) {
		const { service, get } = shared(async (_, position) => {
			if (position === 3) throw error
			return null
		})
		const [a] = await service.register(proof)
		const [b] = await service.register(second)
		expect((await get(b!, 0)).status).toBe(204)
		expect((await get(a!, 3)).status).toBe(403)
		expect((await get(b!, 0)).status).toBe(status)
	}
})
test('a shared read survives the expiry of its first caller', async () => {
	const release: Array<() => void> = []
	const { clock, service, get } = shared(async (_, position) => {
		if (position < 4)
			await new Promise<void>((resolve) => release.push(resolve))
		return null
	})
	const [a] = await service.register(proof)
	const first = [0, 1, 2, 3, 4].map((i) => get(a!, i))
	clock.now = 30000
	const [b] = await service.register(proof)
	const joined = get(b!, 4)
	clock.now = 45001
	await new Promise((resolve) => setImmediate(resolve))
	release.forEach((done) => done())
	expect((await joined).status).toBe(204)
	expect((await first[4]!).status).toBe(403)
})
test('fill bytes before JPEG markers are allowed', () => {
	const body = [192, 0, 7, 8, 0, 1, 0, 1, 255, 218, 0, 2, 1, 255]
	const plain = Uint8Array.from([255, 216, 255, ...body, 217])
	const padded = Uint8Array.from([255, 216, 255, 255, ...body, 255, 217])
	expect(clean(padded)).toEqual(clean(plain))
})
test('offline places keep small localities and leave out single sites', () => {
	const place = captionPlace({
		gps: { latitude: 43.158, longitude: -71.406 },
		address: { state: 'New Hampshire' },
	})
	expect(place).not.toMatch(/school/i)
	expect(place).toMatch(/New Hampshire$/)
	expect(
		captionPlace({
			gps: { latitude: 40.40329, longitude: -111.60242 },
			address: { state: 'Utah', county: 'Utah County' },
		}),
	).toBe('Aspen Grove, Utah')
})

test('local tickets are position scoped, single use, and expire with their stills lease', async () => {
	let now = 0,
		exchanges = 0
	const clip = 'd'.repeat(64)
	const service = gateway({
		now: () => now,
		async redeem() {
			if (exchanges++) throw Error('offline')
			return { kind: 'stills', album, count: 2, next: proof, until: 45000 }
		},
		async photo() {
			return null
		},
		async resolve(a, i, f) {
			expect([a, i, f]).toEqual([album, 1, clip])
			return {
				size: 1,
				async read() {
					return new Uint8Array(1)
				},
			}
		},
	})
	const [grant] = await service.register(proof)
	const call = (path: string, token: string, position = '1', stamp = clip) =>
		service.request(
			new Request('https://localhost/' + path, {
				method: path === 'range' ? 'GET' : 'POST',
				headers: {
					authorization: 'Bearer ' + token,
					'x-position': position,
					'x-clip': stamp,
					range: 'bytes=0-0',
				},
			}),
		)
	expect((await call('ticket', grant!, '2')).status).toBe(403)
	expect((await call('ticket', grant!, '1', '')).status).toBe(403)
	const issue = async () =>
		(await call('ticket', grant!)).headers.get('x-ticket')!
	const old = await issue()
	now = 16000
	expect((await call('open', old)).status).toBe(403)
	const key = await issue()
	const play = (await call('open', key)).headers.get('x-playback')!
	expect((await call('open', key)).status).toBe(403)
	expect((await call('ticket', play)).status).toBe(403)
	expect((await call('renew', play)).status).toBe(204)
	expect((await call('range', play)).status).toBe(206)
	expect(exchanges).toBe(2)
	for (let i = 0; i < 64; i++) expect(await issue()).toBeTruthy()
	expect((await call('ticket', grant!)).status).toBe(429)
	now = 45000
	expect((await call('range', play)).status).toBe(403)
	expect((await call('ticket', grant!)).status).toBe(403)
})

test('an extend denial blocks a late video read and any outstanding ticket', async () => {
	let now = 0,
		grants = 0
	const service = gateway({
		now: () => now,
		async redeem() {
			if (grants++) return null
			return { kind: 'stills', album, count: 1, next: proof, until: 45000 }
		},
		async photo() {
			return null
		},
		async resolve() {
			return {
				size: 1,
				async read() {
					await new Promise((resolve) => setImmediate(resolve))
					return new Uint8Array(1)
				},
			}
		},
	})
	const [grant] = await service.register(proof)
	const call = (path: string, token: string) =>
		service.request(
			new Request('https://localhost/' + path, {
				method: path === 'range' ? 'GET' : 'POST',
				headers: {
					authorization: 'Bearer ' + token,
					'x-position': '0',
					'x-clip': 'a'.repeat(64),
					range: 'bytes=0-0',
				},
			}),
		)
	const issue = async () =>
		(await call('ticket', grant!)).headers.get('x-ticket')!
	const play = (await call('open', await issue())).headers.get('x-playback')!
	expect((await call('renew', play)).headers.get('x-lease-ms')).toBe('45000')
	now = 14000
	const outstanding = await issue()
	now = 16000
	expect((await call('range', play)).status).toBe(410)
	expect((await call('open', outstanding)).status).toBe(403)
	expect((await call('ticket', grant!)).status).toBe(403)
})

test('losing a share while opening a movie revokes the album and identifies removal', async () => {
	const service = gateway({
		async redeem() {
			return {
				kind: 'stills',
				album,
				count: 2,
				next: proof,
				until: Date.now() + 45000,
			}
		},
		async photo() {
			return null
		},
		async resolve() {
			throw new MissingShare()
		},
	})
	const [grant] = await service.register(proof)
	const post = (path: string, key: string) =>
		service.request(
			new Request('https://localhost/' + path, {
				method: 'POST',
				headers: {
					authorization: 'Bearer ' + key,
					'x-position': '1',
					'x-clip': '3'.repeat(64),
				},
			}),
		)
	const ticket = (await post('ticket', grant!)).headers.get('x-ticket')!
	const removed = await post('open', ticket)
	expect(removed.status).toBe(410)
	expect(removed.headers.get('x-album-removed')).toBe('1')
	expect((await service.request(request(grant!, '0'))).status).toBe(403)
})

test('a removal found by a photo read reaches an open video on renewal', async () => {
	let missing = false
	const service = gateway({
		async redeem() {
			return {
				kind: 'stills',
				album,
				count: 2,
				next: proof,
				until: Date.now() + 45000,
			}
		},
		async photo() {
			if (missing) throw new MissingShare()
			return null
		},
		async resolve() {
			return {
				size: 1,
				async read() {
					return new Uint8Array(1)
				},
			}
		},
	})
	const [grant] = await service.register(proof)
	const call = (path: string, token: string) =>
		service.request(
			new Request('https://localhost/' + path, {
				method: path === 'photo' ? 'GET' : 'POST',
				headers: {
					authorization: 'Bearer ' + token,
					'x-position': '1',
					'x-clip': '3'.repeat(64),
				},
			}),
		)
	const ticket = (await call('ticket', grant!)).headers.get('x-ticket')!
	const play = (await call('open', ticket)).headers.get('x-playback')!
	expect((await call('renew', play)).status).toBe(204)
	missing = true
	await call('photo', grant!)
	const renewed = await call('renew', play)
	expect(renewed.status).toBe(410)
	expect(renewed.headers.get('x-album-removed')).toBe('1')
})

test('local access survives lost status replies, stays bounded and honors refusal', async () => {
	let now = 0,
		checks = 0,
		refused = false
	const handle = 'hc1_' + 'b'.repeat(64)
	const service = gateway({
		now: () => now,
		async redeem(key) {
			if (key === proof)
				return {
					kind: 'stills',
					album,
					count: 1,
					next: handle,
					until: now + 24 * 3600000,
				}
			expect(key).toBe(handle)
			checks++
			if (refused) return null
			throw Error('unreachable')
		},
		async photo() {
			return null
		},
		async resolve() {
			return {
				size: 1,
				async read() {
					return new Uint8Array(1)
				},
			}
		},
	})
	await expect(service.register(handle)).rejects.toThrow()
	const [grant] = await service.register(proof)
	const call = (path: string, token: string) =>
		service.request(
			new Request('https://localhost/' + path, {
				method: path === 'range' ? 'GET' : 'POST',
				headers: {
					authorization: 'Bearer ' + token,
					'x-position': '0',
					'x-clip': 'a'.repeat(64),
					range: 'bytes=0-0',
				},
			}),
		)
	const ticket = (await call('ticket', grant!)).headers.get('x-ticket')!
	const play = (await call('open', ticket)).headers.get('x-playback')!
	expect((await call('open', ticket)).status).toBe(403)
	for (let i = 0; i < 185; i++) {
		now += 18000
		expect((await call('renew', play)).headers.get('x-lease-ms')).toBe('45000')
		if (i < 84) expect((await call('range', play)).status).toBe(206)
		expect((await service.request(request(grant!, '0'))).status).toBe(204)
	}
	expect(checks).toBe(185)
	refused = true
	now += 18000
	await call('renew', play)
	await new Promise((resolve) => setImmediate(resolve))
	expect((await call('range', play)).headers.get('x-album-removed')).toBe('1')
	expect((await call('ticket', grant!)).status).toBe(403)
	const [other] = await service.register(proof)
	now += 12 * 3600000
	expect((await service.request(request(other!, '0'))).status).toBe(403)
})

test('a restarted listener accepts only unexpired verifiers of this pairing and forgets refusals', async () => {
	const { localGrants } = await import('./local-grants.ts')
	const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
	const { randomUUID } = await import('node:crypto')
	const dir = mkdtempSync('./.test-grants-')
	try {
		const file = dir + '/albums'
		const secret = randomUUID(),
			pairing = randomUUID()
		const journal = localGrants(file, secret, pairing)
		let now = 0,
			refused = false
		const make = () =>
			gateway({
				journal,
				now: () => now,
				async redeem(key) {
					if (key === proof)
						return {
							kind: 'stills',
							album,
							count: 1,
							next: 'hc1_' + '2'.repeat(64),
							until: 43200000,
						}
					if (refused) return null
					throw Error()
				},
				async photo() {
					return null
				},
				async resolve() {
					throw Error()
				},
			})
		const [token] = await make().register(proof)
		expect(readFileSync(file, 'utf8').includes(album)).toBe(false)
		expect(localGrants(file, secret, randomUUID()).load()).toEqual([])
		now += 1800000
		const next = make()
		expect((await next.request(request(token!, '0'))).status).toBe(204)
		refused = true
		now += 18000
		await next.request(request(token!, '0'))
		await new Promise((resolve) => setImmediate(resolve))
		expect(journal.load()).toEqual([])
		expect((await make().request(request(token!, '0'))).status).toBe(403)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('stale photo and crop positions refresh while pinned ranges and paused renewals continue', async () => {
	let now = 0,
		refresh = false,
		revoked = false
	const next = 'hc1_' + 'a'.repeat(64)
	const service = gateway({
		now: () => now,
		async redeem(ticket) {
			if (revoked) return null
			return {
				kind: ticket === proof ? 'stills' : 'extend',
				album,
				count: 3,
				until: now + 43200000,
				next,
				refresh,
			}
		},
		async photo() {
			return null
		},
		async crop() {
			return new Uint8Array(1)
		},
		async resolve() {
			return {
				size: 1,
				async read() {
					return new Uint8Array(1)
				},
			}
		},
	})
	const [grant] = await service.register(proof)
	const call = (path: string, key: string) =>
		service.request(
			new Request('https://localhost/' + path, {
				method: path === 'range' ? 'GET' : 'POST',
				headers: {
					authorization: 'Bearer ' + key,
					'x-position': '2',
					'x-clip': 'a'.repeat(64),
					range: 'bytes=0-0',
				},
			}),
		)
	const ticket = (await call('ticket', grant!)).headers.get('x-ticket')!
	const play = (await call('open', ticket)).headers.get('x-playback')!
	const read = async (crop: boolean) => {
		const req = request(grant!, '1')
		req.headers.set('x-photo-removal', '1')
		if (crop)
			req.headers.set('x-photo-crop', 'a'.repeat(64) + ',0,0,1000000,1000000')
		return service.request(req)
	}
	for (const shifted of [false, false, true, true]) {
		refresh = shifted
		now += 18000
		expect((await call('renew', play)).status).toBe(204)
		await new Promise((resolve) => setImmediate(resolve))
		expect((await call('range', play)).status).toBe(206)
		expect((await read(false)).status).toBe(shifted ? 403 : 204)
		expect((await read(true)).status).toBe(shifted ? 403 : 200)
		// A film reopens by fingerprint even while photo positions are stale.
		expect((await call('ticket', grant!)).status).toBe(204)
	}
	revoked = true
	now += 18000
	await call('renew', play)
	await new Promise((resolve) => setImmediate(resolve))
	expect((await call('range', play)).headers.get('x-album-removed')).toBe('1')
	expect((await read(false)).status).toBe(410)
})
