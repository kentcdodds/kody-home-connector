import { createHash } from 'node:crypto'
import { SaxesParser } from 'saxes'

export type Source = {
	url: string
	ids: string[]
	revision: number
	etag?: string
	modified?: string
}

function invalid(): never {
	throw Error('Invalid audiobook feed')
}

// Parse the entire document before accepting any change. Enclosures are
// identities only: no requests are made to addresses found in the XML.
function parse(xml: string, source: URL) {
	const ids = new Set<string>()
	const parser = new SaxesParser()
	const path: string[] = []
	let channel = false,
		title = false,
		enclosure = false
	parser.on('doctype', invalid)
	parser.on('opentag', ({ name, attributes }) => {
		if (path.length >= 16) invalid()
		path.push(name)
		const at = path.join('/')
		if (path.length === 1 && (name !== 'rss' || attributes.version !== '2.0'))
			invalid()
		if (path.length === 2) {
			if (name !== 'channel' || channel) invalid()
			channel = true
		}
		if (at === 'rss/channel/title') title = true
		if (name === 'item') {
			if (at !== 'rss/channel/item') invalid()
			enclosure = false
		}
		if (name !== 'enclosure') return
		if (at !== 'rss/channel/item/enclosure' || enclosure || !attributes.url)
			invalid()
		enclosure = true
		const url = new URL(attributes.url)
		if (url.href !== attributes.url) invalid()
		const parts = url.pathname.split('/')
		if (
			url.origin !== source.origin ||
			url.search ||
			url.hash ||
			url.username ||
			url.password ||
			parts.length !== 5 ||
			parts[1] !== 'media' ||
			!parts[2] ||
			!parts[4]
		)
			invalid()
		if (parts[3] !== 'audiobooks') return
		const file = decodeURIComponent(parts[4])
		if (/[/\\\x00-\x1f]/.test(file) || !/\.(mp3|m4b)$/i.test(file)) return
		ids.add(createHash('sha256').update(file).digest('hex'))
	})
	parser.on('closetag', ({ name }) => {
		if (name === 'item' && !enclosure) invalid()
		path.pop()
	})
	parser.write(xml).close()
	if (!channel || !title) invalid()
	return [...ids].sort()
}

export async function readSource(address: string, previous?: Source) {
	try {
		const url = new URL(address)
		if (
			url.protocol !== 'https:' ||
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			!/^\/feed\/[A-Za-z0-9_-]+$/.test(url.pathname)
		)
			invalid()
		const headers = new Headers()
		if (previous?.url === address) {
			if (previous.etag) headers.set('If-None-Match', previous.etag)
			if (previous.modified) headers.set('If-Modified-Since', previous.modified)
		}
		const response = await fetch(url, {
			headers,
			redirect: 'error',
			signal: AbortSignal.timeout(12000),
		})
		if (response.status === 304 && previous?.url === address) return previous
		const limit = 8 * 1024 * 1024
		if (
			response.status !== 200 ||
			!response.body ||
			response.headers.has('content-range') ||
			Number(response.headers.get('content-length')) > limit
		) {
			await response.body?.cancel()
			invalid()
		}
		const chunks: Uint8Array[] = []
		let length = 0
		const reader = response.body.getReader()
		try {
			while (true) {
				const { done, value: chunk } = await reader.read()
				if (done) break
				length += chunk.length
				if (length > limit) invalid()
				chunks.push(chunk)
			}
		} finally {
			await reader.cancel()
		}
		if (
			!response.headers.has('content-encoding') &&
			response.headers.has('content-length') &&
			Number(response.headers.get('content-length')) !== length
		)
			invalid()
		const ids = parse(
			new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
			url,
		)
		const changed = !previous || ids.join() !== previous.ids.join()
		return {
			url: address,
			ids,
			revision: (previous?.revision ?? 0) + Number(changed),
			etag: response.headers.get('etag') ?? undefined,
			modified: response.headers.get('last-modified') ?? undefined,
		}
	} catch {
		// Fetch and parser errors can include the private address or XML.
		return undefined
	}
}
