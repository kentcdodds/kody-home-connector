// Inject Home's evaluateHouse and a synchronous snapshot of the latest
// authenticated assignment and policy. No device-supplied time or placement.
export function housePermit(evaluateHouse, snapshot) {
	return ({ player, room, kind, action, volume, now }) => {
		const { policy, who } = snapshot(player)
		if (
			!policy ||
			!who ||
			!policy.targets.some((t) => t.type === kind && t.id === room && t.room)
		)
			return { allowed: false }
		const check = (verb, t, level) =>
			evaluateHouse(
				policy,
				{
					who,
					type: kind,
					target: room,
					action: verb,
					...(level !== undefined && { volume: level }),
				},
				t,
			)
		const play = (t) => {
			const d = check('play', t)
			const rule = policy.rules.find((r) => r.id === d.ruleId)
			const limit = kind === 'speaker' ? check('volume', t, 0) : null
			return {
				...d,
				maxVolume: Math.min(
					rule?.maxVolume ?? d.maxVolume ?? 25,
					limit?.maxVolume ?? 100,
				),
			}
		}
		const decision = play(now)
		if (!decision.allowed) return { allowed: false }
		if (
			kind === 'speaker' &&
			['pause', 'volume'].includes(action) &&
			!check(action, now, volume).allowed
		)
			return { allowed: false }
		// Check each real minute and intervening absolute expiries for the next
		// five minutes. A farther boundary is resolved by subsequent renewals.
		let until = now + 360000
		const boundaries = new Set()
		for (let at = now - (now % 60000) + 60000; at <= until; at += 60000)
			boundaries.add(at)
		for (const rule of policy.rules)
			if (rule.expiresAt > now && rule.expiresAt <= until)
				boundaries.add(rule.expiresAt)
		const cap = decision.maxVolume ?? 25
		for (const at of [...boundaries].sort((a, b) => a - b)) {
			const next = play(at)
			if (!next.allowed || (next.maxVolume ?? 25) < cap) {
				until = at
				break
			}
		}
		return { allowed: true, cap, until }
	}
}
