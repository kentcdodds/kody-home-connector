import { placeLabel, type Geography } from './place.ts'
function admin(value: unknown) {
	// Never use a street, POI or personal label as a locality, even when an
	// upstream geocoder puts it under an administrative key.
	if (typeof value !== 'string') return undefined
	if (
		/(?:^|[ .(-])(?:road|rd|street|st(?=\.?$)|ave(?:nue)?|lane|ln|blvd|boulevard|way|drive|dr|court|ct|circle|highway|hwy|suite|apt|apartment|unit|plaza|mall|school|restaurant|cafe|café|hotel|inn|market|store|shop|office|company|llc|inc|corp|hospital|church|home|house|residence|private|work|business|parkway|pkwy|terrace|building|airport)(?:$|[ .)-])/iu.test(
			value.trim(),
		)
	)
		return undefined
	return value
}

// Only pass
// structured administrative fields and the offline park lookup.
export function captionPlace(data?: Geography) {
	const a = data?.address
	return placeLabel({
		gps: data?.gps,
		address: {
			city: admin(a?.city),
			town: admin(a?.town),
			village: admin(a?.village),
			county: admin(a?.county),
			state: admin(a?.state),
			country: admin(a?.country),
		},
	})
}
