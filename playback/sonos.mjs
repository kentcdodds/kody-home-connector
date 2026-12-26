import { bytes, valid, deadline } from './limits.mjs'
import { SaxesParser } from 'saxes'
import { createHash } from 'node:crypto'
import { isIPv4 } from 'node:net'
const av = 'AVTransport',
	render = 'RenderingControl'
const fail = () => {
	throw Error('Cannot verify room')
}
const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
const instance = '<InstanceID>0</InstanceID>',
	master = instance + '<Channel>Master</Channel>'
export function lan(host) {
	if (
		!isIPv4(host) ||
		!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
	)
		fail()
	return host
}
function element(xml, key) {
	const matches = [
		...xml.matchAll(
			new RegExp('<' + key + '(?: [^>]*)?>([^<]*)</' + key + '>', 'g'),
		),
	]
	if (matches.length !== 1) fail()
	return matches[0][1]
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.replaceAll('&quot;', '"')
		.replaceAll('&amp;', '&')
}
function solo(xml, uid) {
	let found = 0,
		count = 0,
		coordinator,
		inside = false
	const parser = new SaxesParser({ xmlns: false })
	parser.on('doctype', fail)
	parser.on('opentag', ({ name, attributes: a }) => {
		if (name === 'ZoneGroup') {
			if (inside) fail()
			inside = true
			coordinator = a.Coordinator
			count = 0
		}
		if (name === 'ZoneGroupMember' || name === 'Satellite') {
			if (!inside || !a.UUID) fail()
			count++
			if (a.UUID === uid) {
				if (coordinator !== uid) fail()
				found++
			}
		}
	})
	parser.on('closetag', ({ name }) => {
		if (name === 'ZoneGroup') {
			if (coordinator === uid && count !== 1) fail()
			inside = false
		}
	})
	parser.write(xml).close()
	if (found !== 1) fail()
}
// Each mutation has one HTTP attempt. Re-establish identity, solo topology
// and exact URI immediately before each write, including stop.
export function sonos(room, send = fetch, now = Date.now) {
	const base = 'http://' + lan(room.host) + ':1400'
	async function request(path, init = {}) {
		const reply = await send(base + path, {
			...init,
			redirect: 'error',
			signal: AbortSignal.timeout(850),
		})
		const text = (await bytes(reply)).toString('utf8')
		if (text.length > 1048576 || text.includes(':Fault>')) fail()
		return text
	}
	function soap(service, action, body = '') {
		const urn = 'urn:schemas-upnp-org:service:' + service + ':1'
		return request(
			(service === av || service === render ? '/MediaRenderer/' : '/') +
				service +
				'/Control',
			{
				method: 'POST',
				headers: {
					'Content-Type': 'text/xml; charset="utf-8"',
					SOAPACTION: '"' + urn + '#' + action + '"',
				},
				body:
					'<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:' +
					action +
					' xmlns:u="' +
					urn +
					'">' +
					body +
					'</u:' +
					action +
					'></s:Body></s:Envelope>',
			},
		)
	}
	async function inspect() {
		// No trustworthy local recording sensor has been bound yet.
		if (room.id === 'office' || !room.household || !room.udn) fail()
		const [device, house, groups, media, state, level, pos] = await Promise.all(
			[
				request('/xml/device_description.xml'),
				soap('DeviceProperties', 'GetHouseholdID'),
				soap('ZoneGroupTopology', 'GetZoneGroupState'),
				soap(av, 'GetMediaInfo', instance),
				soap(av, 'GetTransportInfo', instance),
				soap(render, 'GetVolume', master),
				soap(av, 'GetPositionInfo', instance),
			],
		)
		if (
			element(device, 'UDN') !== room.udn ||
			element(house, 'CurrentHouseholdID') !== room.household
		)
			fail()
		solo(element(groups, 'ZoneGroupState'), room.udn.replace(/^uuid:/, ''))
		const uri = element(
				media.replace('<CurrentURI/>', '<CurrentURI></CurrentURI>'),
				'CurrentURI',
			),
			mode = element(state, 'CurrentTransportState'),
			volume = Number(element(level, 'CurrentVolume'))
		if (
			!['PLAYING', 'PAUSED_PLAYBACK', 'STOPPED', 'NO_MEDIA_PRESENT'].includes(
				mode,
			) ||
			!Number.isInteger(volume) ||
			volume < 0 ||
			volume > 100
		)
			fail()
		const time = element(pos, 'RelTime')
		if (mode === 'PLAYING' && !/^\d+:\d\d:\d\d$/.test(time)) fail()
		const ms = /^\d+:\d\d:\d\d$/.test(time)
			? time.split(':').reduce((a, b) => a * 60 + Number(b), 0) * 1000
			: 0
		return {
			uri,
			mode,
			volume,
			ms,
			playing: mode === 'PLAYING',
			idle: !uri && ['STOPPED', 'NO_MEDIA_PRESENT'].includes(mode),
			generation: createHash('sha256')
				.update(JSON.stringify([uri, mode, volume]))
				.digest('hex'),
		}
	}
	async function apply(expected, previous, cmd) {
		const stamp = cmd.stamp ?? deadline(cmd.until, now())
		let uri = previous,
			first = true
		async function check() {
			const live = await inspect()
			if (
				(first && live.generation !== expected) ||
				(uri ? live.uri !== uri : !live.idle) ||
				(cmd.replacing && uri === previous && live.mode !== 'STOPPED') ||
				!valid(stamp, now())
			)
				fail()
			first = false
			return live
		}
		async function write(action, fields) {
			const live = await check()
			if (action === 'Stop' && !live.playing) return
			if (action === 'Play' && live.volume > cmd.volume) fail()
			await soap(av, action, instance + fields)
		}
		if (cmd.stop) {
			if (!uri) fail()
			await write('Stop', '')
			return
		}
		const before = await check()
		if (before.volume !== cmd.volume) {
			await check()
			await soap(
				render,
				'SetVolume',
				master + '<DesiredVolume>' + cmd.volume + '</DesiredVolume>',
			)
		}
		if (cmd.uri !== uri) {
			await write(
				'SetAVTransportURI',
				'<CurrentURI>' +
					escape(cmd.uri) +
					'</CurrentURI><CurrentURIMetaData></CurrentURIMetaData>',
			)
			uri = cmd.uri
		}
		if (!cmd.renew) {
			const after = await check()
			if (!cmd.playing && after.playing) await write('Pause', '')
			if (Math.abs(after.ms - cmd.ms) >= 1000) {
				const clock = [
					Math.floor(cmd.ms / 3600000),
					Math.floor(cmd.ms / 60000) % 60,
					Math.floor(cmd.ms / 1000) % 60,
				]
					.map((n) => String(n).padStart(2, '0'))
					.join(':')
				await write(
					'Seek',
					'<Unit>REL_TIME</Unit><Target>' + clock + '</Target>',
				)
			}
			if (cmd.playing && !(await check()).playing)
				await write('Play', '<Speed>1</Speed>')
		}
	}
	return { inspect, apply }
}
