# Home MCP server

This process is the LAN-side MCP server for devices that are only reachable on
the local network. Kody connects to it the same way it connects to any other
remote MCP server: outbound Streamable HTTP to `/mcp`, then OAuth.

Published URL:

```
https://kody-home.doddsfamily.us/mcp
```

The protocol is MCP `2026-07-28` (SDK v2 `createMcpHandler`, dual-era so current
Kody clients can still connect). Authorization is CIMD only:

- `/.well-known/oauth-authorization-server` advertises
  `client_id_metadata_document_supported: true` and no `registration_endpoint`
- `/authorize` fetches the client's HTTPS Client ID Metadata Document, enforces
  PKCE S256, and requires RFC 8707 `resource` to be this server's MCP URL.
  Public `/authorize` is gated by Cloudflare Access. The LAN origin is trusted,
  so there is no operator password. The consent page
  (`src/oauth/authorize-page.ts`) shows the requesting client, its metadata URL,
  and the return host, with **Approve** and **Deny** actions; Deny redirects
  back with `error=access_denied`. It shares design tokens with the admin UI via
  `src/ui/design-tokens.ts`.
- `/token` and `/revoke` issue and revoke hashed bearer tokens
- `/mcp` requires `Authorization: Bearer` and answers 401 with
  `WWW-Authenticate` `resource_metadata`

OAuth tokens are opaque secrets (SHA-256 hashes in SQLite), not JWTs. There is
no signing key to rotate or persist. `/token` always returns a `refresh_token`
on authorization-code exchange — `offline_access` is not required; the only
advertised scope is `mcp`. Refresh grants mint a new access token and **reuse**
the same refresh token (they do not rotate/revoke it), and they slide that
token's 30-day expiry so an active client does not fall off the original grant
date. That keeps a client connected if a refresh response is dropped or the
client does not merge a replacement RT.

Those rows live in `oauth_authorization_codes` and `oauth_tokens` in the same
SQLite file as device state (`HOME_CONNECTOR_DATA_PATH` /
`HOME_CONNECTOR_DB_PATH`, default `/data/home-connector/home-connector.sqlite`
in Docker). Process restart and `docker rm` + new image keep tokens valid **if**
the host volume (`HOST_DATA_PATH`, default
`/volume1/docker/kody-home-connector`) is remounted. Recreating the container
without that volume, pointing `HOME_CONNECTOR_DB_PATH` at a path inside the
image, or deleting the SQLite file wipes codes and tokens and forces interactive
reauth. CIMD clients are not stored locally; they are re-fetched from the
client_id URL. Changing `HOME_MCP_PUBLIC_BASE_URL` invalidates existing access
tokens because audience must match the current MCP URL.

Access tokens last 1 hour; refresh tokens last 30 days from the last successful
refresh (or the original grant if never refreshed). Those TTLs have not been
shortened. `/revoke` still invalidates a presented access or refresh token.

There is no reverse-dial Worker WebSocket, no DCR, and no leftover Worker
shared-secret handshake. Each Kody account adds the same public MCP URL at
`/account/mcp-servers`. After authorize, tools are
`kody.mcp["<server-name>"].tool_name(...)` (use `home` as the server name).

### Bootstrap-only env vars (must stay env)

These are required before the local SQLite store can be opened, or they change
OAuth audience / volume mounts and need a container recreate:

- `HOME_MCP_PUBLIC_BASE_URL` - public origin, default
  `https://kody-home.doddsfamily.us`. Changing it invalidates existing access
  tokens (audience must match).
- `HOME_CONNECTOR_ID` - local SQLite namespace for adopted devices, default
  `default`. Keep an existing id so device rows stay visible. This is not the
  Kody MCP server name.
- `HOME_CONNECTOR_DATA_KEY` / `HOME_CONNECTOR_SHARED_SECRET` - local SQLite
  encryption key for stored secrets. Not used for MCP or Kody auth. Required to
  save credentials / the Android companion token.
- `HOME_CONNECTOR_DATA_PATH` / `HOME_CONNECTOR_DB_PATH` - data directory /
  SQLite file path (Docker defaults under `/data/home-connector`).
- `PORT` - listen port (default `4040`).
- `HOST_DATA_PATH` - Synology host bind-mount for the data volume (start script
  only; not read by Node).
- `AUDIOBOOK_LIBRARY_PATH` / `HOST_AUDIOBOOK_LIBRARY_PATH` - in-container and
  host paths for the audiobook share (volume mount).
- `FFMPEG_PATH` - ffmpeg binary path inside the image.
- `ISLAND_ROUTER_PRIVATE_KEY_PATH` / `ISLAND_ROUTER_KNOWN_HOSTS_PATH` - SSH key
  / known_hosts file paths mounted into the container.
- `NAS_DOCKER_SOCKET_PATH` - Docker Engine unix socket path inside the container
  (default `/var/run/docker.sock`). Requires the host socket bind-mount; see
  `docker/README.md` one-time setup.
- `NODE_ENV` / `MOCKS` / `SENTRY_*` / `APP_COMMIT_SHA` - process mode and
  observability bootstrap.

### Runtime config (prefer tools; env is a fallback seed)

Most integration knobs that used to be docker `-e` flags are persisted in
`connector_runtime_settings` inside the same SQLite file under `HOST_DATA_PATH`.
Agents change them with per-integration MCP tools without a container restart:

- `*_get_config` — effective values plus source (`stored` | `env` | `default`)
- `*_set_config` — validate + persist + apply immediately
- `*_clear_config` — delete stored overrides (optional `fields` subset)

Examples: `araknis_set_config`, `access_networks_unleashed_set_config`,
`kasa_set_config`, `island_router_set_config`, `island_router_api_set_config`,
`global_cache_set_config`, `court_set_config`, `pjlink_set_config`,
`bluray_set_config`, `bond_set_config`, `venstar_set_config`,
`jellyfish_set_config`, `discovery_set_config`, `audiobook_set_config`,
`nas_container_updates_set_config`.

**Precedence (pick one rule, keep it forever):** stored runtime setting > env
var > built-in default. If Kent still has an env var on the NAS start script, it
keeps working until a stored value exists for that key. After `*_set_config`,
the stored value wins and the start-script `-e` line can be removed.
`*_clear_config` falls back to env (if set) then the default. Secrets
(credentials, PINs, device tokens) stay in their encrypted credential tables /
setup pages and are never returned by `*_get_config`.

Credential env fallbacks that already have encrypted stores (prefer tools /
setup pages; do not put secrets in runtime settings):

- `PHONE_DEVICE_TOKEN` — prefer `/phone/setup`
- `KASA_USERNAME` / `KASA_PASSWORD` — prefer `kasa_set_credentials`
- `COURT_BLURAY_AUTH_COOKIE` / `COURT_BLURAY_PSK` — prefer Blu-ray adopt /
  pairing storage

Cloudflare (KCD account, zone `doddsfamily.us`) already publishes this origin:

- Tunnel: **Dodds Vault** (`2b106400-17fb-466a-8abb-374e82608620`), same
  remote-managed tunnel as jellyfin / mediarss / music / vault
- Ingress: `kody-home.doddsfamily.us` → `http://192.168.1.234:4040`
- DNS: proxied CNAME to `{tunnel-id}.cfargotunnel.com`
- Access **Bypass** on `/mcp`, `/token`, `/revoke`, `/.well-known`, `/health`,
  and `/phone/ws` so Kody's CIMD client and the Android companion can reach
  machine paths without a Zero Trust login
- Access **Allow** on the rest of the hostname (admin UI and `/authorize`) for
  `kentcdodds@gmail.com` and `me@kentcdodds.com`

A phone cannot complete Cloudflare Access login. `/phone/status` and
`/phone/setup` stay behind Access like other admin pages. Do not put phone
control behind Access on `/mcp`; `/mcp` stays machine Bypass.

The Remix admin UI stays on the same HTTP server. Opening `/authorize` during
CIMD requires Cloudflare Access on the public hostname. The LAN origin is
trusted.

The admin UI is server-rendered with `remix/html-template` and ships no browser
JavaScript: native forms submit without hydration, so there is no asset server,
client entry, or `remix/component` runtime to configure. Read-only pages are
`GET` routes (the router serves `HEAD` and answers other methods with `405`);
pages that also process form submissions dispatch on `request.method` inside a
single action. `createRequestListener` runs without `trustProxy` because the
container is reached directly on the LAN port; only enable it if the process is
moved exclusively behind a trusted TLS-terminating proxy. The listener wraps
`router.fetch` with the OAuth and `/mcp` dispatch in `server/index.ts`, so it is
not passed `router.fetch` directly.

`home_connector_get_metadata`, `/health`, and the admin dashboard report MCP
URL, listening state, and local tool count.

## Current adapters

The connector exposes these local-device families:

- Roku discovery and control over SSDP + ECP HTTP
- Lutron HomeWorks QSX discovery and control over mDNS + LEAP TLS
- Samsung TV / Frame discovery and control over mDNS, REST, and local WebSocket
  channels
- Venstar WiFi thermostat status and control over the local REST API
- TP-Link Kasa KLAP/SHIP 2.0 smart plug discovery and on/off control
- Android phone companion over WebSocket at `/phone/ws` (status, permissions,
  calendars, contacts summary, network, mDNS, packages, battery, Bluetooth,
  display, system toggles, accounts, Settings, Tesla/cast diagnosis)
- Island router diagnostics and guarded writes over SSH using one typed command
  catalog
- Access Networks Unleashed / RUCKUS Unleashed WiFi controller reads and typed
  high-risk writes over the local AJAX management interface
- Araknis AN-620 switch read-only OpEN diagnostics (local encrypted credentials,
  session keepalive, system/VLAN/port/PoE/LLDP, config snapshots; no writes yet)
- JellyFish Lighting controller discovery, zones, patterns, and daily/calendar
  schedules over the controller's local WebSocket API
- PJLink Class 1 projectors over TCP 4352 (scan/adopt, power, INPT, AVMT, LAMP)
- Court AV through PJLink (preferred) plus the cage Global Cache iTach IP2IR
  (HDMI switch, Optoma IR fallback, Chauvet Rotosphere), composed Roku/Sonos
  scene tools, and court Sony UHD Blu-ray control over LAN IRCC
- Personal Audible archive import: ffmpeg convert of an already-downloaded AAXC
  (voucher or key+iv) or AAX (activation_bytes) to a flat `Title.m4b` in the
  mounted audiobook library. No Audible API lives here.

All surfaces are registered as MCP tools on this process and served at `/mcp`.

## Bond bridge health and workflow fanout

The Bond adapter owns bridge-level request pacing, cooldown, and reliability
logs for all Bond MCP tools. Network failures put the whole bridge into a shared
circuit-breaker cooldown; consecutive bridge failures extend that cooldown up to
15 minutes so scheduled jobs and shade workflow retries do not keep probing an
unreachable bridge every time a workflow fans out across devices.

Workflow packages that may call more than one Bond device on the same bridge
should call `bond_get_bridge_health` once before fanout and again before
retrying after any Bond failure. If `shouldFanOut` or `shouldRetryNow` is false,
the workflow should skip all per-device calls for that bridge and schedule one
bridge-level retry at `nextRecommendedAttemptAt` (or after `retryAfterMs`). This
avoids turning one bridge outage into one error per shade/device.

`bond_get_reliability_status` includes the same `health` object plus recent
request logs for diagnostics. Use it when investigating reliability history; use
`bond_get_bridge_health` for lightweight workflow guards.

The production "Bond bridge ZPGI01117 uptime monitor" is a Kody scheduled job,
not source in this repository. After adding this server in Kody as `home`,
update that job to call `kody.mcp["home"].bond_get_bridge_health({ bridgeId })`
before `kody.mcp["home"].bond_get_bridge_version({ bridgeId })`. When health
says the bridge is cooling down, the monitor should record a skipped/backoff
sample and avoid the version fetch until `nextRecommendedAttemptAt`.

## Court AV (PJLink + Global Cache iTach)

The sport-court cage stack is driven from this connector, not from Elan:

- Optoma ZK810TST at `192.168.0.128` (`00:50:41:B2:FD:09`), PJLink port 4352, no
  auth (`PJLINK 0`). `%1POWR 0` is the reliable lamp-off path.
- iTach IP2IR at `192.168.1.70:4998` (`GLOBAL_CACHE_HOST` / `GLOBAL_CACHE_PORT`)
- IR1 stick-on emitter → MROCIOA HDMI switch
- IR2 stick-on emitter → Optoma projector (fallback when PJLink is unreachable)
- IR3 hanging blaster → Chauvet Rotosphere (must be `IR_BLASTER`)
- Court Roku Ultra (ECP on port 8060; address comes from discovery and
  self-heals, so do not hardcode it) + Sport Court Sonos HDMI/TV input
- Court Sony UHD Blu-ray over LAN IRCC (host often unset — player is frequently
  unplugged / network standby off)

Do not bypass the HDMI switch: Roku is on switch IN 1, the switch feeds an HDMI
audio extractor, and that extractor is the Sport Court Sonos path. Blu-ray is
switch IN 2 (Blu-ray → Blustream HEX150CS-TX → Cat6 → HDMI switch input 2 →
projector).

Court projector power (`court_projector_on`, `court_projector_standby`,
`court_start_roku`, `court_shutdown`) prefers PJLink on the adopted court
Optoma. If a power **command** returns PJLink unavailable-time (`ERR3`) — common
on Optoma while the lamp is already on or warming — the court tools query
`%1POWR` and continue when the observed state already matches the request
(`on`/`warming` for power-on, `standby`/`cooling` for standby) without sending
IR. Conflicting transitional states hard-fail with no IR/HDMI/Sonos/Roku side
effects: power-on while `cooling`, or standby while `warming` (retry after the
lamp finishes). IR fallback is used when PJLink is unreachable (typical after a
**full** projector off, when LAN/ping/4352/80 all go dark), or when power is
still off after unavailable-time. Court power fails fast into IR via
`COURT_PJLINK_TIMEOUT_MS` (default 1500ms). Hard-fail only when power is still
off/unreachable **and** IR fallback also fails, or when cooling/warming blocks
the requested transition. First power-on after a full off is IR (or physical
power) unless “network standby” is enabled on the unit. Do not assume live
PJLink during connector work while the Optoma is off. IR standby was the
unreliable path; use PJLink standby when the LAN is up.

Register the court Optoma once after deploy:

```
kody.mcp["home"].pjlink_adopt_projector({
  host: "192.168.0.128",
  macAddress: "00:50:41:B2:FD:09",
  name: "Court Optoma ZK810TST"
})
```

Or scan (`pjlink_scan_projectors`) and adopt the discovered `projectorId`.
`PJLINK_SCAN_EXTRA_HOSTS` defaults to `192.168.0.128` because that subnet may
not be on the NAS NIC. Optional `COURT_PJLINK_PROJECTOR_ID` pins the court
projector when more than one PJLink device is adopted. Court power tools use
`COURT_PJLINK_TIMEOUT_MS` (default 1500) so a dark LAN fails into IR quickly;
direct `pjlink_*` tools keep `PJLINK_REQUEST_TIMEOUT_MS` (default 5000).

Court Roku Ultra ECP `PowerOff` / `Power` leave `power-mode=PowerOn`. There is
no court Kasa plug. There is **no reliable Roku hard-off path**. Adopted Roku
devices (including Court Projector) are persisted in SQLite like Sonos/PJLink
and rehydrated on connector startup so `court_get_status.rokuDeviceId` survives
process restart. Discovery `isAdopted` from SSDP/JSON mocks is **not** connector
adoption; connector `adopted` / `isAdopted` stay in sync and remain false until
`roku_adopt_device`. An empty discovery result (failed SSDP) does **not** prune
persisted unadopted Rokus — prune only runs when the scan returns at least one
device (same guard as Kasa).

`@kentcdodds/court-projector` (`start-court` / `shutdown`) lives in that
package, not this repo. It should keep calling `court_start_roku` /
`court_shutdown` / `court_projector_*`; Patch can rewire the package after this
connector ships. No package change is required for the PJLink preference because
those court tools now own the transport choice.

### Roku: play a video link / verify playback

These tools work for any adopted Roku.

- **Self-healing address.** Every ECP call (`roku_press_key`, `roku_launch_app`,
  `roku_list_apps`, `roku_get_active_app`, `roku_get_media_player`,
  `roku_play_youtube`) has a 5s timeout. If the stored address fails at the
  connection level (refused, unreachable, timeout), the connector runs one
  discovery pass, matches the same device by serial number (falling back to the
  stable discovery id, such as the SSDP USN), confirms the new address with
  `/query/device-info`, stores the new address, and retries once. The result
  then includes `addressHealed: { from, to }`. HTTP error responses are never
  retried. If rediscovery does not find the device, the identity check fails, or
  the retry fails, the error says which address failed and what discovery found.
- **Healing only moves an adopted device.** It updates the stored address and
  `lastSeenAt` of that one device (adoption and `controlEnabled` are kept). It
  never adds, prunes, or re-adopts inventory, so read tools do not drop
  unadopted Rokus; only an explicit `roku_scan_devices` prunes. If the device is
  ignored while rediscovery runs, the heal aborts without storing anything or
  retrying the command.
- **Identity check before an address change.** The new address must answer
  `/query/device-info` with the adopted serial number. Devices stored without a
  serial must report a matching model and name where both are known. On a
  mismatch the stored address is not changed and the command is not sent there.
  Roku ECP and SSDP are unauthenticated on the LAN, so a peer that spoofs both
  SSDP and device-info can still impersonate a Roku. This check is the same
  trust bar as initial adoption, applied before an automatic address change.
- **Device ids.** New device ids come from the serial number, then a stable
  discovery id (never an index placeholder), then the address. Scans reuse the
  existing id of a known device that matches by serial or discovery id, so an
  adopted id keeps working after the device moves.
- **`roku_get_media_player`** returns ECP `/query/media-player` (`state`:
  `play`, `pause`, `buffer`, `open`, `close`, `stop`; `plugin`, `positionMs`,
  `durationMs`, `isLive`) plus the active app in one call. Roku does not include
  a content id for YouTube, so this cannot say which video is playing.
- **`roku_play_youtube`** takes `{ deviceId, url, mediaType?, verify? }`. It
  parses youtu.be, youtube.com/watch, shorts, live, embed, m.youtube.com, and
  music.youtube.com links (or a bare 11-character id), launches the YouTube Roku
  app (`837`) with `contentId`, and by default polls for at most about 10s total
  (each status request gets only the remaining time, and rediscovery is skipped
  once time runs out) until YouTube is active with a loaded player state.
  Because Roku exposes no content id, `verified` stays `false`: it would only be
  `true` if Roku reported the requested video id. `youtubeActive: true` with a
  `playerState` such as `play` means YouTube has a loaded player, which may
  still be a previous video; a warning says the specific video could not be
  confirmed. A launch that returns is not a failure; check the screen or call
  `roku_get_media_player` again. `mediaType` (for example `live`) is sent only
  when passed. A warning is returned if `/query/apps` does not list YouTube.
- **Manual fallback:**
  `roku_launch_app({ deviceId, appId: "837", params: { contentId: "<videoId>" } })`,
  then `roku_get_media_player({ deviceId })`.

### Court Sony UHD Blu-ray (LAN IRCC)

The cage Blu-ray is **offline-first**. It is often unplugged, and even when
plugged in it may have network standby off so IRCC ports never answer.

Pattern (same catalog-always-present idea as `phone_*`, but unplugged is not a
tool failure):

- `bluray_status` always exists and returns
  `{ connected: false, reason: string, ... }` when the player is unconfigured or
  unreachable. It never throws just because the unit is off.
- Transport/nav tools (`bluray_play`, d-pad, `bluray_press`, power, …) stay in
  the catalog and return that same disconnected status shape. Patch's
  `@kentcdodds/court-projector` mini-remote tab should call `bluray_status`
  first, disable buttons while `connected` is false, and call `bluray_press` /
  named tools when the player is on.

Config (all optional; empty is the normal state):

- `COURT_BLURAY_HOST` / `COURT_BLURAY_MAC`
- `COURT_BLURAY_AUTH_COOKIE` / `COURT_BLURAY_PSK` after on-screen pairing
- `COURT_BLURAY_TIMEOUT_MS` (default 1500)
- `COURT_BLURAY_SCAN_EXTRA_HOSTS` / `COURT_BLURAY_SCAN_CIDRS` (default empty)

A successful IRCC probe persists host/MAC (and later auth) in SQLite
(`sony_ircc_players`). Probe GETs `Ircc.xml:50001`, `actionList:50002`, and
`dmr.xml:52323`. Control is SOAP `X_SendIRCC` to `/upnp/control/IRCC` (or
`/sony/ircc`). Power-on sends Wake-on-LAN when a MAC is stored.

**192.168.0.115 / f8:4e:17:21:ed:b2 is the Sony camera (bisyamon), not the
Blu-ray.** Ircc/actionList/dmr fail there. The connector never defaults to
`.115`, never auto-picks it during scan, and `bluray_set_host` / status reject
it with `reasonCode: "blocked_sony_camera"`.

Live pairing needs the player powered with **network standby on**. After the
on-screen confirm, persist the auth cookie or PSK with `bluray_set_host`. Do not
send live IRCC POSTs from CI; unit tests use fixtures.

IRCC codes are the public Sony BD1 category table (sonyapilib `IrccCategory.BD1`
= 7258). UBP / BDP-CE players (including UBP-X700) ignore Bravia TV power codes:
`AAAAAQAAAAEAAAAvAw==` (TV PowerOff) returns HTTP 200 but does not turn the deck
off. Nav, eject, and home stay on BD1. Power uses the BD1 toggle
`AAAAAwAAHFoAAAAVAw==` (Power=21). `bluray_power_off` / `press("powerOff")`
sends that toggle **twice** with a 500ms gap (first press opens the confirm
dialog; BDP-CE laptop scripts needed the second). `bluray_power_on` is WOL plus
**one** toggle so `court_start_bluray` does not confirm power-off on a live
unit. `bluray_press({ command: "power" })` is a single toggle. TV/Bravia codes
remain available only via `getSonyIrccCode(name, "tv")`.

For a later mini remote in `@kentcdodds/court-projector`:

```
kody.mcp["home"].bluray_status()
kody.mcp["home"].court_start_bluray()
kody.mcp["home"].bluray_press({ command: "play" })
kody.mcp["home"].bluray_up()
```

Named IR commands live in `src/adapters/global-cache/codes.ts`. Reliability:

- HDMI inputs 1 and 2, projector ON / standby / HDMI: proven on the court
- HDMI inputs 3-5: sequential NEC guesses (`0x4C` / `0x03`-`0x05`)
- Rotosphere: Flipper IRC-6 conversions. Black Out, Manual, and Red were
  observed. Auto and most other buttons are **not reliable** and should be
  re-learned on the iTach pinhole next to the power jack.

MCP surface:

- `pjlink_scan_projectors` / `pjlink_list_projectors`
- `pjlink_adopt_projector` / `pjlink_forget_projector`
- `pjlink_get_power` / `pjlink_power_on` / `pjlink_power_off`
- `pjlink_get_input` / `pjlink_set_input`
- `pjlink_get_av_mute` / `pjlink_set_av_mute`
- `pjlink_get_lamp` / `pjlink_get_info`
- `globalcache_get_status`
- `globalcache_list_ir_commands`
- `globalcache_send_ir`
- `court_get_status`
- `sonos_select_tv_input` (Amp/HT HDMI/TV ARC via `x-sonos-htastream:…:spdif`)
- `sonos_select_audio_input` (analog line-in only; not the court Amp TV path)
- `court_start_roku` (PJLink projector ON + IR fallback, HDMI 1, Sport Court
  Sonos TV/HDMI via `sonos_select_tv_input`, Roku Home or app)
- `court_start_bluray` (same AV path on HDMI 2, then Blu-ray WOL/IRCC power-on;
  player offline returns `{ connected: false, reason }` instead of throwing)
- `bluray_status` / `bluray_scan` / `bluray_set_host` / `bluray_forget`
- `bluray_play` / `bluray_pause` / `bluray_stop` / `bluray_eject`
- `bluray_up` / `bluray_down` / `bluray_left` / `bluray_right` / `bluray_enter`
- `bluray_home` / `bluray_back` / `bluray_options`
- `bluray_press` / `bluray_power_on` / `bluray_power_off`
- `court_set_hdmi_input`
- `court_projector_on` / `court_projector_standby`
- `court_set_rotosphere`
- `court_shutdown`

`court_start_roku` resolves the Court Projector Roku by name (`/court/i`) or
`COURT_ROKU_DEVICE_ID`, and Sport Court Sonos by room name or
`COURT_SONOS_PLAYER_ID`. Adopt those devices first. Sport Court Amp
(`sonos-rincon-804af2a8db1f01400` @ `192.168.1.111`) must use HDMI/TV (ARC), not
analog line-in. `court_start_roku` calls the TV/SPDIF URI
(`x-sonos-htastream:RINCON_…:spdif`) via `sonos_select_tv_input`. That URI was
live-verified on the court Amp; `x-sonos-ht:spdif` / `x-sonos-ht:hdmi` 714.
ContentDirectory `AI:` only lists analog “Audio Component” — TV is not an
AudioIn object. If the Amp later 714s the htastream URI, the tool fails clearly
(no line-in fallback): set the room up as TV Speakers / HDMI ARC in the Sonos
app and retry.

### Deploy onto kody-home.doddsfamily.us

This connector is not deployed by merging the PR. **Publish Home Connector**
runs tests on every pull request. Image push happens on `main` (moves `latest`
plus `sha-<short>`) or via **workflow_dispatch** on a branch (`sha-<short>` only
— does not move prod `latest`). After merge to `main`:

1. GitHub Actions workflow **Publish Home Connector** tests, then pushes
   `kentcdodds/kody-home-connector:latest` (and a `sha-` tag) to Docker Hub.
2. Run the one-command update in [`AGENTS.md`](../AGENTS.md#update-the-house).
   It runs the existing `/volume1/docker/start-kody-home-connector.sh` on the
   Synology NAS (`192.168.1.234`) and confirms the new commit is served. Mount
   `/volume1/media/audio/audiobooks` RW at `/media/audiobooks`. Cloudflare
   already tunnels `kody-home.doddsfamily.us` → `http://192.168.1.234:4040`.
3. Startup applies pending SQLite migrations automatically (`pjlink_projectors`,
   `sony_ircc_players`, …).
4. Adopt the court Optoma with `pjlink_adopt_projector` (no password).

There is no Kody workflow package in this repo. These tools are the connector
capabilities `@kentcdodds/court-projector` should call.

## Personal Audible archive (AAXC → M4B)

`@kody/audible` owns Audible auth, library/wishlist, and download. This
connector only converts and writes a personal archive of owned titles.

MCP tools (`kody.mcp["home"]`):

- `audiobook_library_path({ filename? })` — mount / writable / ffmpeg status
- `audiobook_library_filename({ title })` — `Title.m4b` matching the existing
  flat library (no `Author -` prefix)
- `audiobook_exists({ filename })` — exists check (rejects `..` / subdirs)
- `audiobook_import_aaxc` — AAXC bytes (`aaxcBase64`) or temp path (`aaxcPath`)
  plus voucher `key`/`iv`; optional `chapters` and `coverBase64`. Writes flat
  `Title.m4b`. `aaxcUrl` is the large-file variant (fetched with User-Agent
  `Audible Download Manager` so Audible CloudFront does not 403 browser UAs).

Patch handoff (`@kody/audible` downloads, then calls this after the image
publishes):

```
kody.mcp["home"].audiobook_library_filename({ title: "Blightfall" })
// => { filename: "Blightfall.m4b" }

kody.mcp["home"].audiobook_exists({ filename: "Blightfall.m4b" })

kody.mcp["home"].audiobook_import_aaxc({
  aaxcPath: "/tmp/owned.aaxc",   // or aaxcBase64, or aaxcUrl
  key: "<voucher hex>",
  iv: "<voucher hex>",
  title: "Blightfall",
  chapters: [{ title: "Opening", startMs: 0, lengthMs: 1500 }],
  coverBase64: "<optional jpeg/png>"
})
```

ffmpeg in the image uses `-audible_key`/`-audible_iv` for AAXC and
`-activation_bytes` for AAX, then `-c copy` to M4B.

Library mount (must be **RW** on this container; same in-container path as
mediarss):

| Role              | Path                                           |
| ----------------- | ---------------------------------------------- |
| In-container      | `/media/audiobooks` (`AUDIOBOOK_LIBRARY_PATH`) |
| Synology NAS host | `/volume1/media/audio/audiobooks`              |
| Mac host          | `/Volumes/media/audio/audiobooks`              |

See `docker/README.md` for the volume flags to merge into the NAS start script.
After **Publish Home Connector**, the NAS pull must remount that share RW or
`audiobook_import_aaxc` cannot write.

## JellyFish Lighting integration

The JellyFish adapter lives under `src/adapters/jellyfish/` and talks to local
controllers through their WebSocket JSON API from the connector host. This is
the right boundary for workflows that need controller access because Cursor
Cloud machines typically cannot reach the user's LAN controller directly.

The MCP surface includes:

- `jellyfish_scan_controllers`
- `jellyfish_list_controllers`
- `jellyfish_list_zones`
- `jellyfish_list_patterns`
- `jellyfish_get_pattern`
- `jellyfish_run_pattern`
- `jellyfish_get_daily_schedule`
- `jellyfish_set_daily_schedule`
- `jellyfish_get_calendar_schedule`
- `jellyfish_set_calendar_schedule`

Schedule write tools replace the full controller schedule list. Callers should
read the schedule first, remove or edit only the intended events, and then write
the complete desired list back. The connector validates schedule action types,
time/sunrise/sunset bounds, daily day codes (`M`, `T`, `W`, `TH`, `F`, `SA`,
`S`), calendar `YYYYMMDD` strings, and zone names against the controller's known
zones before sending a write.

Calendar schedule days include a year, but public JellyFish docs describe those
entries as annual. Do not treat the calendar schedule as a verified one-off
restoration mechanism without checking live controller behavior.

## Lutron integration

The Lutron adapter lives under `src/adapters/lutron/` and supports a generic,
runtime-discovered subset of HomeWorks QSX capabilities that have been validated
against a live processor and represented in sanitized mock fixtures:

- discover processors on the local network via `_lutron._tcp`
- persist discovered processor identity locally
- associate credentials with a discovered processor
- authenticate over LEAP on `8081`
- traverse the live area tree from `/area/rootarea`
- read associated zones, control stations, keypad buttons, LED state, and
  virtual buttons when present
- treat keypad buttons as scene-like controls when `virtualbutton` is empty
- press keypad buttons
- set direct zone levels for dimmed/switched loads

The adapter intentionally does not promise:

- dealer/programming changes to the Lutron system
- `8902` support for runtime control
- static scene catalogs independent of live keypad/button discovery

### Discovery and transport notes

- Discovery defaults to `mdns://_lutron._tcp.local`.
- Bonjour advertises processor metadata, but runtime LEAP control/auth uses
  `8081`.
- The more privileged QSX endpoint on `8902` is intentionally ignored in this
  integration because it requires client certificates.

## Samsung TV integration

The Samsung TV adapter lives under `src/adapters/samsung-tv/` and intentionally
supports a conservative subset of capabilities that have been validated against
a real Frame TV:

- discover TVs on the local network
- adopt a discovered TV into managed state
- pair a TV and persist the returned auth token
- fetch device metadata
- send remote keys
- probe a curated known-app registry by app ID
- launch apps by explicit app ID
- best-effort power off and power on
- get and set Art Mode

The adapter does not promise:

- full installed-app enumeration
- named app launch for apps without a known app ID
- guaranteed full power off/on semantics across Frame firmware variants

Power support is intentionally split:

- power off uses the Samsung local remote channel with `KEY_POWEROFF`
- power on uses Wake-on-LAN and the TV's stored MAC address

This works well enough to expose as a connector capability, but it should be
treated as best-effort because Samsung Frame firmware can blur the line between
Art Mode and true standby.

## Venstar thermostat integration

The Venstar adapter lives under `src/adapters/venstar/` and supports LAN-only
REST calls to `/query/info`, `/query/sensors`, `/query/runtimes`, `/control`,
and `/settings` for thermostats that have the local API enabled. Managed
thermostats are stored in the connector's local SQLite database and are added
through the home connector UI or Venstar MCP tools rather than env/file
configuration.

Discovery is subnet-scan-only. The connector probes `/query/info` across
`VENSTAR_SCAN_CIDRS` when that env var is set; otherwise it derives private
`/24` networks from local IPv4 interfaces. This avoids the SSDP multicast
fragility that showed up on NAS and Docker bridge deployments while keeping the
user flow aligned with the other managed device integrations.

## TP-Link Kasa smart plug integration

The Kasa adapter lives under `src/adapters/kasa/` and targets modern TP-Link
Kasa plugs that advertise `Server: SHIP 2.0` and use the KLAP protocol over HTTP
port 80. It is intended for EP25-style plugs that no longer respond to the
legacy TCP/9999 XOR transport.

Discovery combines:

- KLAP/Kasa UDP discovery probes on ports `9999` and `20002`
- HTTP subnet probes across `KASA_SCAN_CIDRS`, or private `/24` ranges derived
  from local IPv4 interfaces when the env var is unset
- credential-aware KLAP `system.get_sysinfo` reads so aliases, model, MAC,
  device id, and relay state can be persisted

KLAP authentication and requests are implemented in TypeScript. The client uses
the TP-Link account credential hash (`md5(md5(username) + md5(password))`), the
two-step `/app/handshake1` and `/app/handshake2` flow with `TP_SESSIONID`, and
AES-CBC request framing derived from the local seed, remote seed, and auth hash.
It also checks the python-kasa fallback credential candidates and blank
credentials during handshake matching.

Credential setup options:

- local admin UI: open `/kasa/setup`, enter the TP-Link/Kasa app email and
  password, and submit **Save credentials**
- MCP: call `kasa_set_credentials`
- environment fallback: set `KASA_USERNAME` and `KASA_PASSWORD`

Credentials saved through `/kasa/setup` and `kasa_set_credentials` use the same
adapter code path and are persisted locally in SQLite, encrypted with
`HOME_CONNECTOR_SHARED_SECRET`. The setup page shows whether credentials are
configured and the saved username/email, but never renders the saved password
back to the browser.

The local UI flow is:

1. `/kasa/setup` - store or replace TP-Link/Kasa account credentials.
2. `/kasa/status` - scan plugs, review known/adopted plugs, credential
   readiness, and discovery diagnostics.
3. Use MCP adoption/control tools once the desired plug is known.

The MCP surface is:

- `kasa_scan_plugs`
- `kasa_list_plugs`
- `kasa_adopt_plug`
- `kasa_forget_plug`
- `kasa_set_credentials`
- `kasa_get_plug_status`
- `kasa_turn_plug_on`
- `kasa_turn_plug_off`

Control tools require an adopted plug and resolve targets only by stable
`plugId` or exact unique alias; arbitrary IP control is intentionally not
accepted. `kasa_turn_plug_off` is marked destructive because it may power down
connected equipment.

Configuration:

- `KASA_SCAN_CIDRS` overrides derived private `/24` scan ranges. Entries must be
  `a.b.c.0/24` or `a.b.c.d/32`.
- `KASA_REQUEST_TIMEOUT_MS` defaults to `8000` and must be at least `1000`.
- `KASA_USERNAME` and `KASA_PASSWORD` provide optional env fallback credentials.
- `KASA_KLAP_USE_SUBPROCESS` defaults to enabled. Set to `false` or `0` to run
  KLAP in-process instead of a short-lived worker subprocess.
- `KASA_KLAP_USE_RAW_SOCKET` defaults to disabled. Set to `true` or `1` only
  when debugging transport issues; production Synology deployments should rely
  on the default `node:http` path with raw-socket fallback for handshake1 cookie
  loss.

NAS troubleshooting scripts live under `scripts/nas/`. Copy them to the NAS
docker folder next to the start script and run `probe-kasa-full.sh` or
`probe-kasa-exec.sh` against a plug IP when KLAP fails from the connector but
works from another host.

## Android phone companion

The phone adapter lives under `src/adapters/phone/` and is a **device client**,
not a second MCP server. Kent's Android app (built separately in
`@kentcdodds/phone`) dials this connector over WebSocket. Kody still talks to
this process at `https://kody-home.doddsfamily.us/mcp` as `kody.mcp["home"]`.
Phone tools become `kody.mcp["home"].phone_*`.

This is not the old reverse-dial Worker. That Worker reverse-dial was how the
connector used to reach Kody. It is gone. The phone opens a WebSocket to the
connector; Kody keeps using Streamable HTTP `/mcp` plus CIMD OAuth.

WebSocket URLs:

- Production: `wss://kody-home.doddsfamily.us/phone/ws`
- LAN: `ws://192.168.1.234:4040/phone/ws`

The upgrade is attached on the raw Node `http.Server` in `server/index.ts`
because Remix's `createRequestListener` cannot handle WebSocket upgrades. Remix
is not mounted on `/phone/ws`. `/phone/status` and `/phone/setup` are ordinary
admin pages.

Auth accepts the device token from, in order: query `token`, header
`X-Phone-Token`, or `Authorization: Bearer`. The connector compares it with
timing-safe equality against the stored token from `/phone/setup`, falling back
to `PHONE_DEVICE_TOKEN` if no stored token is present. If neither is set,
upgrades are rejected with 503 and MCP tools return a
`phone_token_not_configured` structured error. The raw token is never logged or
rendered in the admin UI. Saving or clearing the stored token disconnects any
current companion socket.

The JSON protocol is one object per text frame at `protocolVersion` 1: phone
`hello` / server `hello_ack`, server `call` / phone `result`, and optional
`ping`/`pong`. Default RPC timeout is 25s (`phone_mdns_scan` uses 60s). v1 keeps
one primary connected phone. The same `deviceId` reconnect replaces the old
socket; a different `deviceId` keeps the newest accepted socket. A delayed
`hello` from an older socket does not steal primary from a newer socket.

The MCP surface is:

- `phone_status`
- `phone_permissions`
- `phone_calendars`
- `phone_contacts_summary` (counts only; no contact payloads in v1)
- `phone_network`
- `phone_mdns_scan` (default `_googlecast._tcp`)
- `phone_packages`
- `phone_open_app_settings`
- `phone_battery`
- `phone_bluetooth` (adapter + bonded names; read-only)
- `phone_display`
- `phone_system` (airplane, Wi-Fi on, location mode, private DNS; read-only)
- `phone_accounts` (type + name only)
- `phone_open_special_settings` (`app` | `battery` | `notifications`)
- `phone_diagnose_tesla` (permissions for `com.teslamotors.tesla` plus
  calendars, contacts summary, and network)
- `phone_diagnose_cast` (network, mDNS `_googlecast._tcp`, and permissions for
  Google Home, YouTube, and GMS)

These tools can read calendar metadata and contact counts, and
`phone_open_app_settings` can open Android Settings on the connected phone. When
no phone is connected, RPC tools return `isError` with structured
`phone_offline` rather than throwing.

Cloudflare Access Bypass for `kody-home.doddsfamily.us` must include
`/phone/ws`. The MCP machine app is already at the five-destination limit
(`/mcp`, `/token`, `/revoke`, `/.well-known`, `/health`), so `/phone/ws` is a
separate Access app named **Kody Home Phone WebSocket** with an Everyone Bypass
policy. Apply that in Cloudflare; this repo does not change Access. A phone
cannot complete Access login. `/phone/status` and `/phone/setup` stay behind
Access.

## Island router diagnostics integration

The Island router adapter lives under `src/adapters/island-router/` and
intentionally limits itself to typed allowlisted SSH commands from the connector
host to the local router. The default posture is read-only diagnostics.
Write-risk catalog entries are available only when SSH host verification is
configured and the caller supplies a strict reason plus exact confirmation
phrase. It is designed for situations where Kody only has network reachability
to the router from the NAS or other machine running the home connector.

The adapter exposes a small Access-Networks-Unleashed-style surface:

- `router_get_status` for connectivity/configuration readiness plus a compact
  status snapshot from `show version`, `show clock`, `show interface summary`,
  and `show ip neighbors`
- `router_run_command` for one command id/template from the typed command
  catalog. It never accepts arbitrary CLI text. Each entry defines exact CLI
  rendering, read/write access, risk level, required params and validators, CLI
  context (`exec`, `configure terminal`, or `interface <iface>`), optional
  no/remove variants, persistence metadata, blast-radius guidance, and a docs
  URL when available.

The catalog includes documented read commands such as `show clock`,
`show version`, `show running-config`, `show startup-config`,
`show interface summary`, `show interface`, `show ip interface`,
`show ip neighbors`, `show ip dhcp-reservations`, `show log`, `show syslog`,
`show stats`, and `ping`. It also includes guarded write entries such as
`clear dhcp-client`, `clear log`, `write memory`, `ip dhcp-reserve`,
`no ip dhcp-reserve`, selected interface-context commands, `syslog server`, and
`ip port-forward`. Extremely destructive operations such as `clear everything`,
`clear network`, rollback/update flows, SSH key regeneration, password changes,
and backup/restore remain omitted.

The adapter intentionally does not expose guessed aliases such as `show-ip-arp`,
`show-ip-sessions`, or `show-log-recent`, nor unsupported public commands such
as `show ip nat`, `show ip counters`, `show ip top`, or `show ip dns stats`.
Higher-level router workflows are expected to live in packages that wrap the
generic command substrate with typed helpers.

The adapter explicitly does not expose:

- arbitrary shell or CLI command execution over MCP
- arbitrary mutating router commands beyond the explicit command catalog
- password-based auth flows through MCP

## Island Router HTTP API proxy integration

The Island Router HTTP API proxy adapter lives under
`src/adapters/island-router-api/` alongside the SSH diagnostics adapter. It lets
Kody drive `my.islandrouter.com` through this MCP server when the connector host
is inside the user's LAN and can resolve `my.islandrouter.com` through the
router's intercepting DNS. It will not work from a host outside that LAN path.

The adapter stores the user's Island PIN locally in SQLite, encrypted with
`HOME_CONNECTOR_SHARED_SECRET`. The PIN is supplied through
`island_router_api_set_pin`; it is not read from env. Access, refresh, and
session JWTs are cached in memory only. Each session starts with the Island
`POST /api/startup` challenge. Classic firmware returns base32 `c` + offset `d`;
Island Pro 3.2.3 (after `GET /api/startup/info`) returns
`token`/`offset`/`type`, where type `3` (`base`) is the normal stored-PIN login.
The 3.2.3 HOTP key is UTF-8 bytes of the RFC4648 base32 encoding of the token's
code-unit bytes (not the raw token bytes, and not a base32 decode). Types
`0`/`1`/`2` (init/reset/unused) are rejected with clear setup errors. Subsequent
proxied calls use the access token and retry once after `POST /api/refresh` on
`401`.

Configuration:

- `ISLAND_ROUTER_API_BASE_URL` defaults to `https://my.islandrouter.com`
- `ISLAND_ROUTER_API_REQUEST_TIMEOUT_MS` defaults to `8000` with a minimum of
  `1000`
- `ISLAND_ROUTER_API_ALLOW_INSECURE_TLS=true` allows self-signed LAN TLS for
  this adapter only

The MCP surface is intentionally generic:

- `island_router_api_get_status`
- `island_router_api_set_pin`
- `island_router_api_clear_pin`
- `island_router_api_request`

`island_router_api_request` accepts `GET`, `POST`, `PUT`, and `DELETE` for paths
under `/api/`. Non-GET calls require `acknowledgeHighRisk: true`, an operator
reason of at least 20 characters, and the exact confirmation phrase.
Higher-level typed utilities are expected to live in packages that wrap this
generic proxy.

Write-risk catalog entries are intentionally hard to use because mistakes can
have severe consequences. Agents must be highly certain before using them. The
MCP surface requires:

- SSH host verification via `known_hosts` or a pinned host fingerprint
- typed command ids plus structured params instead of free-form CLI
- an operator reason and an exact confirmation phrase for write-risk entries
- destructive tool annotations and warning-heavy descriptions

Commands that change running configuration do not silently run `write memory`.
When a catalog result reports `persistence.requiresWriteMemory=true`, callers
must review the output and run the separate `write memory` catalog command
explicitly if the change should persist across reboot.

SSH transport is conservative:

- public-key authentication only
- private key path comes from local connector env/runtime config
- host verification can use either a mounted `known_hosts` file or an expected
  host fingerprint
- the Docker image includes the OpenSSH client utilities needed for `ssh`,
  `ssh-keyscan`, and fingerprint verification

## Araknis AN-620 switch (read-only + snapshots)

The Araknis adapter lives under `src/adapters/araknis-switch/` and talks to the
LAN management interface of Kent's AN-620 (`192.168.0.50` by default) over HTTPS
using Broadcom FASTPATH **OpEN** endpoints (`POST /open/v1/login` → `SIDSSL`
cookie, then `GET /open/v1/...`). Session cookies are reused across tools
(keepalive) and refreshed automatically on HTTP 401/403.

It is intentionally **read-only plus config snapshots**. There are no write /
config-change tools yet: OpEN `PUT` for interfaces / VLANs / PoE is high-risk
and not verified against this AN-620. When writes land later they must follow
the Unleashed PR #75 rules (snapshot → single-id target → re-read/diff →
automatic rollback; refuse broad writes).

Credentials are stored locally in the connector SQLite database, encrypted with
`HOME_CONNECTOR_SHARED_SECRET` — the same pattern as Island Router API PIN /
Kasa / Unleashed credentials. They must **not** come from Kody secrets,
placeholders, or connector env vars. The connector never logs or returns
username/password values.

Setup (preferred — no chat paste):

1. Recreate the NAS container with the new image (pull + `docker rm` /
   `docker run` via the start script) so tools + the credentials migration load.
   Keep the existing data volume mounted.
2. On a machine on the home LAN, open the connector admin UI at
   `http://192.168.1.234:4040/araknis-switch/setup` (or the NAS LAN listen host
   / port your container uses).
3. Enter the switch management username and password.
4. Click **Save credentials**. The page confirms storage and never echoes the
   values back.
5. Optional: call `araknis_authenticate` once to verify OpEN login and warm the
   session.

Alternative: call MCP `araknis_set_credentials` from an already-authenticated
home MCP session (also never echoes values). Prefer the setup page so secrets
never enter chat.

Configuration (non-secret) — prefer runtime tools; env still seeds:

- `araknis_get_config` / `araknis_set_config` / `araknis_clear_config` — persist
  `baseUrl`, `allowInsecureTls`, `requestTimeoutMs`, `sshEnabled`, `sshPort` in
  SQLite (overrides env until cleared)
- Env fallbacks (same names as before): `ARAKNIS_SWITCH_BASE_URL` (default
  `https://192.168.0.50`), `ARAKNIS_SWITCH_ALLOW_INSECURE_TLS`,
  `ARAKNIS_SWITCH_REQUEST_TIMEOUT_MS` (default `8000`),
  `ARAKNIS_SWITCH_SSH_ENABLED`, `ARAKNIS_SWITCH_SSH_PORT` (default `22`)
- `HOME_CONNECTOR_SHARED_SECRET` required to encrypt stored credentials

MCP tools (`kody.mcp["home"]`):

- `araknis_get_config` / `araknis_set_config` / `araknis_clear_config` —
  non-secret runtime settings (no restart; see precedence above)
- `araknis_get_status` — config readiness plus OpEN login / system / VLAN / port
  / PoE / LLDP availability
- `araknis_set_credentials` / `araknis_clear_credentials` — store or delete
  local encrypted credentials
- `araknis_authenticate` — establish/refresh OpEN session (keepalive)
- `araknis_get_system_info` — sysName/descr/location, hostname, uptime, model,
  MAC, bridge address, port count
- `araknis_list_vlans` — VLAN database (id/name/type)
- `araknis_list_ports` — per-port description, link/admin state, PVID,
  tagged/untagged membership, derived switchport mode
- `araknis_get_vlan_membership` — tagged/untagged ports for one VLAN id (use
  `vlanId: 20` to verify AP and Island uplink tagging)
- `araknis_list_poe_status` — PoE admin/oper/class/power when OpEN or SSH can
  provide it
- `araknis_list_lldp_neighbors` — LLDP remotes when OpEN or SSH can provide them
- `araknis_get_config_snapshot` — composite running view (system + VLANs +
  ports + PoE) for diagnostics / future safe-write baselines

Encrypted Araknis credentials survive later recreates when the existing data
volume stays mounted.

## Access Networks Unleashed WiFi integration

The Access Networks Unleashed adapter lives under
`src/adapters/access-networks-unleashed/` and targets controllers reachable from
the local connector host through the Unleashed AJAX management interface. The
connector manages controllers locally through its SQLite database:

- `access_networks_unleashed_scan_controllers` probes local private `/24`
  networks derived from the connector host's IPv4 interfaces, unless scan CIDRs
  are set via `access_networks_unleashed_set_config` (or env
  `ACCESS_NETWORKS_UNLEASHED_SCAN_CIDRS`)
- `access_networks_unleashed_adopt_controller` marks one discovered controller
  as the active controller for reads and writes
- `access_networks_unleashed_set_credentials` stores controller credentials
  locally, encrypted with `HOME_CONNECTOR_SHARED_SECRET`
- `access_networks_unleashed_get_config` / `_set_config` / `_clear_config`
  persist `scanCidrs`, `allowInsecureTls`, and `requestTimeoutMs` (env
  fallbacks: `ACCESS_NETWORKS_UNLEASHED_ALLOW_INSECURE_TLS`,
  `ACCESS_NETWORKS_UNLEASHED_REQUEST_TIMEOUT_MS`)

Beyond controller lifecycle (scan/list/adopt/remove/credentials/authenticate),
the adapter exposes a single generic capability:

- `access_networks_unleashed_request` posts an authenticated `text/xml`
  `<ajax-request>` payload using the managed session cookie jar and
  `X-CSRF-Token`. `getstat` / `docmd` go to `POST {host}/admin/_cmdstat.jsp`;
  `getconf` / `setconf` go to `POST {host}/admin/_conf.jsp`. It accepts `action`
  (`getstat` | `getconf` | `setconf` | `docmd`), `comp` (Unleashed component
  name such as `system`, `stamgr`, `wlansvc-list`, `apStat`, `eventd`),
  `xmlBody` (inner XML; empty for self-closing `getconf`), an optional `updater`
  string (generated for `getconf`/`setconf`/`docmd`; omitted on `getstat` unless
  supplied), an optional `caller` string (vap/wlangroup getstat defaults to
  `SCI` per aioruckus; bare `<vap/>` is normalized to
  `<vap INTERVAL-STATS="no" LEVEL="1"/>`), and an optional `allowInsecureTls`
  override. `getstat` always sends `enable-gzip="0"` and still gunzips a gzip
  body if the controller returns one. Responses are returned as both raw XML and
  a best-effort parsed object.

The capability is deliberately warning-heavy because `setconf` and `docmd`
actions can disconnect clients, take SSIDs offline, reboot access points, or
otherwise disrupt local connectivity. Each call requires:

- `acknowledgeHighRisk: true`
- an operator reason of at least 20 characters
- the exact confirmation phrase rejected for any other value

Higher-level Unleashed flows (list APs, list clients, block clients, restart
APs, etc.) are intended to live in saved Kody packages that wrap
`home_access_networks_unleashed_request` through `kody:runtime`. WLAN config is
the exception: it has typed, safety-wrapped tools because raw WLAN writes
damaged the live controller twice.

### WLAN tools and write semantics

**WLAN writes are disabled by default.** `update_wlan`, `clone_wlan` and
`delete_wlan` refuse before sending anything, and so do raw `addobj` / `updobj`
/ `delobj` on `wlansvc-list`. They stay off until Kent sets
`access_networks_unleashed_set_config { wlanWritesEnabled: true }` (env
`ACCESS_NETWORKS_UNLEASHED_WLAN_WRITES_ENABLED`) for a supervised live
validation. Turn it off again afterward.

The raw request tool accepts `addobj` / `updobj` / `delobj` (sent to
`_conf.jsp`). It refuses `setconf` on any `*-list` component by default, because
on this firmware setconf there is positional: a full element replaces the first
slot as sent, and `IS_PARTIAL` merges into the first slot. The only escape hatch
is `allowDangerousPositionalListSetconf: true` plus the exact confirmation
phrase documenting that you understand positional overwrite
(`accessNetworksUnleashedDangerousListSetconfConfirmation`); for `wlansvc-list`
that also requires `wlanWritesEnabled`.

Clone builds its create payload the way aioruckus `do_clone_wlan` does. It
starts from `getconf wlansvc-standard-template` and lays the source WLAN on top.
The source wins, and template-only defaults are kept.

If any PSK WLAN's passphrase can't be captured, writes are refused unless the
caller passes `acceptUnrestorablePassphrases: true` with Kent's explicit
acceptance. Rollback then restores only those WLANs' root attributes and never
re-creates them. Clone always refuses when the _source_ passphrase is missing.

- `access_networks_unleashed_list_wlans` / `_get_wlan` (read-only). They keep
  working on a damaged list: entries with no `id` are reported under
  `anomalies`, duplicate ids under `duplicateIds`. Secrets are redacted.
- `access_networks_unleashed_check_wlan_write_readiness` (read-only). Reports
  whether a write could be fully snapshotted and rolled back right now.
- `access_networks_unleashed_update_wlan`: `updobj` + `id` + `IS_PARTIAL`.
- `access_networks_unleashed_clone_wlan`: when the source has a
  `guestservice-id`, first `addobj` a dedicated copy on `guestservice-list`
  (Unleashed UI / 200.15 guest-WLAN create is two-step), then `addobj` the WLAN
  with that new id. Never share the source guestservice (cascade-on-WLAN-delete
  is unverified on 200.18; aioruckus only deletes the wlansvc).
- `access_networks_unleashed_delete_wlan`: `delobj` the WLAN, then only `delobj`
  its guestservice if no remaining WLAN still references that id.

Each write tool accepts `dryRun: true`: it still takes the restorable snapshot
and builds the exact object request(s), then returns them (secrets redacted)
without sending. Dry-run works while `wlanWritesEnabled` is off and does not
need the high-risk confirmation.

These match how the Unleashed web UI and the existing clients talk to
`_conf.jsp`: the CommScope `RUCKUS-Unleashed` Postman collection ("Create …
wlan" uses `action='addobj' comp='wlansvc-list'`), aioruckus
(`_add_wlan_template` → `addobj`, `_update_wlan_template` / `do_disable_wlan` →
`updobj`, `do_delete_wlan` → `delobj`), and ruckus-go (`Create` / `Update` /
`Delete`).

`setconf` on `wlansvc-list` is refused by the typed WLAN tools always, and by
the raw tool unless the dangerous positional escape hatch above is armed. On fw
200.x a single-`<wlansvc>` setconf replaced the **first** WLAN in the list no
matter what id the payload carried. That happened on Oct 12 2026 with `id="5"`
(friendlyfamily became a duplicate id 5) and again on Oct 17 2026 with no id
(friendlyfamily was replaced by an id-less `friendlyguest-2.4`).

Every write:

1. Takes a snapshot with `getconf DECRYPT_X="true"` so WPA/SAE passphrases can
   be restored. With `DECRYPT_X="false"` the controller leaves them out. The
   write is refused, with nothing sent, if the list is damaged, any PSK WLAN's
   passphrase is missing, or two consecutive reads disagree.
2. Sends exactly one id-targeted `updobj` / `delobj`, or one `addobj` with no
   id.
3. Re-reads the list leniently. **Any** anomaly triggers rollback _before_ an
   error is raised. Anomalies include another WLAN changing, a missing,
   duplicate or empty id, a failed re-read, or a failed write request. Rollback
   uses `updobj` for changed WLANs, `delobj` for extras, and `addobj` for
   missing WLANs (these may get a new id). Id-less or duplicate entries can't be
   targeted by any action, so they are reported for manual repair instead.

Secrets never go out through tool output. The raw request tool also redacts
`passphrase`, `sae-passphrase`, `guest-pass`, and every `x-` attribute.

`radioBand` maps to `wlan-bind-24g` / `wlan-bind-5g` / `wlan-bind-6g`. Unleashed
has no `radio` attribute, so that name is refused. Clone and update attributes
must already exist on the WLAN.

## Local persistence

The local process persists device-family-specific state on disk.

The connector stores a local SQLite database containing:

- discovered Samsung TV metadata
- whether each TV has been adopted
- the latest pairing token for each TV
- last token verification / auth error details
- discovered Lutron processor metadata
- Lutron credentials associated with each discovered processor
- last Lutron authentication success/error details
- discovered Access Networks Unleashed controller metadata
- which Access Networks Unleashed controller is adopted
- Access Networks Unleashed credentials encrypted locally with
  `HOME_CONNECTOR_SHARED_SECRET`
- last Access Networks Unleashed authentication success/error details
- discovered Kasa smart plug metadata
- which Kasa smart plugs are adopted
- Kasa TP-Link account credentials encrypted locally with
  `HOME_CONNECTOR_SHARED_SECRET`
- last Kasa authentication success/error details
- Araknis AN-620 management username/password encrypted locally with
  `HOME_CONNECTOR_SHARED_SECRET`
- Android companion device token encrypted locally with
  `HOME_CONNECTOR_DATA_KEY`
- discovered JellyFish controller metadata and latest connection status
- discovered Bond bridges and tokens
- discovered Sonos players
- managed Venstar thermostats
- discovered and adopted PJLink projectors (optional encrypted password)
- discovered and adopted Roku devices (connector adoption, not discovery flags)
- court Sony IRCC Blu-ray host/MAC and optional encrypted auth cookie/PSK

By default the database is stored at
`~/.kody/home-connector/home-connector.sqlite`. Operators can override the base
directory with `HOME_CONNECTOR_DATA_PATH` or the full file path with
`HOME_CONNECTOR_DB_PATH`.

This persistence is intentionally local to the connector host so that pairing
survives process restarts without pushing device-local secrets into Kody.

### Data layer

Persistence goes through `remix/data-table` with the SQLite driver
(`remix/data-table/sqlite`, backed by `node:sqlite`):

- `src/storage/schema.ts` declares every table with `table()` / `column`.
  Repository modules import these table objects and use the typed CRUD helpers
  (`db.find`, `db.findMany`, `db.create`, `db.update`, `db.deleteMany`, ...) or
  `db.query(table)` for filtered reads. Row types come from
  `TableRow<typeof table>`; there are no hand-written row types or casts.
- `src/storage/index.ts` opens the database (`createHomeConnectorDatabase`) and
  runs pending migrations before the process serves its first request
  (`createHomeConnectorStorage`). Docker deploys have no separate migrate step,
  so startup migration is the production path.
- All reads and writes are async. Adapter methods that touch storage return
  promises, and `HomeConnectorLogger` queues its writes and exposes `flush()`.
- Tests use `new DatabaseSync(':memory:')` through
  `createTestHomeConnectorConfig({ dbPath: ':memory:' })`.

### Migrations

Migrations live in `db/migrations/<YYYYMMDDHHmmss>_<slug>/up.sql` (plus an
optional `down.sql`). They are SQL-first and journaled in the
`data_table_migrations` table. To change the schema, add a new directory with
the next timestamp; never edit an applied migration.

`20260910000000_baseline_schema` recreates the schema that earlier releases
built at startup with `CREATE TABLE IF NOT EXISTS`. Every statement is
idempotent, so the first boot of this release adopts an existing database
(tables already present, only the journal row is added) and creates a fresh
database identically. The baseline has no `down.sql` because rolling it back
would drop live data.

`remix.json` configures the `remix db` CLI for humans and CI. The CLI reads the
database file from `HOME_CONNECTOR_DB_PATH` and does not apply the app's
`HOME_CONNECTOR_DATA_PATH` / `~/.kody/home-connector` default, so point it at
the file explicitly:

```sh
HOME_CONNECTOR_DB_PATH=~/.kody/home-connector/home-connector.sqlite npx remix db status
HOME_CONNECTOR_DB_PATH=... npx remix db migrate
HOME_CONNECTOR_DB_PATH=... npx remix db rollback --dry-run
HOME_CONNECTOR_DB_PATH=... npx remix db reset --force   # destructive: wipes the file
```

SQLite migrations have no cross-process lock, so run the CLI while the connector
is stopped.

## NAS container updates (MediaRSS + self-update)

To update this connector, use the one-command update in
[`AGENTS.md`](../AGENTS.md#update-the-house). It needs none of the setup below.
The tools in this section are an alternative that is not enabled on the NAS.

After the one-time docker.sock mount (exact steps in `docker/README.md`), agents
can deploy merged **main** images on the Synology NAS without SSH:

| Service          | Allowlisted image                       | Default container name |
| ---------------- | --------------------------------------- | ---------------------- |
| `home-connector` | `kentcdodds/kody-home-connector:latest` | `kody-home-connector`  |
| `mediarss`       | `kentcdodds/mediarss:main`              | `mediarss`             |

No other services, tags (`dev`, `sha-*`, semver), digests, registries, or
free-form image strings are accepted. Container **names** may be changed with
`nas_container_updates_set_config`; image/tag cannot.

**Host access:** Docker Engine API over `/var/run/docker.sock` (unix socket +
`node:http`, no Docker CLI, no shell interpolation). The socket is
root-equivalent on the NAS; only allowlisted Engine calls are issued. NAS
credentials stay local (socket mount + SQLite runtime config) — never Kody
secrets. Env/secret values are never logged or returned (plans list env **keys**
only).

**Gating (repo convention, default off):** writes require
`nas_container_updates.enabled === true` (via
`nas_container_updates_set_config`), plus `acknowledgeHighRisk: true`, a
≥20-char `reason`, and the exact confirmation phrase. `dryRun: true` and
`nas_check_container_update` work while the gate is off. Defaulting the gate off
matches Unleashed WLAN writes: Kent flips it on when ready for supervised
post-merge deploys; confirmation alone is not enough for a root-equivalent
socket.

Tools:

```js
kody.mcp['home'].nas_check_container_update({ service: 'mediarss' })

kody.mcp['home'].nas_update_container({
	service: 'mediarss',
	dryRun: true,
})

kody.mcp['home'].nas_update_container({
	service: 'mediarss',
	acknowledgeHighRisk: true,
	reason: 'Deploy mediarss main after Publish succeeded.',
	confirmation:
		'I understand this will recreate a NAS container from its allowlisted main image and may briefly interrupt the service.',
})

// Self-update: returns immediately; poll status after the connector restarts.
kody.mcp['home'].nas_update_container({
	service: 'home-connector',
	acknowledgeHighRisk: true,
	reason: 'Deploy home connector latest after Publish succeeded.',
	confirmation:
		'I understand this will recreate a NAS container from its allowlisted main image and may briefly interrupt the service.',
})

kody.mcp['home'].nas_container_update_status({ operationId: '<id>' })
```

Recreate never deletes the working container until `/health` passes: the old
container is renamed to `*-prev-<timestamp>`, stopped, and only removed after
success (latest prev kept; older prev pruned). On failure the replacement is
removed and the previous container is renamed back and started. Self-update
hands off to a one-shot helper container from the new image so the response
returns before this process dies; status JSON lives under
`HOME_CONNECTOR_DATA_PATH/nas-container-updates/`.

## Discovery and mocks

Samsung discovery defaults to `mdns://_samsungmsf._tcp.local`.

Lutron discovery defaults to `mdns://_lutron._tcp.local`.

The connector uses one shared pure-JavaScript mDNS discovery path for both
Samsung and Lutron, so discovery behavior is consistent across macOS, Linux, and
containers. Live discovery requires the process or container to have multicast
visibility on the local network.

In local development with `MOCKS=true`, the connector uses mock Samsung TV and
Lutron handlers in the same style as the Roku mocks:

- mock discovery endpoint
- mock device metadata
- mock app status and app launch
- mock pairing/token issuance
- mock remote-key behavior
- mock power state transitions
- mock Art Mode state transitions
- mock Lutron processor discovery
- mock Lutron credential validation
- mock Lutron area/zone/button inventory
- mock Lutron button press and zone-level state transitions

That lets the adapter, MCP surface, and admin routes run in local development
and tests without needing physical local-network devices.

### Lutron lighting events

On startup the enrolled processor streams verified lighting zones over LEAP. The
connector reconciles levels every five minutes. The optional office scope on
lutron_get_inventory projects only eleven Office lights and stream health.
Changes go to the private @kentcdodds/lutron app via Kody appFetch. No consumer
address, control grant, or Kody package execution grant is needed.

For setup and rotation call lutron_configure_reporter with no arguments, encrypt
a dedicated app-only reporter token with the returned base64 SPKI key using
RSA-OAEP SHA256, and submit the base64 ciphertext as sealed. A successful
no-change report is required before replacing the encrypted local setting.
Rotate before the Kody token expires.

### Saved Sonos announcements

The authenticated `sonos_announcements` tool takes one sensitive JSON payload.
Only the authenticated Kody client
(`https://kody.codes/oauth/client-metadata.json`) can call it over MCP HTTP.
Verify that client ID before rollout. Restrict the tool grant to the parent Home
service. Other clients and stdio are denied. The connector trusts that service
to enforce adult access, room pins, the Office guard, and the one-use request.
Use HTTPS to the MCP endpoint. Keep the private SQLite volume and its existing
data key together across upgrades. Encrypted recordings cannot be recovered
without that key.

`list` returns a revision and up to 15 entries. Stage canonical mono 16 kHz
signed PCM16 WAV (100 ms through 30 seconds) as ordered base64 `part` values of
up to 192,000 characters with a fresh upload UUID. Uploads expire in 90 seconds.
`save` names the upload or updates an existing entry. Mutations including
`order`, `delete` and `undo` check the library revision. Undo is available for
the latest delete for 15 seconds or until another edit. `play` uses a new play
UUID and a verified player and returns a clip receipt. Never retry playback.
Stop uses the existing per-player cancellation tool.

Audio is fetched on the connector's existing LAN port. No proxy forwarding
headers are trusted. Each private URL lasts 60 seconds and only serves GET/HEAD
from its designated speaker. The speaker leg uses local HTTP. Keep this on a
trusted LAN. Deleting an item does not interrupt an existing stream. Restart
clears pending uploads, undo and stream URLs. Never log payloads, results or
private URLs.
