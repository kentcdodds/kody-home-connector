// Portable, side-effect free. Inputs come from the authority, never from the child.
export type HouseTarget = {
	id: string
	room: string
	type: 'speaker' | 'tv' | 'shade' | 'temperature'
}
export type HouseWho = { device: string; child?: string }
export type HouseRule = {
	id: string
	effect: 'allow' | 'block'
	who: { device: string } | { child: string } | { group: string }
	type?: HouseTarget['type']
	room?: string
	target?: string
	actions: string[]
	from?: string
	through?: string
	hours?: { days: number[]; start: number; end: number }
	expiresAt?: number
	maxVolume?: number
}
export type HousePolicy = {
	revision: number
	rules: HouseRule[]
	groups: Record<string, string[]>
	targets: HouseTarget[]
}
export type HouseRequest = {
	who: HouseWho
	type: HouseTarget['type']
	target: string
	action: string
	volume?: number
}
export type Decision = {
	allowed: boolean
	reason: string
	ruleId?: string
	maxVolume?: number
}

export const houseActions: Record<HouseTarget['type'], string[]> = {
	speaker: ['read', 'play', 'pause', 'mute', 'unmute', 'volume'],
	shade: ['read', 'open', 'close', 'position', 'stop'],
	temperature: ['read'],
	tv: [
		'play',
		...[
			'jellyfin',
			'vidangel',
			'disney',
			'moviesAnywhere',
			'prime',
			'peacock',
			'netflix',
			'espn',
			'youtube',
		].map((x) => 'app:' + x),
		...'up down left right select back home play pause rewind forward previous next volumeUp volumeDown mute power'
			.split(' ')
			.map((x) => 'key:' + x),
	],
}
const dayMs = 86400000
const fmt = new Intl.DateTimeFormat('en-CA', {
	timeZone: 'America/Denver',
	year: 'numeric',
	month: '2-digit',
	day: '2-digit',
	hourCycle: 'h23',
	hour: '2-digit',
	minute: '2-digit',
})
export function localTime(now: number) {
	const parts = Object.fromEntries(
		fmt.formatToParts(now).map((p) => [p.type, p.value]),
	)
	const date = parts.year + '-' + parts.month + '-' + parts.day
	return {
		date,
		minute: Number(parts.hour) * 60 + Number(parts.minute),
		day: new Date(date).getUTCDay() || 7,
	}
}
export function shiftDate(date: string, days: number) {
	return new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10)
}
export function active(r: HouseRule, now: number, local = localTime(now)) {
	if (r.expiresAt !== undefined && !(now < r.expiresAt)) return false
	let { date, day, minute } = local
	const h = r.hours
	if (h) {
		if (h.end < h.start && minute < h.end) {
			date = shiftDate(date, -1)
			day = day === 1 ? 7 : day - 1
			minute += 1440
		}
		if (
			!h.days.includes(day) ||
			minute < h.start ||
			minute >= h.end + (h.end < h.start ? 1440 : 0)
		)
			return false
	}
	return (!r.from || date >= r.from) && (!r.through || date <= r.through)
}
export function matchesWho(
	r: HouseRule,
	w: HouseWho,
	groups: HousePolicy['groups'],
) {
	const s = r.who
	if ('device' in s) return s.device === w.device
	if ('child' in s) return !!w.child && s.child === w.child
	return (
		s.group === 'kids' ||
		!!(
			w.child &&
			Object.hasOwn(groups, s.group) &&
			groups[s.group]?.includes(w.child)
		)
	)
}
function rank(r: HouseRule) {
	const h = r.hours
	return [
		Number(!r.id.startsWith('legacy.')),
		Number(!!(r.through || r.expiresAt)),
		r.from && r.through
			? -(Date.parse(r.through) - Date.parse(r.from))
			: -Number.MAX_SAFE_INTEGER,
		h ? 1 : 0,
		h ? -h.days.length : 0,
		h ? -((h.end - h.start + 1440) % 1440 || 1440) : 0,
		'device' in r.who
			? 3
			: 'child' in r.who
				? 2
				: r.who.group === 'kids'
					? 0
					: 1,
		Number(!!r.target),
		Number(!!r.room),
		Number(!!r.type),
		-r.actions.length,
		Number(r.effect === 'block'),
		-(r.maxVolume ?? 25),
	]
}
function compare(a: HouseRule, b: HouseRule) {
	const left = rank(a),
		right = rank(b)
	for (let i = 0; i < left.length; i++)
		if (left[i] !== right[i]) return left[i]! - right[i]!
	return a.id < b.id ? 1 : -1
}
export function evaluateHouse(
	policy: HousePolicy,
	request: HouseRequest,
	now: number,
): Decision {
	const { type, target, who, action, volume } = request
	const deny = (reason: string) => ({ allowed: false, reason })
	if (
		!Number.isSafeInteger(now) ||
		now < 0 ||
		now > 253402300799999 ||
		!who.device ||
		!Object.hasOwn(houseActions, type) ||
		!houseActions[type].includes(action)
	)
		return deny('Unknown action or identity')
	const matches = policy.targets.filter(
		(t) => t.type === type && t.id === target,
	)
	if (matches.length !== 1 || !matches[0]?.room)
		return deny('No unique room assignment')
	const { room } = matches[0]!
	const privateRoom = ['office', 'master-bedroom'].includes(
		room.toLowerCase().trim().replace(/ +/g, '-'),
	)
	let winner: HouseRule | undefined
	const local = localTime(now)
	for (const r of policy.rules) {
		if (
			(r.type && r.type !== type) ||
			(r.target && r.target !== target) ||
			(r.room && r.room !== room) ||
			(privateRoom && !r.room) ||
			!r.actions.includes(action) ||
			!matchesWho(r, who, policy.groups) ||
			!active(r, now, local)
		)
			continue
		if (!winner || compare(r, winner) > 0) winner = r
	}
	if (!winner)
		return deny(
			privateRoom
				? 'No active rule naming this private room'
				: 'No active matching rule',
		)
	const ruleId = winner.id
	if (winner.effect !== 'allow')
		return { ...deny('Blocked by ' + ruleId), ruleId }
	const maxVolume = winner.maxVolume ?? 25
	if (
		action === 'volume' &&
		!(
			typeof volume === 'number' &&
			Number.isInteger(volume) &&
			volume >= 0 &&
			volume <= maxVolume
		)
	)
		return { ...deny('Volume limit ' + maxVolume), maxVolume, ruleId }
	return {
		allowed: true,
		reason: 'Allowed by ' + ruleId,
		ruleId,
		...(action === 'volume' && { maxVolume }),
	}
}
