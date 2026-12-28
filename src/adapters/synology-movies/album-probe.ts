import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadHomeConnectorConfig } from '../../config.ts'
import { decryptSecret } from '../../storage/encrypted-secret.ts'
import { albumApi } from './album-api.ts'
import { opaque, type Binding } from './library.ts'
import { manage, type Journal, handle } from './albums.ts'

// Manual only, inside the connector container. Never expose this through MCP.
const report = {
	paired: false,
	source: false,
	listed: false,
	privateViewer: false,
	readable: false,
	renamed: false,
	removed: false,
	added: false,
	deleted: false,
	originalPresent: false,
}
async function run() {
	if (!['team', 'incoming'].includes(process.argv[2] ?? '')) throw Error()
	const { sharedSecret, dataPath } = loadHomeConnectorConfig()
	const path = join(dataPath, 'synology-movies.enc')
	const binding: Binding = JSON.parse(
		decryptSecret(await readFile(path, 'utf8'), sharedSecret) ?? 'null',
	).binding
	const recipient = await readFile(path + '.recipient', 'utf8').then(
		Number,
		() => undefined,
	)
	const api = albumApi(binding, AbortSignal.timeout(90000))
	const journal: Journal = { created: {}, receipts: {} }
	const actor = 'a'.repeat(64)
	const request = async (input: object) =>
		manage(
			binding,
			api,
			{ kind: 'album', actor, until: Date.now() + 19000, request: input },
			journal,
			async () => {},
			recipient,
		)
	const source =
		process.argv[2] === 'team'
			? opaque('home.team.v1', binding.album, binding.share)
			: opaque('home.album.v1', binding.album, binding.share)
	const first = async (album: string) => {
		const data = await request({ action: 'search', album, offset: 0 })
		if (!('photos' in data) || !data.photos) throw Error()
		return data.photos[0]?.photo
	}
	const photo = await first(source)
	report.paired = true
	if (!photo) throw Error()
	report.source = true
	const name = 'Album probe ' + crypto.randomUUID()
	const me = await api.me()
	const prior = await api.albums(false)
	if (!me) throw Error()
	let created: number | undefined
	const create = api.create
	api.create = async (...args) => {
		const a = await create(...args)
		if (
			a &&
			Number.isSafeInteger(a.id) &&
			a.id > 0 &&
			!prior.some((old) => old.id === a.id)
		)
			created = a.id
		return a
	}
	try {
		const result = await request({
			action: 'create',
			key: crypto.randomUUID(),
			name,
			photos: [photo],
		})
		report.listed =
			!!created &&
			(await api.albums(false)).some(
				(a) => a.id === created && a.owner_user_id === me && a.item_count === 1,
			)
		if (!('album' in result) || !result.album || result.state !== 'confirmed')
			throw Error()
		report.privateViewer = true
		const album = result.album
		const member = await first(album)
		if (!member) throw Error()
		report.readable = true
		const change = async (data: object) => {
			const value = await request({ ...data, album, key: crypto.randomUUID() })
			if (!('state' in value) || value.state !== 'confirmed') throw Error()
			return true
		}
		report.renamed = await change({ action: 'rename', name: name + ' edited' })
		report.removed = await change({ action: 'remove', photos: [member] })
		report.added = await change({ action: 'add', photos: [photo] })
	} finally {
		const current = (await api.albums(false)).find(
			(a) =>
				a.id === created &&
				a.type === 'normal' &&
				a.owner_user_id === me &&
				(a.name === name || a.name === name + ' edited'),
		)
		if (
			current &&
			created &&
			(await api.me()) === me &&
			(!report.privateViewer || journal.created[handle(current)])
		) {
			await api.delete(created)
			report.deleted = !(await api.albums(false)).some((a) => a.id === created)
		}
		report.originalPresent = (await first(source)) === photo
	}
}
try {
	await run()
} catch {
	process.exitCode = 1
}
console.log(JSON.stringify(report))
if (!Object.values(report).every(Boolean)) process.exitCode = 1
