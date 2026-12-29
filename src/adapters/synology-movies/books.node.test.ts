import { expect, test } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
	mkdtemp,
	mkdir,
	readFile,
	writeFile,
	symlink,
	rm,
	rename,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bookshelf } from './books.ts'

test.skipIf(
	['ffmpeg', 'ffprobe'].some(
		(tool) => spawnSync(tool, ['-version'], { stdio: 'ignore' }).status !== 0,
	),
)(
	'private audio grants, original ranges, chapters, jacket, restart and household resume',
	async () => {
		const dir = await mkdtemp(join(tmpdir(), 'audio-lab-'))
		const root = join(dir, 'library'),
			data = join(dir, 'data')
		const random = () => randomBytes(32).toString('hex')
		const secret = random(),
			a = random(),
			b = random(),
			active = [a, b]
		let shelf = bookshelf(root, data, secret)
		try {
			await mkdir(root)
			const file = join(root, 'fixture.m4b'),
				meta = join(dir, 'tags.txt')
			await writeFile(
				meta,
				';FFMETADATA1\nartist=Example\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=One\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1000\nEND=2000\ntitle=Two\n',
			)
			execFileSync(
				'ffmpeg',
				[
					'-v',
					'error',
					'-f',
					'lavfi',
					'-i',
					'sine=d=2',
					'-f',
					'lavfi',
					'-i',
					'color=s=180x180:d=0.04',
					'-i',
					meta,
					'-map',
					'0:a',
					'-map',
					'1:v',
					'-map_metadata',
					'2',
					'-map_chapters',
					'2',
					'-c:a',
					'aac',
					'-c:v',
					'mjpeg',
					'-disposition:v',
					'attached_pic',
					'-threads',
					'1',
					'-f',
					'mp4',
					file,
				],
				{ stdio: 'ignore' },
			)
			await symlink(file, join(root, 'link.m4b'))
			const original = await readFile(file)
			await shelf.start()
			const issue = async (device: string) => {
				const grant = await shelf.grant({ active, device })
				if (!('key' in grant)) throw Error()
				return grant.key!
			}
			const first = await issue(a),
				second = await issue(b)
			let id = ''
			function request(
				key: string,
				path = '',
				headers: Record<string, string> = {},
			) {
				return shelf.request(
					new Request('https://localhost/books' + path, {
						method: path === '/place' ? 'POST' : 'GET',
						headers: {
							Authorization: 'Bearer ' + key,
							'X-Book': id,
							...headers,
						},
					}),
				)
			}
			expect((await request(random())).status).toBe(403)
			await expect
				.poll(async () => (await (await request(first)).json()).books.length)
				.toBe(1)
			id = (await (await request(first)).json()).books[0].id
			const item = await (await request(first, '/item')).json()
			expect(item.file).toBeUndefined()
			expect(item.chapters.map((c: { start: number }) => c.start)).toEqual([
				0, 1000,
			])
			expect((await request(first, '/cover')).status).toBe(200)
			expect(
				(await request(first, '/audio', { Range: 'bytes=0-99999999' })).status,
			).toBe(416)
			const range = await request(first, '/audio', { Range: 'bytes=2-13' })
			expect(range.status).toBe(206)
			expect(
				Buffer.from(await range.arrayBuffer()).equals(original.subarray(2, 14)),
			).toBe(true)
			expect(
				(await request(first, '/place', { 'x-position': '1234' })).status,
			).toBe(200)
			expect((await (await request(second, '/item')).json()).at).toBe(1234)
			const listing = await shelf.grant({ active: [a, b], query: '' })
			expect(!!listing.books?.[0]?.image).toBe(true)
			expect(!!listing.books?.[0]?.resumeChapter).toBe(true)
			expect(!!(await shelf.grant({ active: [a, b], id })).book?.image).toBe(
				true,
			)
			shelf.close()
			shelf = bookshelf(root, data, secret)
			await shelf.start()
			expect((await (await request(first, '/item')).json()).at).toBe(1234)
			await shelf.grant({ active: [b] })
			expect((await request(first, '/item')).status).toBe(403)
			expect(
				(await readFile(join(data, 'index'), 'utf8')).startsWith('enc:v1:'),
			).toBe(true)
			expect((await readFile(file)).equals(original)).toBe(true)
			// A shorter recording under the same name must not resume past its end.
			const shorter = join(dir, 'shorter.m4b')
			execFileSync('ffmpeg', [
				...['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=1'],
				...['-c:a', 'aac', '-f', 'mp4', shorter],
			])
			await rename(shorter, file)
			await expect
				.poll(
					async () => {
						const row = await (await request(second, '/item')).json()
						return row.duration < 1234 && row.at === undefined
					},
					{ timeout: 8000 },
				)
				.toBe(true)
			await rename(root, join(dir, 'offline'))
			await expect(
				request(second, '/audio', { Range: 'bytes=0-2' }),
			).rejects.toThrow()
		} finally {
			shelf.close()
			await rm(dir, { recursive: true, force: true })
		}
	},
	15000,
)
