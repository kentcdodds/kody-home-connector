import { json } from './limits.mjs'
import { playerTransport } from './transport.mjs'
const peers = {
	home: 'https://home--dodds-family.kody.run/api/v1/playback/redeem',
	os: 'https://doddsos--dodds-family.kody.run/api/playback/redeem',
}
// A ticket is the only input. The issuer supplies the entire action,
// assignment and expiry at redemption. Never forward cookies or MCP auth.
export async function redeem(ticket, send = fetch) {
	if (typeof ticket !== 'string' || !/^(home|os)\.[a-f0-9]{64}$/.test(ticket))
		throw Error()
	const issuer = ticket.split('.')[0]
	const reply = await send(peers[issuer], {
		method: 'POST',
		redirect: 'error',
		credentials: 'omit',
		headers: { 'x-playback-ticket': ticket },
		signal: AbortSignal.timeout(3500),
	})
	if (
		reply.status !== 200 ||
		reply.redirected ||
		!reply.headers.get('content-type')?.startsWith('application/json')
	) {
		void reply.body?.cancel().catch(() => {})
		throw Error()
	}
	const grant = await json(reply)
	if (
		grant.issuer !== issuer ||
		!Number.isSafeInteger(grant.expires) ||
		grant.expires > Date.now() + 10000 ||
		grant.expires <= Date.now()
	)
		throw Error()
	return grant
}
export function bridge(db, service, enroll) {
	const player = playerTransport(
		db,
		service,
		(grant) => ({
			auth: { role: 'player', id: grant.action.player },
			expires: grant.expires,
		}),
		Date.now,
	)
	return (grant) => {
		const { issuer, action, expires } = grant
		if (expires <= Date.now()) throw Error()
		if (issuer === 'home') {
			const parent = { role: 'parent' }
			if (action.kind === 'listening') return service.listening(parent)
			if (action.kind !== 'manage' || typeof action.requestId !== 'string')
				throw Error()
			db.prepare('DELETE FROM play_receipts WHERE expires<?').run(
				Date.now() - 60000,
			)
			if (
				!db
					.prepare('INSERT OR IGNORE INTO play_receipts VALUES(?,?)')
					.run(action.requestId.toLowerCase(), expires).changes
			)
				throw Error()
			return service.manage(parent, action.change)
		}
		if (
			issuer !== 'os' ||
			action.kind !== 'player' ||
			action.player !== action.assignment?.who?.device ||
			!/^player-[0-9a-f]{64}$/.test(action.player)
		)
			throw Error()
		enroll(grant)
		return player(grant, action.request)
	}
}
