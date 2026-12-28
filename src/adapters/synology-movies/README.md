# Synology Photos movies

Off by default. Requires host networking on the NAS, a persistent connector data
directory, its encryption key and DSM on loopback HTTP port 5000. The worker
uses the private IPv4 address of the Linux default interface and a fresh
self-signed HTTPS identity on port 9443. Keep this port LAN-only. No media
routes are added to the MCP server.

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
and again before resuming. Require 204 to continue. Restart or rebinding clears
outstanding leases. Use `synology_movies_disable` to close the listener and
delete the local pairing.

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

A lease lasts at most 45 seconds. An active read after 15 seconds triggers one
asynchronous `extend` exchange. An outage cannot extend a lease, and an explicit
denial ends it. Reauthorize on expiry. Only four still reads reach DSM
concurrently. A per-listener cache retains at most 64 entries and 24 MB of
cleaned bytes for ten seconds, checking the grant even on hits. DSM shares are
checked on every uncached read, so a removed share can still answer from that
cache for up to ten seconds. A position beyond the end of a shortened album
keeps the lease and returns 204 once a new read checks the length. A cached
photo can still answer until then. The viewer chooses the next positions to
preload.
