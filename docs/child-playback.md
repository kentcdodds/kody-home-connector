# Child playback pilot

Keep this draft disabled. There is no room or policy default. No MCP tool, new
OAuth scope or access to general integration commands is involved. The approved
pilot is for supervised MediaRSS audio. Spotify and TV adapters remain
disconnected.

## Isolation and authentication

The normal connector starts first. Only CHILD_PLAYBACK=1 loads the process host.
The child receives a private directory path under the existing data volume, an
IPC channel, no inherited credentials and no integration handles. It runs under
the container UID, so process isolation addresses crashes and resource pressure.
It is not an OS security sandbox. The separate SQLite file in child-playback has
a single writer. Do not run competing replicas or store saved announcements
here. On crash the host rejects pending requests and restarts with backoff. The
new process reconciles persisted sessions by observation before accepting new
starts. It has no previous authority to continue playback.

The only bridge is POST /private/child-playback over HTTPS. No query, action
body, cookie or bearer credentials. The header x-playback-ticket carries a
single-use random reference. Redeem it once with the fixed issuer over HTTPS,
never following redirects. The issuer atomically deletes the proof and supplies
the complete approved action. A Home ticket can list, stop or lower the volume
of owned sessions. A DoddsOS ticket has an enrolled player identity and a scoped
rule snapshot. Re-read the private catalog and current Home rules at each
transition and periodically using a short-lived decision and a private
queue-bound renewal handle. Never expose the handle, URL, body, title or ticket
in logs. Never resubmit a write on timeout.

## Before a supervised test

Review the peer origins and verify ticket redemption in the hosted environment.
Keep the feature off until the controller and supervisor are both installed. In
the private child-playback directory the operator supplies receivers.json with
listen.host (NAS LAN IPv4), listen.port (dedicated LAN port), and rooms. Each
speaker needs kind speaker, a reviewed Home target id, name, pinned LAN host,
udn and household. These are technical pins only. Home alone decides access. No
discovery or auto-enrollment. Never tunnel the stream listener. Limit ingress to
the pinned receivers. Use an empty, ungrouped, idle speaker. Only the assigned
room from the authenticated Home snapshot determines Office protection. Office
needs a named permission and fresh subscribed, non-recording clearance from
Home. Without both, it is unavailable. A stale reading, missing permission for
the Home read or an unknown state fails closed.

A speaker gets one random path served to its pinned socket address only during
an active lease. The reader requests exact ranges from the approved MediaRSS
origin and checks scope between chunks. Hosted control and this reader require
internet. A failed renewal closes delivery and attempts an observed stop. A
disconnected speaker can overrun until reachable. Sonos cannot make a topology
check and write atomic. An adult changing a group can briefly spread buffered
audio. A new owner is left alone. Daily-budget items remain on the tablet until
offline counters can safely share reservations. Do not use this draft as a
production time ledger.

Run the Node playback tests and permission contract via npm test. When updating
Home, compare the portable evaluator in playback/house-policy.ts with Home
src/permissions.ts and run node playback/permission-contract.mjs against both.
Use synthetic fixtures only. The standalone lab is a local test fixture with
fake identities and no production import.

## Review safeguards

Do not enable this draft before independent re-review. A speaker gets one item
from the tablet. A stopped transport is terminal even when the reported position
is close to the end. The tablet keeps its own queue and hides repeat, shuffle
and queue controls for speakers. No elapsed-time heuristic authorizes a
successor. The receiver retains the revoked child URI privately so that a later
handoff can replace that exact URI only while still stopped on the pinned, solo
speaker. A different URI, active playback, an unknown recording state or a
changed group blocks it.

Each receiver serializes operations. Revocation changes its generation and
removes the stream immediately. A timed-out request also invalidates the shared
operation flag. Check both immediately before each write. Already dispatched
SOAP writes cannot be recalled. Stop requires a fresh match to the pinned, solo
receiver and exact owned URI, including when paused. Load the new URI before
adjusting volume. Save the original level before the first change, lower it to
the cap before Play and restore it only on a verified stopped receiver at the
last level we wrote. This applies to failed setup, interrupted transitions,
expiry and ordinary endings. A physical adjustment cancels both fade and
restoration, including when the adult raises the level above the child cap. Only
an explicit volume command, the initial cap, the final fade and verified
restoration can write a level. Explicitly cancelling a fading sleep timer
restores its pre-fade level under the current cap only while our written level
is unchanged and no other cutoff is imminent. This cannot seek or resume.
Ordinary renewal and transport never reapply an earlier level. Keep the previous
URI until the new one is observed. The separate Sonos status change keeps
private media references out of player and group reports.

Emergency Stop fences the session in memory before attempting storage. A failed
progress, receipt or session write cannot veto the physical Stop. A one-use,
session-bound Stop can retain its receipt in memory during a write outage. Only
Pause and Stop accept older revisions of the same session. The UUID contains a
random session prefix and a 32-bit edit counter. Play, handback, changes to
position, volume, timer and queue all require the exact revision. Reads observe
current state and a new handoff needs an idle receiver and a new session. After
a restart no grant survives and all stored sessions must be reconciled.

Each grant and stream carries a monotonic deadline. A one-second or larger
difference between wall and elapsed time invalidates it. Fresh authorization is
required. The parent watchdog expects completed supervision passes and kills a
stalled worker after 6.5 seconds without a heartbeat. Passes share a
three-second network budget and rotate the starting session. New starts wait for
recovery of persisted sessions. Reachability and speaker buffering still affect
cutoff time.

Closed listening records expire after seven days in batches of 128. SQLite has a
limit of 16,384 pages. Retention runs after supervision. XML and approval bodies
are limited to one MiB during streaming. The media reader limits each response
to the requested range. Both private playback and voice routes are excluded from
HTTP instrumentation. HTTP headers, parsed cookies and request payloads are
removed before transmitting telemetry. The telemetry regression uses an
in-memory Sentry transport, randomized values and a loopback client.

To verify the actual production dependencies, build the Dockerfile locally and
run the image with networking disabled, invoking node --test
--test-concurrency=1 playback/\*.test.mjs and node
playback/permission-contract.mjs inside the container.

## Receiver pacing and pilot limits

[Sonos streaming basics](https://docs.sonos.com/docs/streaming-basics) describes
buffering, multiple GETs, HEAD, accurate Content-Length, and byte ranges on
resume and seek.
[Supported formats](https://docs.sonos.com/docs/supported-audio-formats) lists
MP3 and AAC over HTTP. Neither page promises a particular buffer size or a
maximum delay between bytes for a local AVTransport URI.

All ranges on one active URI share 30 seconds of audio credit. Normally five
seconds are reserved for seek and resume. Renewing a lease, opening another
connection, pausing or jumping positions does not refill the allowance. Fresh
playing position observations earn credit at playback speed, with one second of
position quantization. Check the original lease at dispatch and in the receiver
queue. At expiry or revocation discard pending reads. Keep attempting a verified
Stop after an outage. Never stop an unverified group.

The pilot measures MPEG Layer III frames and indexed, non-fragmented AAC in
MP4/M4A/M4B. It needs one audio track, 32-bit chunk offsets, variable sample
sizes, a regular sample clock and at most 12 MiB of movie metadata. Unsupported
layouts fail closed. A large metadata fetch or unusual seek may time out. Ignore
file-wide average bitrate, especially for speech and silence.

Only explicit start, resume or advance can issue Play. A physical state change
during a write cancels it. A new URI normally reports STOPPED before Play.
Require readback of the requested start position. A physical Stop that leaves
the same stopped state, URI and position is indistinguishable from setup. A lost
Pause or an acknowledgement without paused or stopped readback fences delivery
and terminates our own session. After 15 seconds without position progress while
playing, end the session and report a stall to the tablet. Require two seconds
of net movement within 15 seconds. Anchor each seek or chapter change to its
requested position because the first readback can still reflect the old
position. Alternating adjacent seconds cannot renew progress. Stationary
observations never grant additional prefetch credit.

Before enabling, independently review this revision. In a separately approved
test measure startup, seek and pause/resume on the actual speaker, verify that
it tolerates paced reads, and measure audible tail after LAN interruption. The
60-second target assumes ordinary single-pass playback and truthful position
reports. No connector can recall bytes already delivered or interrupt an
unreachable receiver on demand.
