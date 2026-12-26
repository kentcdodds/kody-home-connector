# Account-bound Spotify for supervised players

This internal adapter has no public MCP action. A trusted service must verify
the caller, own the session and reserve the room and account. Never forward a
caller-supplied URI, serial, account assertion or authorization decision.

1. A parent approves the player assignment and authorizes the intended Spotify
   account. Read
   [the verified profile](https://developer.spotify.com/documentation/web-api/reference/get-current-users-profile).
   Bind its immutable account_id and current id together. Recheck both on
   subsequent authorizations. Never use a display name, email or Sonos nickname.
2. Link that account using
   [Sonos Add a content service](https://support.sonos.com/en-us/article/use-multiple-accounts-for-the-same-content-service).
   On a pinned, trusted LAN only, use checkPlayerSpotify for counts.
   bindPlayerSpotify saves a binding only if exactly one active Spotify entry
   has a UN identical to the verified Spotify id. Pin household, service type
   and serial. This undocumented local interface does not guarantee that UN
   contains a Spotify id. An absent, opaque, duplicate or changed value requires
   fresh verification and never selects another account. Account XML can contain
   secrets. Never log, cache or forward it.
3. Before handoff, pause and confirm the originating stream. A different
   listener on the same account blocks transfer. The host must supply fresh
   exact private-pool membership, clean track status, account eligibility and
   explicit filter policy. Verify volume, recording guard, solo membership, and
   exclusive ownership at every step. Hold the room and account through
   confirmation. Never claim an adult queue, including a paused one.
4. The adapter enqueues one approved track into an empty queue, sets normal
   mode, seeks and starts once. The host must verify the exact URI and serial in
   its owned single-item queue and read back actual playback. A returned write
   is not proof of playback. On completion remove only the exact owned item
   before requesting approval for another. No playlist, shuffle, repeat,
   recommendation source or automatic retry. Never use the adult account
   resolver or its cache for this flow.
5. To return, confirm the same owned item stopped and resume at the observed
   position on the originating account. An uncertain write must be reconciled by
   fresh observation. No deployment, identity provider, permission service or
   real device is included in the adapter tests.
