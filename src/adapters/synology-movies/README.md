# Synology Photos movies

Off by default. Requires host networking on the NAS, a persistent connector data
directory, its encryption key and DSM on loopback HTTP port 5000. The worker
uses the private IPv4 address of the Linux default interface and an encrypted,
persistent self-signed HTTPS identity on port 9443. Keep this port LAN-only. No
media routes are added to the MCP server.

A trusted reader calls `synology_movies_prepare`, wraps its read-only Photos
binding and HTTPS grant authority to the returned public key, and calls
`synology_movies_bind`. Renew using `synology_movies_public_key` and the same
binding. The envelope contains a wrapped AES key, nonce, ciphertext and tag as
four dot-separated base64 fields. Use RSA-OAEP with SHA-256 and AES-256-GCM with
a 12-byte nonce and 16-byte tag. Only encrypted state persists. Keep setup tools
restricted to the operator.

Run `synology_movies_probe` before `synology_movies_enable`. The read-only probe
verifies exact ranges and decodes a short video and audio sample. Check
`synology_movies_status` after activation. Only the grant authority needs
`synology_movies_register`. It must relay the returned address, SHA-256 SPKI pin
and one-use ticket over its authenticated client connection. Never log tool
payloads, headers or upstream request targets. Playback uses POST /open and GET
/range with bearer headers. A successful /open returns the playback bearer in
`X-Playback` and the size in `X-Length`. Each range is explicit and at most 256
KiB. While paused, send POST /renew with the playback bearer every 40 seconds
and again before resuming. Require 204 to continue. A restart clears outstanding
stream keys and unspent tickets. Use `synology_movies_disable` to close the
listener and delete the local pairing.

## Local audiobook access

The same private listener indexes regular, non-hidden M4B and MP3 files directly
under the configured audiobook library. It probes one file at a time with
ffprobe and uses ffmpeg only to resize embedded jackets. Originals stay
read-only. The encrypted index checkpoints every 16 changes and watches the
directory. Mounts without file notifications rescan on catalog access. Keep the
adjacent encrypted book directory and listener identity on persistent storage.
Disable removes the binding, book grants, index and listening positions.

The configured authority redeems a one-use album action with kind `books`. It
supplies the live set of opaque device identities and either the device to
authorize or a catalog query. Only a live device can receive a LAN bearer. Every
exchange reconciles the set, including an explicit removal exchange. If
disconnected at removal, access lasts until reconciliation. The bearer survives
restarts. Keep the listener on a trusted private network.

Restrict `synology_movies_book_feed` to the operator alongside the binding
tools. With the listener enabled, wrap the JSON object
`{"url":"https://example.invalid/feed/token"}` using the same public key and
envelope format as `bind`. Send only `{ envelope }`. The tool returns
`{ configured: true }` only after a complete RSS 2.0 response has been stored
encrypted. Until the first successful setup all local books remain visible.
Never log the address, envelope, XML or tool arguments.

Opening a shelf serves local data immediately and revalidates at most once per
30 seconds. Conditional requests use available validators. The last good set
survives failed refreshes and restarts. A valid empty channel clears access.
Only exact decoded filenames in flat `/media/{token}/audiobooks/{filename}`
enclosures identify files. Audio stays on local disk. Changing the feed never
changes bookmarks.

GET /books/events sends the current revision and allowed IDs as a JSON line,
then each accepted change. Ignore heartbeat lines (`{"revision":-2,"ids":[]}`)
sent every 15 seconds. Only the newest connection per device stays open.
Reconnect after disconnection. Revocation cancels outstanding transfers. GET
/books returns only authorized summaries. Send the opaque ID in X-Book for
/books/item, /books/cover and /books/audio. Supply a single explicit byte range
of at most 1 MiB for audio. POST /books/place stores X-Position in milliseconds.
The last accepted position wins per file. Paths and device credentials stay out
of URLs.

## Still photo leases

An enabled listener also recognizes a separate one-use `stills` grant on the
same registration channel. Registration returns one address, pin and bearer.
Send GET /photo using that bearer and an X-Position header: a zero-based integer
without leading zeros, less than the grant count. The authority selects one
opaque album and count. Movie and still tokens are disjoint. Successful reads
return metadata-stripped XL (or medium) JPEGs, optional camera day/time and
percent-encoded coarse place. Videos and unavailable thumbnails return 204.
Geographic lookup uses the bundled public USGS GNIS populated places, without
names that describe a school, housing development or other single site, and
National Park Service Land Resources Division boundaries offline. Shared Space
requests never ask for GPS or addresses.

When both peers support `X-Home-Local-Lease: 1`, the authority can grant up to
12 hours of access to the current pairing and album. The first read after 15
seconds triggers a background policy check. Its repeatable handle cannot
register another reader. Lost responses leave the existing deadline intact. Only
a successful check can extend that deadline. Legacy authorities continue to use
a one-use extension proof and a 45-second lease.

A change in album size can invalidate position-based reads and crops with 403
while a fingerprint-verified movie continues. A change of slideshow selection
expires that grant. Removal of a share, loss of pairing or a policy denial ends
access. Reauthorize on expiry. Only four still reads reach DSM concurrently. A
per-listener cache retains at most 64 entries and 24 MB of cleaned bytes for ten
seconds, checking the grant even on hits. DSM shares are checked on every
uncached read, so a removed share can still answer from that cache for up to ten
seconds. A position beyond the end of a shortened album keeps the lease and
returns 204 once a new read checks the length. A cached photo can still answer
until then. The viewer chooses the next positions to preload.

### Original detail

A still preview can advertise an opaque 64-character lowercase hex
`X-Photo-Source`. Send the same position and bearer with
`X-Photo-Crop: source,left,top,right,bottom`. Edges are integers in millionths
of the upright image, from 0 through 1000000. Success echoes the exact crop
header and returns a metadata-free JPEG within 1920 × 1080 and 2 MB, without
upscaling. Invalid rectangles return 400, a changed item or revision 409, and an
unavailable or superseded read 503. Lease and removal rules still apply.

Each crop checks the album and revision before fetching the original and again
before replying. Crops bypass the preview cache. One low-priority FFmpeg process
runs at a time, with only the newest request kept, a five-second deadline, 64 MB
input and 80 MP decode limits, and a 640 MiB Linux address space limit. JPEG and
PNG stream directly. HEIC needs FFmpeg 9 or newer on Linux and a memory-backed
/dev/shm for seeking within a tiled image. The connector unlinks its temporary
file before writing any data. It retains neither the original nor the crop after
the request.

## Local movie tickets

Only issue a stills grant to a client authorized to read **both** stills and
videos in its album. Treat it as a bearer capability. A compromised client can
read that album within the grant window. The private listener accepts empty POST
/ticket with the stills bearer, canonical X-Position and X-Clip, the
64-character lowercase fingerprint from the media index. It accepts no path,
host or album from the client. The fingerprint identifies content and is never
sufficient for access. Keep port 9443 off the internet, including port forwards
and reverse proxies. Clients must pin the provisioned SPKI. Origins, cookies,
query parameters and non-private peers are rejected.

The 204 response carries X-Ticket. Use it once within 15 seconds for /open. The
resolver verifies album membership and clip identity through the existing
read-only binding. Ticket, /open, /renew and range access share the original
stills lease by reference. Each read checks again before returning bytes. A
denial or removal invalidates the lease, including outstanding tickets. A
stalled authority cannot extend access. Local streams idle out after 45 seconds.
Renew before playback and at most 18 seconds apart while active or paused.
Respect the shorter X-Lease-Ms remaining authorization returned by /renew.
Discard expired playback bearers and acquire a fresh ticket. An encrypted
snapshot bound to the connector pairing retains the album bearer digest and
policy check state across restarts. Disabling the listener deletes it. The
original client can request a fresh ticket until its grant expires.

## Parent album grants

Only the configured grant authority should be allowed to call
`synology_movies_album`. It takes a single ticket. The existing worker
serializes these commands and redeems each ticket at the pinned HTTPS authority.
The encrypted binding also holds created-album handles, ownership and creation
time, and per-actor receipts. Preserve that file across updates. Disabling the
pairing erases these records, so previously created albums become read-only.
There is no adoption operation.

The API calls in [album-api.ts](./album-api.ts) follow the
[CirrusPhotos captures](https://github.com/finia2NA/cirrusphotos/blob/0a647b3/docs/capturefindings/album-sharing.md),
[Shared Space findings](https://github.com/finia2NA/cirrusphotos/blob/0a647b3/docs/SYNOLOGY_PHOTOS_API.md#L1047)
and
[client request definitions](https://github.com/finia2NA/cirrusphotos/blob/0a647b3/Sources/SynologyAPI/Transport/SynologyClient.swift#L661-L741).
[PhotoMigrator](https://github.com/jaimetur/PhotoMigrator/blob/52006ca/src/Features/SynologyPhotos/ClassSynologyPhotos.py#L2125)
also uses JSON item arrays. Membership uses item IDs, not thumbnail unit IDs.
The only delete operations are album membership removal and album deletion.

### Explicit live check

With operator permission, invoke the serialized connector MCP tool
`synology_movies_album_probe` with `{"source":"team"}`. Only when every boolean
is true and `failed` is `none`, invoke it with `{"source":"incoming"}`. Each
call creates one temporary one-photo album, invites the paired share's owner as
a private viewer, verifies membership, loads the picture, renames it and
attempts cleanup. The second call uses the paired incoming album as its source.
The non-boolean fields are `failed`, the first failed step, and an optional
numeric DSM `code`. Stop on failure. A lost reply or failed cleanup can leave a
temporary album starting with “Album probe”. Inspect it in Photos before any
further attempt. Never delete the original photo. The probe checks that the
original handle still matches after removing the membership, adding it back and
deleting the album.

Confirm on the installed DSM version that the paired session can create a normal
album from each source, list its owner and creation time, enable private
sharing, and read its own shared items by album number. Verify that enabling a
new share starts private, that named viewer readback includes both DSM UID and
Photos database ID, and that shared albums support rename and membership edits.
A share's owner name must resolve uniquely to a DSM user. If the name is absent,
the operator may store the DSM UID as a decimal integer in a mode-0600 file
named `synology-movies.enc.recipient` beside the binding, after pairing.
Disabling or pairing again removes it. The Photos owner ID is still required for
readback. Do not substitute one ID namespace for the other. The probe cannot
establish permissions on every incoming share, batch limits, locality coverage,
or another user's actual view. An unsupported source or partial DSM result must
not be retried.

## Read-only photo search

Keep `synology_movies_find_probe` restricted to the operator. Call it with `{}`
after pairing. Its structured result includes `facets`, keyed by capability.
Each entry has `available` and optionally the negotiated `version`, numeric DSM
error `code` and sample `count` (up to 16, never a library total). For
directories, `usable` counts rows with a supported ID and name. For item
filters, `matching` counts positions unchanged from the unfiltered sample. A
full match can mean DSM ignored the filter. For address, person and tag, `count`
measures populated rows, with `share_` marking the paired share. A missing entry
was not sampled. A successful empty sample cannot establish that the library has
no matching items.

Private reads use the existing album ticket with request
`{action:"find", album, offset, query}`. Shared Space supports query types
`facet` (facet is people, places, concepts or tags), `filter` (same facet plus
numeric id), `keyword` (text), and `items` (optional additional array of
address, person or tag). Other albums accept only scoped item reads. Results
contain availability and, when available, up to 256 choices or items and a next
offset (zero at the end). Keep IDs and labels inside the trusted service. Never
log grants, results or search text.

Additional probe fields compare the second location against the first
(`secondPlace.matching`), the combined person and location against each single
filter (`personPlace.samePerson` and `matching`), and a dated person query
against the unrestricted person results (`personTime.matching` and `inRange`).
`personCount.count` is the DSM count, not a sample. `personKeyword` uses a
directory label internally. No labels or query text leave the worker.

The album authority can grant one `lookup` operation. Start and suggestions use
a local index. Open stores a random result handle and a newest-first snapshot of
item identities. Resolve returns a bounded window of source positions and opaque
identity checks for the trusted reader. The original pairing and source must
still be present. Keep the encrypted sibling `.find` directory private and out
of backups. Disable removes it. The newest 256 results survive restarts. The
enabled reader owns the Shared Space scan. A cold lookup can return
`pending: true`. Recheck with a fresh grant. Directory suggestions arrive first,
then the ordered item map supports native searches while metadata fills in.
Requests never join the background scan. The worker keeps its last complete
encrypted index across updates, verifies the top each minute, checks metadata
daily and checkpoints every 2,000 rows. A new pairing or disable clears saved
results and progress.

Keep `synology_movies_status` restricted to operators. Call it with `{}` for
`index` when enabled, also included in the operator probe. `complete` means a
committed index is available. `indexed` tracks the replacement during a refresh.
`positions` counts rows in the temporary native-search map. Other fields are
`total`, `pages`, `pageSize`, `skipped`, `retries`, `lastMs`, `elapsedMs` and
optional `lastError` (class only). No provider request, names, dates,
identifiers or exception messages are included in this diagnostic.

## Thumbnail access

The authenticated album channel accepts a separate `thumbnails` grant with an
`active` list of SHA-256 bearer digests. Each grant replaces the list in
encrypted listener state. The response contains only the address and pin.
Revoking a digest stops pending batches too. Disable clears the state.

On the pinned listener, GET `/thumbnails` takes that scope's bearer and an
`X-Positions` header with one to twelve comma-separated opaque album and
zero-based position pairs, separated by a colon. Results in `tiles` preserve
order. Status is `empty`, `removed`, `retry` or `ok` with an opaque cache key
and metadata-stripped base64 JPEG. Only small or medium previews up to 640
pixels and 128 KiB can leave this route. Two batches of three concurrent reads
are allowed. The listener checks current album sharing on each batch.
