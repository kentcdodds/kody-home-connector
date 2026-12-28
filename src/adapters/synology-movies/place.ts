import { parks } from './parks.ts'
import { tiles } from './towns.ts'

// Only public map data is cached. Never memoize photo IDs or GPS fixes.
function lru<T>(limit: number) {
	const cache = new Map<string, T>()
	return (key: string, load: () => T): T => {
		const hit = cache.get(key)
		if (hit !== undefined) cache.delete(key)
		else if (cache.size >= limit) cache.delete(cache.keys().next().value!)
		const value = hit ?? load()
		cache.set(key, value)
		return value
	}
}
const polygon = lru<number[][]>(12)
const candidates = lru<{ lat: number; lon: number; name: string }[]>(24)

// Index each public boundary in the degree cells it intersects.
const parkCells = new Map<number, number[]>()
const cell = (x: number, y: number) => x + 360 * y
parks.forEach(([, west, south, east, north], index) => {
	for (let x = Math.floor(west / 10000); x <= Math.floor(east / 10000); x++)
		for (
			let y = Math.floor(south / 10000);
			y <= Math.floor(north / 10000);
			y++
		) {
			const key = cell(x, y),
				entries = parkCells.get(key) ?? []
			entries.push(index)
			parkCells.set(key, entries)
		}
})

export type Geography = {
	gps?: { latitude?: number | string; longitude?: number | string }
	address?: {
		city?: string
		town?: string
		village?: string
		county?: string
		state?: string
		country?: string
	}
}

// Only parse a polygon after its bounds match. Toggle again for interior holes.
export function contains(rings: number[][], x: number, y: number) {
	let inside = false
	for (const ring of rings) {
		for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
			const a = ring[i + 1],
				b = ring[j + 1]
			if (
				a > y !== b > y &&
				x < ((ring[j] - ring[i]) * (y - a)) / (b - a) + ring[i]
			)
				inside = !inside
		}
	}
	return inside
}

function coordinate(value: unknown) {
	if (typeof value === 'number') return value
	if (typeof value === 'string' && /^-?\d{1,3}(?:\.\d+)?$/.test(value))
		return Number(value)
	return NaN
}
export function parkName(gps: Geography['gps']) {
	const lat = coordinate(gps?.latitude),
		lon = coordinate(gps?.longitude)
	if (
		typeof lat !== 'number' ||
		typeof lon !== 'number' ||
		!Number.isFinite(lat) ||
		!Number.isFinite(lon) ||
		Math.abs(lat) > 90 ||
		Math.abs(lon) > 180
	)
		return ''
	const x = lon * 10000,
		y = lat * 10000
	for (const index of parkCells.get(cell(Math.floor(lon), Math.floor(lat))) ??
		[]) {
		const [name, left, bottom, right, top, rings] = parks[index]
		if (
			x >= left &&
			x <= right &&
			y >= bottom &&
			y <= top &&
			contains(
				polygon(String(index), () => JSON.parse(rings)),
				x,
				y,
			)
		)
			return name
	}
	return ''
}

function area(value: unknown) {
	if (
		typeof value !== 'string' ||
		value.length > 60 ||
		!/^[\p{L}\p{M} .’'()-]+$/u.test(value)
	)
		return ''
	return value.trim()
}
// GNIS describes points rather than municipal limits. Search across cell
// edges, restrict to the reported state and avoid claims of containment.
export function nearby(gps: Geography['gps'], state: string) {
	const lat = coordinate(gps?.latitude),
		lon = coordinate(gps?.longitude)
	if (
		!state ||
		!Number.isFinite(lat) ||
		!Number.isFinite(lon) ||
		Math.abs(lat) > 75 ||
		Math.abs(lon) > 180
	)
		return ''
	const eastKm = 111.32 * Math.cos((lat * Math.PI) / 180),
		radius = 2.5
	let best = radius * radius,
		name = ''
	for (
		let y = Math.floor(lat - radius / 110);
		y <= Math.floor(lat + radius / 110);
		y++
	)
		for (
			let x = Math.floor(lon - radius / eastKm);
			x <= Math.floor(lon + radius / eastKm);
			x++
		) {
			const key = state + ':' + y + ':' + x
			if (!tiles[key]) continue
			const towns = candidates(key, () =>
				tiles[key].split('|').map((row) => ({
					lat: y + Number(row.slice(0, 3)) / 1000,
					lon: x + Number(row.slice(3, 6)) / 1000,
					name: row.slice(6),
				})),
			)
			for (const town of towns) {
				const distance =
					((town.lat - lat) * 111.2) ** 2 + ((town.lon - lon) * eastKm) ** 2
				if (distance < best) {
					best = distance
					name = town.name
				}
			}
		}
	return name && best > 1 ? 'Near ' + name : name
}
export function placeLabel(data?: Geography) {
	const park = parkName(data?.gps)
	if (park) return park
	const a = data?.address
	const city =
		area(a?.city) ||
		area(a?.town) ||
		area(a?.village) ||
		nearby(data?.gps, area(a?.state)) ||
		area(a?.county)
	const region = area(a?.state) || area(a?.country)
	if (!city) return region || null
	return region && city !== region ? city + ', ' + region : city
}
