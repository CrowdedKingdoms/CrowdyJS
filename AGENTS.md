# AGENTS

CrowdyJS is the browser-first TypeScript SDK for **Crowded Kingdoms**. It wraps
**one GraphQL API** (management and game surfaces) and the UDP replication
service (via that API's GraphQL UDP proxy).

**Current package:** `package.json` is **18.45.0** (18.0.0 was published only as
`18.0.0-dev.1`; 18.0.1 is the first 18.x meant to leave dev). Whether that is *published* is
not answerable from this page, and the paragraph this replaces proved it: it read
"nothing is published at that number yet" for a day after 15.1.0 shipped.
`package.json` and the registry disagreeing IS the normal state between a merge
and a release, and prose cannot tell you which state you are in. Ask:
`npm view @crowdedkingdoms/crowdyjs dist-tags`.

**RULE: THE SDK IS FOR NORMAL CLIENTS, AND IT IS DESIGNED FOR PRODUCTION (operator decision,
2026-09-28).** It may carry org-admin features — there will be many org-admins — but NEVER a
wrapper for something only a super-admin or a platform operator can call, and no testing
helper. Platform tooling and test helpers live in our own repos as scripts that call GraphQL
directly. So, before adding a wrapper:

- Read the field's resolver in cks-game-api. `@RequiresSuperAdmin()`, `@RequiresOperator()`,
  `OperatorGuard`, or a body that refuses everyone but a super-admin means it does not belong
  here. A field with an org-admin path and a super-admin path (quotas: `setQuota` /
  `deleteQuota` without an org or app are platform-global) is wrapped for the org-admin path
  only, and the SDK refuses the other (`quotas.set` needs an `appId` or an `orgId`).
- `test/unit/sdk-audience.test.mjs` fails when any operation document names a root field on
  its platform-only list, or one whose schema description says operator- or super-admin-only.
  When cks-game-api adds such a field, add it to that list; do not wrap it.
- 18.0.1 removed the last ones (MIGRATION.md lists them). A published release tag is never
  moved: a change after `dev/vX.Y.Z` shipped is a new version (operator, 2026-09-28). The per-release default origin
  (`src/default-origin.ts`) is unaffected: the operator chose to keep it.

**18.45.0: the sign-in line (2026-12-06, branch `feat/sign-in-line`, stacked on 18.44.1).**
A managed player's sign-in that the platform cannot take yet is refused `PLATFORM_BUSY` with
`extensions.queue { ticket, place, estimatedWaitMs }` (Application API v2.99.0). Four additions,
no existing call changed:

- **`signInQueueOf(error)`** (`src/errors.ts`) is the one reader of that refusal. `line` is
  `extensions.queue.line` when the API sends a short upper-case word (`TIER`, `ORGANIZATION`,
  `MOJANG`, or one this release does not know; anything else is `null`: a game may show it),
  `MOJANG` when an API that does not send it says `extensions.reason: "mojang"`, and `null`
  otherwise. `platformBusyOf` is unchanged and answers for every `PLATFORM_BUSY`.
- **`isQueueTicket` (`src/errors.ts`, internal) is the one check of what a ticket is**: a
  string of 1 to 512 characters (`QUEUE_TICKET_MAX_CHARS`, the API's own bound). The reader
  answers `null` for a refusal whose ticket fails it, the two sign-ins leave such a ticket
  out, and `portal.signInQueue` answers such an entry as expired without sending it. Nothing
  reads inside a ticket, and no message holds one: a message names a count, a position and a
  length.
- **`queueTicket`** on `portal.exchangeManagedPlayerAssertion` and
  `portal.signInWithMinecraft` is put in the request **only when the caller gave one that
  passes the check**. That is what keeps the floor: a call without a ticket sends what
  18.44.1 sent. Do not send an empty or absent `queueTicket` field.
- **A sign-in that carried a ticket and is refused because the API has no such field is sent
  once more without it, and the first error is dropped** (`PortalAPI.withTicket`,
  `queueTicketFieldRefused`). Run against a local boot of Application API v2.96.1: it answers
  HTTP 400 `BAD_USER_INPUT` with graphql-js's text, which repeats the whole input, the
  assertion or the joined server id included. Never throw, log or attach that error. Only
  that refusal is sent again, and only for a request that carried a ticket.
- **`portal.signInQueue(tickets)`** (`SIGN_IN_QUEUE_MAX_TICKETS`, 1,000, refused before a
  request with the count and no ticket in the message). It copies the list once, sends the
  entries that can be tickets in their order, and **checks the answer**: an array of exactly
  as many entries as it sent, each with a finite `place` and `estimatedWaitMs` of 0 or more
  and boolean `ready` and `expired`, else `CrowdyProtocolError`. It hands on those four
  fields and nothing else of an entry. **It does not select `line`:**
  `SignInQueuePlace.line` is not in the schema every tier serves, and a document that
  selects it is refused there. Add it with a timed fallback (as `voxels.listByDistance` has
  for `completeThrough`) once the API that answers it is on every tier.
- **`waitInSignInLine(signIn, options)`** (`src/sign-in-line.ts`) is the loop: try, `onPlace`,
  wait, try again with the newest ticket. Rules a change must keep:
  - **The wait on one answer is `max(200, retryWaitMs(retryAfterMs))`**, and 1,000 to 1,100 ms
    (spread at random) when a busy answer named none. The floor is what stops a tiny hint
    from making every waiting client spin; the platform's own shortest hint is 200 ms.
  - It waits on `PLATFORM_BUSY` alone and throws every other error as it is (`RATE_LIMITED`
    is what the API answers where waiting cannot help).
  - It stops with the last busy refusal when the next wait would pass `maxWaitMs`, and when
    `maxWaitMs` passes during a try.
  - **Each try is handed a `signal`** that aborts with the caller's and at `maxWaitMs`. The
    two sign-ins take it as `signal` and pass it to the request; it never reaches the
    variables.
  - `onPlace` is awaited (it may be `async`; a rejection is thrown to the caller, never left
    unhandled) and is not called after the caller's signal has aborted.
  - `newChallenge` is `true` unless the last refusal said `false`.
  - The clock, the sleep, the random number and the timer are `SignInLineSeams`, taken by
    `waitInSignInLineWith`, which the tests import from the module. Neither is exported from
    the package, and `SignInLineOptions` holds none of them.
  - The platform's longest hint is about 33 seconds and `retryWaitMs` stops at 30, so a try
    can come back up to 3 seconds early. The docs say so; do not write "never sooner".
- **The org-token mint is still not wrapped** (the rule above, since 18.17.0). A server reads
  its own request's error with `signInQueueOf` and polls `portal.signInQueue`.
- The line is switched on or off for a whole environment and is off in production as this is
  written: nothing here may assume a place arrives.
- CrowdyCPP and CrowdyPy follow this design with their own spellings.
- Tests: `test/unit/sign-in-line.test.mjs`.

**18.44.1: the schema test and production serve, a dependency, and credentials kept out of
text (2026-12-06, branch `release/18.44.1`).** A patch release with no new call. Three parts:

- **`schema.gql` is the Application API's at v2.100.0** (the API's `test` branch, whose
  `schema.gql` equals `prod`'s: v2.100.0 with its seat-plan arguments described; this file is
  those bytes and a final newline), taken as 18.44.0 took v2.97.0's: `npm run schema:sync:paths --
  --schema <file>`, then `npm run codegen`. Only `schema.gql` and
  `src/generated/graphql-schema.ts` changed: no operation selects a field v2.97.0 lacks, so
  the floor is 18.44.0's. **Why a release for it:** a promotion resyncs `schema.gql` from
  the API on the destination tier, so 18.44.0 would have carried v2.97.0 on `dev` and
  v2.100.0 on `test` and `prod`, and CrowdyCPP's parity gate, which compares its snapshot
  with the pinned CrowdyJS's schema, cannot be green against both. Keep `dev`'s `schema.gql`
  at the schema `test` and `prod` serve when a release is about to be promoted. The
  eighteen root fields v2.98.0 to v2.100.0 added (seat plans, the sign-in line) are not
  wrapped: the sign-in line is the next release's.
- **`dompurify` 3.5.1.** It is a direct dependency only to pin what the Monaco packages
  pull in (`overrides`); nothing in `src` imports it. `npm audit --audit-level=high` is
  clean again.
- **Credentials stay out of text** (`src/credential-text.ts`, internal, not exported; the
  same rules as CrowdyPy's `_scrub.py`, change them together):
  - `bearerHeader(token)` builds every `Authorization` header (`client.ts`,
    `lb-cookie-store.ts`, `bootstrap-rediscover.ts`, `crowdy-dsh/transport.ts`,
    `grid-program/host.ts`). It refuses exactly what `fetch` refuses in a header value (a
    NUL, a line break, a character above U+00FF) with a `CrowdyProtocolError` of
    fixed text and no cause, marked so that `GraphQLClient.noteFailure` leaves the
    unreachable count as it is (`wasNotSent`). **The rule is no wider than `fetch`'s on
    purpose:** a token that travelled before still travels. **And no narrower: `fetch`
    trims the whole value, `Bearer ` and the token, so only the token's END is trimmed
    before the check.** A line break at the token's start is inside the value (the first
    build trimmed both ends and let it through; the security review found it). One test
    holds the check to the real `Headers` over every combination of start, middle and end.
    A new place that builds a Bearer header calls `bearerHeader`.
  - `causeWithout(error, token)` is applied where a `fetch` failure becomes a
    `CrowdyNetworkError`: the cause is kept as it is unless its text holds the token. The
    scrub looks for the token as given and with the white space at its ends trimmed, which
    is how an HTTP client quotes a value. It reads the error's own message only: a cause
    nested in a caller's `fetch` error is kept as it is.
  - `shown(text, token, max)` is the one rule for a text a hub connection got from its
    gateway or its socket (`domains/exec.ts`: `socketFailureText`, the refused upgrade's
    body): every copy of the connect token out, raw and percent-encoded to any depth in
    either case and mixed (`withoutSecret`, a matcher that follows every reading at once
    and builds no `RegExp` from the token), then whatever follows `token=` however it was
    written (`withoutTokenQuery`: the query, entity and JSON-escape forms), then folded and
    cut. **Scrub, then cut**: the refused body is read 4,096 characters past the 500 that
    are shown. A text its SENDER cut (a close reason holds 123 bytes) can end inside the
    token: `withoutSecretStartAtEnd` takes eight or more of the token's first characters
    off the end of a text. A close reason (`closeReason`, for `closedError` and
    `onAccessEnded`) gets the scrubs (`withoutConnectToken`) without the folding, so a
    reason that quotes nothing is byte for byte what the gateway sent.
  - `socketWentElsewhere(socket, asked)` (`no-redirect.ts`) is asked when a hub connection's
    socket opens (`dialOnce`), in graphql-ws's `opened` event, which fires before
    `connection_init` (`realtime.ts`), and when a grid program's socket opens
    (`grid-program/host.ts`): another scheme, host or path in `socket.url` closes the socket
    with nothing sent. **`http:` and `https:` are compared as `ws:` and `wss:`**: a browser's
    socket, Node 24's built-in one and `ws` 8 all rewrite the scheme and report the
    rewritten address with no redirect (run, not read). **The subscription is compared with
    the address graphql-ws was handed (`dialedWsUrl`), never with `wsUrl` as it is when the
    socket opens**, which a re-discovery or a server's word can have moved. A socket with no
    `url` is not judged. The binary relay uses the platform's own `WebSocket` and is not
    checked.
  - Tests: `test/unit/credentials-stay-put.test.mjs` (real `ws` servers that refuse an
    upgrade, close with a reason, and redirect). The pull request lists the mutations that
    each fail it.
  - **The grid-program host** relays a failed request's text into a sandboxed program that
    is never given the grid token: a token that cannot travel is a fixed text there, and
    any other failure's words go without the token.
  - **Not changed:** the binary relay's constructor error is logged as it is (its
    subprotocol is base64url, which no constructor refuses). Control characters other than
    NUL, CR and LF pass `bearerHeader`, as they pass `Headers`. `NODE_DEBUG` prints the
    connect URL, which is Node's: the README says so.

**18.44.0: a game server hears what changed about its players, in two halves (2026-12-02,
branch `feat/fleet-named-refusals-and-notices`; the Minecraft mod's MC-36, MC-37, MC-40,
MC-41, MC-45 and MC-46).** It wraps three server releases, and each part works when its
server is there:

| Part | Needs | On that date |
|---|---|---|
| Named refusals and player notices (the first half, below) | realtime servers v0.52.0 | on no tier |
| `playerChanges`, `orgTokenOperations`, `completeThrough`, `newestCreatedAt`, `calls`, the held-back reads | Application API v2.97.0 | on dev; test and prod run v2.96.0 |
| The held-back fields' values, and `START_FAILED: ` | hub servers on ck-exec 0.28.0 | on dev |

`schema.gql` is the Application API repository's at `dev/v2.97.0` (2cddf757), taken with
`git show dev/v2.97.0:schema.gql` into a file and `npm run schema:sync:paths -- --schema
<file>`, then `npm run codegen`. **The second half is after the first, below: read "The
floor" there before you add a field to an existing document.**

**The first half: named refusals and player notices.** It needs realtime servers v0.52.0
for the two new forms; on an older server nothing changes. The wire is the realtime
servers' contract for v0.52.0 (`WIRE-v0.52.md` in the workspace's `worktrees/mc-next/`): the
only description of the servers this was built from. **Two answers from Michael
(2026-12-02):** the extra bytes of a named refusal and the notices are data out, as every
datagram a session is sent; and CrowdyJS's `sendRefused` stays as built (it never fires for
a three-byte refusal), while CrowdyCPP keeps its sequence guess for three bytes and uses
the name when there is one.

- **The wire** (`src/binary-wire.ts`, `src/fleet-wire.ts`): `ClientCapability.FLEET_NAMED_REFUSAL`
  (16) and `FLEET_PLAYER_NOTICES` (32), `WireMessageType.FLEET_PLAYER_CHANGED` (**61**; 54
  was taken). `parseFleetRefusal` reads a `GENERIC_ERROR_MESSAGE` of **3 or 11 bytes and
  nothing else**: the length says the form, alone and as a bundle member, so the reader
  never asks which server it is on. `parseFleetPlayerChanged` reads 61, **10 bytes exactly
  and a `what` that is not 0**; its envelope and verification are 52's, in the same branch
  of `readMember`. A wrong length is `malformed`: counted, dropped. Two things are stricter
  than what was there: a type 3 of 4 bytes or more used to be read as its first 3 (no
  server sends one), and the reader of 52 still ignores bytes after its tenth where 61's
  does not (CrowdyCPP's reader of 52 is exact too). **`parseNotification` and
  `parsePlayerDatagram` are untouched:** a player's own session is never sent either form,
  and the relay sets neither bit. `FleetInbound` gains `{ kind: 'playerChanged' }`, and a
  named refusal is the `notification` kind with `named: true` and `playerGameTokenId`
  (a string, or `null` for id 0); a 3-byte refusal's message has neither field, so it is
  the object it always was.
- **The fixture every SDK copies:** `test/unit/fixtures/fleet-v0.52-frames.json`. Its
  `capabilities`, `refusals` and `playerChanged` cases are the contract's golden bytes
  (section 7, the client's rows); its `rejected` cases are made from them by the rule each
  states. `fleet-wire-v052.test.mjs` checks every case twice: against bytes written out
  with `node:crypto` (`fleet-frames.mjs`) and against the codecs. The contract's vectors
  for what the Application API sends the realtime servers are left out: they are no
  client's, and the content policy refuses the name of their key. **The Application API's
  fixture generator (`binary-wire-fixtures.json`) needs no new case:** its corpus is a
  player's session through the relay, which is never sent the new forms. The contract's
  capability vectors carry a uuid of 32 bytes `0x30`; `serializeClientCapabilities` writes
  32 zero bytes, as it always has, so the test reproduces the vector with
  `serializeLongSpatial` and holds what the SDK sends to the same layout.
- **`FleetSession` sets both bits unless told not to** (`namedRefusals`, `playerNotices`,
  both default true; `setNamedRefusals`, `setPlayerNotices`). An older server stores
  unknown bits and ignores them. **This is the one line of an existing test that changed:**
  `fleet-session.test.mjs` pinned the flags word of a default session (`1 | 2 | 8`, now
  `1 | 2 | 8 | 16 | 32`).
- **A named refusal** (`dispatchNamedError`). `sentUnder` is now a short list for each of
  the 256 sequence numbers: the last message, which a 3-byte refusal is matched against
  exactly as before (`lastSentUnder`, `previousAt`), and the earlier ones still inside the
  3 seconds a refusal can take (`KEEPALIVE_ANSWER_WAIT_MS`), each with the id in its tail
  (`tailId`). A named refusal is matched by number and id, so what another player sent
  under the number does not matter. **The id of a named refusal is read only when the
  frame verified** (security review, 2026-12-02: anyone who can reach the socket can write
  any id into an 11-byte datagram). An unverified one goes to `dispatchError`, the
  three-byte path, which reads no id: `genericError` gets three arguments, `keepalive` is
  judged by the sequence number, and only `namedRefusalsReceived` says it was 11 bytes.
  **`player` on `genericError` therefore means "the realtime server signed this", and
  `null` is the server's word too. Never pass an unverified id to a handler.** The codec
  (`parseFleetDatagram`) still returns what the frame says, with `verified` beside it, and
  the shared fixture's alone cases say so. Order for one verified frame:
  `genericError(notification, true, keepalive, player)` first; then, **when it named a
  player**, either the not-present report (a heartbeat refused `UNAUTHORIZED` for a
  row the table holds, when every one of that player's messages under the number was a
  heartbeat for one actor and place: `keepaliveRefused(..., named = true)` skips the
  `previousAt` rule) or `sendRefused(FleetSendRefused)`. Id 0 is the session's own
  (`player` null, `ownSendsRefused`) and reports nothing more. A player the table does not
  hold still reaches `sendRefused`, with `carried: false` and `userId: null`
  (`sendRefusalsNotCarried`): CrowdyCPP does the same. **No refusal changes a carry or any
  other state, named or not.** Do not make the session carry again or release on one: a
  carry takes the player from another session, and most causes of `UNAUTHORIZED` are not
  about the carry.
- **The send records are bounded twice** (security review): by time (3 seconds, pruned as
  a number is used again) and by a cap for each number, `sendRecordsPerSequence`: what a
  session whose players all send at the platform's budget can reach in those 3 seconds
  (`maxPlayers` x (1,000 + 500 x 3) / 256, and 4 for the session's own messages; 2,508 for
  256 players). Past it the OLDEST record goes and `sendRecordsDropped` counts it. The
  newest record is never dropped, so the three-byte path is untouched; a named refusal of
  a dropped send still names its player and is not known to be a heartbeat's. If the
  platform's budget changes, change `PLAYER_MESSAGES_PER_SECOND` and
  `PLAYER_MESSAGE_BURST` with it.
- **A 3-byte refusal is handled as 18.43.0 handled it**, with the bits on or off:
  `dispatchError` is the old function, `genericError` is called with three arguments, and
  nothing reaches `sendRefused`. **CrowdyCPP differs here:** its `sendRefused` also fires
  for a 3-byte refusal when the sequence number can only be one player's (its 0.95 guess).
  CrowdyJS never had that and this branch did not add it. Measured once (2026-12-02):
  1,500 random steps for each of 40 seeds, three-byte refusals in every envelope, against
  18.43.0's build and this branch's with the bits on and off: 21,315 handler calls, 19,040
  refusals, 1,023 not-present reports and 555,302 datagrams, all the same.
- **A notice** (`onPlayerChanged`): `playerChanged({ playerGameTokenId, userId, what: {
  groups, contacts, comm, appState, raw } })`. `playerGameTokenId` is the row's id (the new
  one while a carry with `replaces` waits and the server still names the old), `userId`
  is null until a carry's answer named it, and `raw` keeps the bits this build does not
  know. A notice for an id the table does not hold is counted (`playerNoticesIgnored`) and
  not delivered. **The session reads nothing again and makes no Application API call:** it
  never has, and the game server decides. No de-duplication here either: the server sends
  at most one a second for a player, and the same change can be two notices.
- **Names.** New public names say "heartbeat" (`FleetSendRefused.heartbeat`); the older
  ones (`keepalive`, `keepalivesRefused`, `KEEPALIVE_ANSWER_WAIT_MS`) stay, because callers
  hold them.
- **Tests:** `test/unit/fleet-wire-v052.test.mjs` (the fixture, both forms of a refusal,
  61 in each envelope against 52 case for case, every wrong length) and
  `test/unit/fleet-named-refusals-and-notices.test.mjs` (the bits and their switches, a
  busy session, a refusal for a player not carried, an unverified one, id 0, an older
  server, a notice for a player not carried, unknown `what` bits, order inside one bundle).
  No live suite was run: v0.52.0 was on no tier. The fleet live suite's step 8 (a message
  for a player the session does not carry) now asserts the name when the refusal is 11
  bytes and notes which form it was; **that branch of the step has never run.** It has no
  step for a notice yet: add one when a tier has v0.52.0 (change a carried player's
  contacts through the Application API and wait for `playerChanged`).
- **CrowdyCPP and CrowdyPy mirror:** the two bits and their defaults and switches; type 61;
  the 3-or-11 rule and the 10-byte rule; the fixture file, byte for byte; `sendRefused` by
  name (CrowdyCPP's already exists and gains the named path); the fourth piece of
  `genericError`, for a verified refusal only; the not-present report without the sequence
  rule for a named refusal; `playerChanged`; the seven counters; a bound on what is kept
  for each sequence number.

**The second half: what Application API v2.97.0 and ck-exec 0.28.0 add.**

- **`fleetSessions.playerChanges({ appId, userIds, since? })`** wraps `playerChanges`
  (MC-37, the read): an org token with `fleet:session`, or an admin's session with
  `manage_players`, so it uses `assertOrganizationServerForOrgToken` as `list` and `close`
  do. More than 1,000 ids is refused locally with the count and no id
  (`PLAYER_CHANGES_MAX_USER_IDS`, as `MANAGED_PLAYERS_DELETE_MAX`). `since` is written only
  when given. It is a game server's run-time call and it is new: against v2.96.0 it fails
  (HTTP 400), and its doc says to keep the periodic re-read there.
- **`fleetSessions.readPlayer({ appId, token, what? })`** is the helper the mod asked for:
  `myTeams`, `myChannels`, `myContacts`, `myBlocks`, `userAppState` and, with `comm: true`,
  `myCommSettings`, as ONE document (`FleetPlayerRead.graphql`, each field behind
  `@include`), sent with the PLAYER's token. `what` has the notice's names (`groups`,
  `contacts`, `comm`, `appState`), so `playerChanged`'s `what` is passed as it is; only a
  key that is `true` reads. Its selections are copies of the single documents', and a test
  holds them equal: **change `MyTeams.graphql` and this one together.** It raises no floor.
- **`GraphQLRequestOptions.bearer`** is how that request carries another token: the
  transport sends it in place of the client's own, for that request alone, and the session
  is untouched (`bearer()` still answers the client's). It is not a second way to sign in:
  nothing is stored. A token given where a player's belongs is described in the error and
  never shown (the 18.40.1 rule). The first design was a second client for each player;
  one option on a request is smaller and shares the endpoint, the cookie and the
  re-discovery.
- **The floor, and the one rule that came out of it (Michael, 2026-12-02): a call a game or
  a game server makes at run time must not break against the tier's older API for a field
  it may not need. Developer tooling may simply need the new API.** A GraphQL server
  validates the whole document first, so one unknown field refuses the request: **HTTP 400**
  with `GRAPHQL_VALIDATION_FAILED` and `Cannot query field "x" on type "T".` in the body,
  which the transport throws as `CrowdyHttpError` (measured with the Apollo Server the API
  pins over the schema of `dev/v2.96.0`). Seven documents name something of v2.97.0, and a
  test holds the list exact by validating every document against a v2.96.0 schema
  (`application-api-v2-97.test.mjs`, "what needs Application API v2.97.0"):

  | Call | Kind | Decision |
  |---|---|---|
  | `voxels.listByDistance` (`completeThrough`) | run time (games, `ChunkStore.catchUp`) | selected by default, **with a fallback** |
  | `fleetSessions.playerChanges` | run time, new | needs v2.97.0 |
  | `usage.orgTokenOperations` | tooling, new | needs v2.97.0 |
  | `voxels.count` (`newestCreatedAt`) | tooling | needs v2.97.0 |
  | `usage.appGraphqlOperations` (`calls`, `to`) | tooling | needs v2.97.0 |
  | `exec.instances` (filter, new fields) | tooling | needs v2.97.0 |
  | `exec.status` (`heldBack`) | tooling | needs v2.97.0 |

  `exec.activateVersion` and `exec.setEnabled` share `ExecAppStatusFields`, so `heldBack`
  is selected in the `ExecAppStatus` query alone and not in the fragment: a rollback and
  the kill switch keep their floor. `appSummary`'s rows do not select `calls` for the same
  reason.
- **The fallback** (`src/schema-floor.ts`, internal, not exported): `listByDistance` asks
  with the field; on a refusal that is ONLY `Cannot query field "completeThrough" on type
  "VoxelUpdatesByDistanceResponse".` (every entry, with the validation code; a 400's JSON
  body or a 200's errors) it asks again once without the field and asks without it for the
  rest of that `VoxelsAPI`'s life. `completeThrough` is then `null`, never absent
  (`VoxelUpdatesByDistance`). The older document is the generated one with the field taken
  out (`withoutField`), so the operation keeps its name in the usage counts. An API rolled
  back behind a running client is followed too. **It does not ask again later:** a game
  server that outlives an API upgrade gets `completeThrough` after a restart. That is the
  simple form; a timed re-probe is the next step if it matters. Use `schema-floor.ts`
  for the next field a run-time call gains, and add the document to the test's list.
- **Stored edits.** The `since` rule in the README and the doc comment is the schema's:
  read once without `since`, then pass `completeThrough`, no margin; every page of one read
  with the same `since`, keeping the first page's. `ChunkStore.catchUp` still passes its
  own time (30 s before the connection dropped) and was left alone. **`PLATFORM_BUSY` on a
  voxel write** (`updateVoxel`, `updateChunk`, an applied rollback) arrives as
  `extensions.code` with `httpStatus: 503` and `retryAfterMs`, no `blame`: `platformBusyOf`
  read it already, and `ChunkStore`'s write-back already retries it
  (`refusedBeforeRunning`). No code changed for it; the docs and a test say so.
- **Calls by operation (MC-40).** `usage.orgTokenOperations(orgId, { from, to?,
  orgTokenId?, appId?, perMinute? })` (a person's session, `view_usage`; an org admin's
  call, so it passes `sdk-audience.test.mjs`), and `appGraphqlOperations` gained a fifth
  positional argument, `to`, and `calls` on each row.
- **Hubs that cannot start (MC-45, MC-46).** `exec.instances(appId, { heldBack?,
  nodeType?, key? })`, the new `ExecInstance` fields, `exec.status().heldBack`
  (`ExecHeldBack`; `ExecAppStatus.heldBack` is optional in the type because the mutations'
  answers lack it). **`CrowdyExecError.startFailed`** is true for status `Unavailable` with
  a message that STARTS `START_FAILED: ` (`EXEC_START_FAILED`), and for nothing else.
  `retryable` was left true, as for every `Unavailable`. **What retried an `Unavailable`:**
  `KitRuntime.call` sent a call that carries an action id again after one, within
  100 to 400 ms, up to `retries` times: it no longer does for `startFailed`.
  `ExecConnection.replyTo` sends a frame again only when NO reply came (a thrown
  `Unavailable`: the connection closed, could not be opened or sent on) or after `Moved`; a
  reply with status `Unavailable` was never sent again there, and the check for
  `startFailed` in its `catch` cannot fire today (no thrown error carries the code). The
  reconnect loop, the mirrors' resyncs and `ExecClientHalves` retry on their own clocks and
  never on a reply's status. Not covered: a hub's own coded refusal `kit:unavailable`
  (another hub did not answer it), which the kit still sends again with an action id.
  **ck-exec's shared fixture did not change:** `exec-client-frames.json` is byte for byte
  ck-exec's `dev` (703cfbd, `dev/v0.28.0`), which has no `START_FAILED` case, so the cases
  are this repository's own (`exec-start-failed.test.mjs`).
- **Two findings from CrowdyPy's security review, checked here.** (a) **Logging a client
  printed its Bearer token:** `console.log(client)`, `JSON.stringify(client)` and the same
  for every sub-client reached `SessionStore.token`, an org token on a game server among
  them. No answer has a `toJSON` (they are plain objects), and `FleetSession`'s showed no
  token, so the documented hooks were clean; the client was not. `SessionStore` now holds
  the token in a `#private` field with a `toJSON` and an inspect hook that say only
  `hasToken` (also hiding a caller's `TokenStore`), and `BinaryRelayTransport` (the token's
  bytes in its signing context, the token in its subprotocol) and `ExecConnection` (the
  connect token) have the same two hooks. **A class that holds a token gets both hooks.**
  (b) **The transport followed redirects:** it passed no redirect mode, so the `fetch` in
  use decided. Measured on Node 20 and 24: the platform's `fetch` follows a 307 or 308 to
  another origin without `Authorization` and `Cookie` but WITH the POST body (a password at
  sign-in), keeps the token on a same-origin redirect, and reads the answer as the API's;
  a caller's own `fetch` may keep the token. Every request that carries a token now sends
  `redirect: 'manual'` and refuses a redirect answer (`src/no-redirect.ts`: the GraphQL
  transport, the re-discovery probe, the sticky-cookie request, a grid program's host, the
  model catalog). A caller's `fetch` must honour it or not follow redirects off the origin
  (`GraphQLClientConfig.fetch`'s doc, the README). `src/session.ts` is a code owner's
  file: the pull request carries the security review.
- **Tests:** `application-api-v2-97.test.mjs` (every wrapper, one HTTP request for
  `readPlayer`, the fallback against the measured 400 body, the floor list),
  `exec-start-failed.test.mjs`, `token-safety.test.mjs` (logging, and redirects against two
  local HTTP servers). `client-surface.test.mjs` lists the new methods. One existing
  assertion moved with the release: `stored-edits.test.mjs` pinned the count's selection.
  **No live suite was run** (the rules of this work touched no tier): nothing live has
  exercised `playerChanges`, `readPlayer`, `completeThrough` or a `START_FAILED` reply.
- **CrowdyCPP and CrowdyPy mirror from this half:** `playerChanges` with its limit and
  guard; the one-request read with the player's token; `completeThrough` with the fallback
  for a run-time read and `null` when absent; `newestCreatedAt`; `orgTokenOperations`, `to`
  and `calls`; the instances filter, the new fields and `heldBack`; `startFailed` (the
  prefix at the start, status `Unavailable`) and no resend for it; the same floor table;
  no redirect followed with the bearer; no token in a logged client.
- **The security review of the whole branch (2026-12-02, at b8916d4)** found no critical,
  high or medium issue, and two lows, both fixed after it: an unverified 11-byte refusal
  passed its id to `genericError`, and the send records were pruned by time alone (the two
  bullets of the first half that say "security review"). Recorded and not changed: an
  answer such as `AppTokenResponse` is plain data, so logging a whole answer logs its
  token and pass; a caller's own `fetch` that follows redirects would carry the bearer.
- **To publish:** the pull request onto `dev` (opened 2026-12-02, with the review in its
  body) is merged by its owner, and the merge commit tagged `dev/v18.44.0`. Application
  API v2.97.0 is on dev, so the tag can follow the merge.
  **Test and prod: after their Application API is v2.97.0** for the four developer calls
  (Studio has its own documents and is not affected); the run-time calls work on v2.96.0.

**18.43.0: the player pass (2026-12-02, branch `feat/player-pass`; the Minecraft mod's
MC-35).** An organization's game server makes hub calls for the players it names (call-as),
and nothing checked the player. An app can now require the player's pass: the Application
API's signed statement that the player is signed in to the app. The contract between the
repositories is `SPEC-2026-12-02-player-pass.md` in the workspace's project records (its section 8 is the
wire and schema as built); cks-game-api's `docs/PLAYER-PASS.md` is the API's record. It
needs Application API v2.96.0 for the fields it selects, and hub servers on ck-exec 0.27.0
for `vouch`. `schema.gql` is cks-game-api's `dev/v2.96.0` (79cb03a7), synced from
`origin/dev` through a file with `schema:sync:paths`.

- **`playerPass` on every app-token answer** (`APP_TOKEN_FIELDS` in `src/domains/portal.ts`,
  a code owner's file: the pull request carries the security review). **The floor rises as
  it did for `userId` in 18.41.0:** `mintAppToken`, `exchangeCode`, `refresh` (both forms),
  `exchangeManagedPlayerAssertion` and `signInWithMinecraft` needed v2.90.0 and need
  v2.96.0. Nothing selects it conditionally. `AppTokenResponse.playerPass` is optional in
  the type (`string | null | undefined`): `adoptAppToken` takes an answer a server's own
  query selected, which may not carry it.
- **`portal.playerPass()`** wraps the query (`{ pass, expiresAt }`, `PlayerPass`). It
  stores nothing and tells the token listener nothing. **The SDK does not look at the
  bearer:** the API refuses a session `APP_TOKEN_REQUIRED` (`appTokenRequiredOf`,
  `APP_TOKEN_REQUIRED_CODE`) and an org token `ORG_TOKEN_NOT_ALLOWED`. No
  `assertOrganizationServer`: the bearer is a player's app token, and a server holding one
  is the caller this is for.
- **`ExecConnection.vouch(player, pass, { timeoutMs? })`** sends client frame `0x06`
  (`rid:u32 player:u64 pass:str16`, nothing after the pass) and resolves `ExecVouchResult`:
  `{ ok: true }`, or `{ ok: false, error }` for any reply that is not `Ok`, where `error`
  is the `CrowdyExecError` a call would have thrown. It throws only when no reply came, on
  a connection that is not a server's (`Denied`, nothing sent, as `callAs`), and for
  arguments that cannot be sent. **The SDK never vouches by itself, on connect, on
  reconnect or on `passRequired`:** a host before ck-exec 0.27.0 ends a session that is
  sent a frame it does not know, and the SDK cannot tell which host it is on. A test fails
  if a reconnect sends a `0x06` the caller did not ask for. **Do not add an automatic
  vouch** without a way to know the host's version. Passes belong to the connection, so the
  server vouches again in `onReconnect` and after each token refresh; the method's doc
  says so. `replyTo` is the retry `callFrame` had (once after a closed connection or
  `Moved`), now shared by both.
- **A pass is never shown.** `execPass` refuses a value that is not a non-empty string of
  at most `EXEC_PASS_MAX_BYTES` (2,048, counted as UTF-8 bytes: a host does not read a
  longer one and ends the session) with a message that says the kind or the length, the
  18.40.1 rule. `AppTokenResponse` is a plain object, as before: the caller keeps it out
  of its logs, like the token beside it.
- **The two refusals are fields of `CrowdyExecError`,** beside `rateLimited`:
  `passRequired` and `passInvalid`, true for status `Denied` with a message that starts
  `PASS_REQUIRED: ` or `PASS_INVALID: ` (`EXEC_PASS_REQUIRED`, `EXEC_PASS_INVALID`). The
  code before the colon is matched and the sentence after it is not (ck-exec has two
  wordings of the first). `callAs` and `callAsRaw` throw the first; `vouch` resolves with
  the second.
- **`exec.callAsPolicy(appId)` and `exec.setCallAsPolicy({ appId, requiresPass })`** wrap
  `execCallAsPolicy` and `setExecCallAsPolicy` (`ExecCallAsPolicy`). A person's session
  with `manage_apps`; neither description trips `sdk-audience.test.mjs` ("super-admins
  bypass" is a bypass, as on the fields already wrapped). The API's refusals pass through:
  `NOT_FOUND` (no hubs deployed), `FEATURE_DISABLED` (`requiresPass: true` where the hub
  servers do not check passes yet).
- **The frame fixture** `test/unit/fixtures/exec-client-frames.json` is ck-exec's
  `crates/ckx-proto/tests/client-frames.json` at `feat/player-pass` (f117090), byte for
  byte: two `vouch` client frames and three replies more than 0.25.0's.
  `exec-frames.test.mjs` encodes and decodes every case, and `player-pass.test.mjs` sends
  the vouch cases through a connection and answers with the reply cases. **Take the file
  again from ck-exec's `dev` once its pull request merges, and expect no change.**
- **Not in this release, and the README says so:** a sign-out, or access that is taken
  away, does not end a pass before its expiry (30 minutes at most).
- **Tests:** `test/unit/player-pass.test.mjs`. No live suite was run: nothing live has
  exercised `vouch`, since ck-exec 0.27.0 and Application API v2.96.0 were on no tier when
  this was built. The fleet live suite (`test/e2e/fleet-sessions.test.mjs`) has no vouch
  step yet.
- **To publish:** open the pull request into `dev` with the security review in its body
  (`src/domains/portal.ts` changed), merge it, and tag the merge commit `dev/v18.43.0`
  once Application API v2.96.0 is on the dev tier: against v2.95.1 every sign-in and
  refresh of this release fails on the selection. Test and prod follow their Application
  API with `promote.mjs`. CrowdyCPP and CrowdyPy carry the same calls.

**18.42.0: the open fleet sessions listed, recorded voxel edits counted and removed, a lost
refresh sent again, a request path that re-discovers, and the address a refresh answers
(2026-12-01, branch `feat/fleet-session-list-and-stored-edits`).** It wraps what Application
API v2.95.0 adds and needs v2.95.0 for the fields it selects (the floor rose: below); using
the address a refresh answers is a rule made for v2.95.1. `schema.gql` is cks-game-api's at
`dev/v2.95.1` (74d169b0, on dev since 2026-12-01): synced from `origin/dev` with
`git -C ../cks-game-api show origin/dev:schema.gql` into a file and
`npm run schema:sync:paths -- --schema <file>`, because that checkout sat on a feature
branch; it changed nothing against the copy taken from `feat/refresh-stays-put` (d28a6178).
The sync also brought the descriptions and `newOrganizationGraceDays` of v2.91.0's card
requirement, which the SDK selects nowhere.

- **`fleetSessions.list(orgId, { appId? })`** wraps `fleetSessions`: the organization's open
  sessions as `FleetSessionListing` (`gameTokenId`, `appId`, `orgTokenId`, `maxPlayers`,
  `openedAt`, `refreshedAt`, `expiresAt`; the schema's `FleetSessionInfo` has no token to
  select, and a test fails if it gains one unselected or the document misses a field).
  Positional `orgId` and an options object, as `managedPlayers.list` takes them.
- **`fleetSessions.close` has two callers now, and so has `list`:** the org token (a server's)
  and an organization admin's session with `manage_players` (which Studio, a page, holds).
  `assertOrganizationServer` refused both calls in a page whatever the bearer, which would
  have kept an admin's page from them. `assertOrganizationServerForOrgToken(what, bearer)`
  (`src/server-only.ts`) refuses only when the bearer is an org token (`cko_`) and the
  runtime is not a server's; with a session, or no token, the request goes and the
  Application API decides. **The bearer is read from the transport that sends the request:**
  `GraphQLClient.bearer()` returns its session's token, the one `attempt` puts on the
  request, and `FleetSessionsAPI` asks it. The branch's first build took a reader as a
  second constructor argument, and the security review found a hand-built instance could
  give one that disagreed with the transport and so send an org token from a page
  (medium); there is no such argument now. A transport that has no `bearer()` (a stub, a
  transport of the caller's own) could not say, and both calls then assert a server.
  **`open` and `refresh` take an org token and nothing else: they keep
  `assertOrganizationServer`.** A new call that takes an org token only uses
  `assertOrganizationServer`; one that also takes a session uses the other. The operator's
  path of both fields (a Crowded Kingdoms operator may list and close) is the API's and is
  not described in the SDK; neither description trips `sdk-audience.test.mjs`.
- **`managedPlayers.settings` selects `fleetSessionsOpen`, and that is where the floor rose:**
  v2.89.0 before, v2.95.0 now (the README's compatibility row and MIGRATION.md say so). Every
  other existing call keeps 18.41.0's floor (v2.90.0); the new calls need v2.95.0 by
  existing. The API resolves the field only when it is asked for (one routed count for each
  app of the organization), so the settings read costs that much more.
- **`voxels.count(selection)`, `voxels.delete(input)`, `voxels.deleteUntilComplete(input,
  { maxCalls? })`** wrap `voxelUpdateCount` and `deleteVoxelUpdates`. The names follow the
  file (`rollback` is `rollbackVoxelUpdates`, `listByDistance` is
  `listVoxelUpdatesByDistance`). **`delete` passes `dryRun` through and writes none of its
  own:** the API's default is a dry run, and nothing in the SDK may turn a call into a
  removal the caller did not write (`stored-edits.test.mjs` reads the body for the key). It
  adds no `everything` either: the API refuses a removal with no selection.
  `deleteUntilComplete` calls `delete` with the same input until `complete` or `maxCalls`
  (`VOXEL_UPDATES_DELETE_MAX_CALLS`, 40), sums `edits` as BigInt and `chunks` as a plain sum
  (a chunk two calls removed from is counted twice, and the JSDoc says so), and throws a
  failed call's error. It copies its input once, before the first call, and freezes the
  copy (the security review, low: a caller that changed `dryRun` on its own object while
  the loop ran would have turned a preview into a removal). Both fields take `manage_apps` with an app token, on the game plane,
  as `rollback` does. `listByDistance`'s JSDoc carries the schema's new words on `since`
  (the newest `createdAt` less a few seconds; a removed or replaced edit is not reported).
- **`portal.refresh` sends a refresh again when no answer came, and it is the one mutation the
  SDK sends again.** The 18.39.1 rule ("mutations are never read again") stood because a
  mutation's effect may have happened, and for `refreshAppToken` it was worse: until v2.95.0
  the API ended the old token the moment the new one existed, so a resend was refused and
  the player signed in again. From v2.95.0 the old token lives one more minute (or to its
  own expiry) and a refresh with it answers the same new token, so a resend with the token
  still held is safe. `gotNoAnswer` (`src/dropped-read.ts`, not exported from the package)
  is the rule: `CrowdyNetworkError`, `CrowdyTimeoutError`, or a 502, 503 or 504 whose body
  carries no GraphQL errors. It is narrower than `isDroppedRead` on purpose: `PLATFORM_BUSY`,
  429 and a 500 are answers here. Two resends at most, 0.5 s and 2 s after the failures
  (`APP_TOKEN_REFRESH_RESEND_WAITS_MS`), then the last failure is thrown. Not sent again
  when the session's token changed during the wait (a sign-out or another sign-in: the
  resend would refresh a token the call was never about). A refusal of the resend is thrown
  as it is: past the minute that is `UNAUTHENTICATED`, which tells the game to sign in
  again. Nothing is stored until an answer arrives, so the caller's own later `refresh()`
  still carries the old token. **Every send of one refresh goes to one endpoint** (the
  security review, low): `refresh` reads `api.getEndpoint()` once and names it on each send
  (`GraphQLRequestOptions.endpoint`), so a resend, which carries the old token, goes where
  the first send went whatever moved the client meanwhile. A `WRONG_DATACENTER` refusal is
  still followed once inside a send; a resend after that goes to the first address again
  and is refused the same way, which is the refusal the caller then gets (two datacenters
  and a lost answer at once: left as it is). `refreshGameplayToken` calls `portal.refresh` and so gets
  it. **`FleetSession` refreshes no player's token** (it never calls the API): a game server
  does that with a client of its own for each player, or its own HTTP client, and the
  README tells it to send a lost refresh again. `src/domains/portal.ts` is a code owner's
  file: **the pull request needs the `security-review` subagent's findings in its body.**
  Tests: `test/unit/refresh-lost-answer.test.mjs`.
- **Three reports from the Minecraft mod against CrowdyCPP 0.95.0, checked here.**
  - *A second path asking for a realtime server again right after `PLATFORM_BUSY` (MC-31).*
    Not here. `serverStatus.serverWithLeastClients()` is one request and the SDK never
    repeats it, except the one `WRONG_DATACENTER` retry every request has, at the endpoint
    the refusal names. Re-discovery asks `gameClientBootstrap`, never for a realtime server,
    and `FleetSession` calls nothing. The wait is the caller's: `retryWaitMs(platformBusyOf(
    err).retryAfterMs)`. The method's JSDoc and the README say so now.
  - *A client that only makes requests does not re-discover (MC-42).* The gap was here,
    and it is closed: the next bullet.
  - *A new connection for each call (MC-44).* Not here. Every request goes through the
    global `fetch` (or the `fetch` the caller configured), which keeps its own connection
    pool in Node and in a browser; the SDK makes no agent, dispatcher or socket of its own
    for HTTP.
- **The request path re-discovers (MC-42), CrowdyCPP 0.96.0's design.**
  - **The count.** `GraphQLClient` (`src/client.ts`) counts requests in a row that got no
    answer from the endpoint in use and tells `setUnreachableHandler(afterFailures,
    handler)` at the count. **No answer is `gotNoAnswer`, the refresh resend's rule:** a
    network failure, a timeout, or a 502, 503 or 504 with no GraphQL errors. CrowdyCPP
    0.96.0 counts network failures and timeouts only and CrowdyPy's branch counts the
    gateway statuses too; this SDK took CrowdyPy's, so that one rule serves both places
    (the operator aligns the other two). Any other outcome starts the count again; the
    caller's own abort and a request sent to an endpoint the client has since left count
    for nothing; `setEndpoint` starts it again. The request that reaches the count awaits
    the handler and then rejects as it would have: nothing is sent again. While the
    handler runs no failure is counted, so requests failing together ask once. There is
    no REST path through the client's endpoint to count (the Studio agent's model endpoint
    has its own base and its own `fetch`).
  - **The handler** is `CrowdyClient`'s, set only when the client can re-discover
    (`realtime.discoveryUrl` or `realtime.rediscover`) and
    `realtime.rediscoverAfterFailures` (3) is 1 or more: 0 switches the requests' count
    off and leaves the realtime connection's as it was.
  - **The app** is `activeAppId()`: the realtime subscription's (`RealtimeClient.appId()`),
    else the last app token the client stored (`PortalAPI`'s listener, its fifth
    constructor argument, told by `exchangeCode`, `refresh`, `adoptAppToken`,
    `exchangeManagedPlayerAssertion` and `signInWithMinecraft`), else `config.appId`.
    **Not `mintAppToken`:** an identity client mints for many apps and plays none. A client
    that knows no app warns once (`warnedNoAppId`) and stays.
  - **One decision for every trigger** (`decideRediscovery`): the request path, the public
    `rediscoverEndpoint({ appId?, unreachable? })` and the realtime connection's own
    triggers (the wrapper `CrowdyClient` gives `SubscriptionManager`). It remembers what
    could not be reached (`UnreachableAddresses`, `src/unreachable-addresses.ts`: 8
    addresses, 5 minutes, keyed by `addressKey`, host and non-default port), counts the
    address in use as one of them for the request path and the public call (not for the
    realtime triggers: a draining instance still answers), asks once at a time (`ask`
    shares an answer in flight), and then: an answer that names a reachable other address
    is followed; one that names the address in use is no move; one that names a remembered
    address sends the client to `discoveryUrl` itself; with no way out it logs "nowhere
    else". The default question forgets `discoveryUrl` when it is answered.
  - **The move** drops the balancer's affinity cookie (it names the instance the client
    leaves), sets the GraphQL endpoint and calls `realtime.moveToDatacenter` with
    `reopen: true`, so a live GraphQL subscription follows at once: its sends go over HTTP
    to the instance the requests are on.
  - **The shared origin's answer is followed by the one rule** (`whyNotFollow`, below), on
    the request path and, new, on the realtime connection's re-discovery through
    `discoveryUrl`, which followed any answer before. A caller's own `realtime.rediscover`
    is the caller's word and is not asked about. The fall back to `discoveryUrl` is asked
    about too.
  - **The question ends:** `createBootstrapRediscover` aborts after
    `REDISCOVER_PROBE_TIMEOUT_MS` (10 s, or the client's `timeout` when shorter) and goes
    through `config.fetch`. Before, it had no timeout and used the global `fetch` whatever
    the client was given.
  - Tests: `test/unit/request-path-rediscovery.test.mjs`.
- **The client uses the address a refresh answers (Application API v2.95.1).** From v2.95.1
  a refresh is answered with the instance that answered it while that instance stays in
  service, so the answer's `applicationApiUrl` differs from the endpoint in use only when
  the instance is leaving or the client came through the shared origin. `APP_TOKEN_FIELDS`
  already selected `applicationApiUrl` and `applicationApiWsUrl` (and the deprecated
  `gameApi*` as aliases of them), on both refresh documents. `CrowdyClient.onAppToken`
  (the portal listener, called before the token is stored) compares by `addressKey` and
  then:
  - **Requests and the realtime connection move together or not at all.** A
    GraphQL-transport session's sends go over HTTP to the instance its subscription is on
    (the UDP proxy session is that instance's); a relay that falls back opens that
    subscription where the realtime URL points; and the realtime client's "already there"
    checks compare one URL. So requests on one instance and a live connection on another
    do break what the SDK assumes, and the rule is the simple one:
    `RealtimeClient.followEndpoint(wsUrl)` takes the address only while no connection is
    wanted (`desired` false), dropping a closed relay object so the next open builds one
    there, and when it answers false the requests stay too.
  - **A live connection is moved by the instance's own word** (`SERVER_DRAINING`, a relay's
    reconnect directive), as before, which brings the requests along. A token change
    already reopens a live connection where it was; the refresh adds no close of its own.
  - **`refreshGameplayToken` on the binary relay follows the answer:** it closes the relay
    before the refresh (`udp.disconnect`), so nothing is wanted when the answer comes, and
    `udp.connect` opens the relay at the new address. On the GraphQL transport the
    subscription stays wanted through the rotation, so nothing moves.
  - **Not followed:** an address in `UnreachableAddresses`, one that fails `whyNotFollow`
    (the requests' address or the WebSocket's), an empty one, and anything when
    `followRefreshAddress: false` (for a page whose content
    policy names only the shared origin: without it such a page would be moved to an
    address it may not call, fail three requests, and come back through re-discovery, at
    every refresh).
  - **No version check.** Before v2.95.1 a refresh names another instance in service most
    of the time, so a request-only client changes instance at each refresh; each serves
    the app. The API's own note says an SDK that followed the old answers would have
    gathered request-only clients on the instance with the fewest clients: ship this to a
    tier after its v2.95.1.
  - Tests: `test/unit/refresh-address.test.mjs`.
- **One rule for every address a server names: `whyNotFollow(current, candidate)` in
  `src/estate.ts`** (the second security review, 2026-12-01: one medium, two lows).
  `mayFollow(current, candidate)` is `whyNotFollow(...) === null`, and `isSameEstate` lives
  there now (`binary-relay.ts` re-exports it, and `exec.ts` still imports it from there).
  None of the three is exported from the package. The rule, in order: both are absolute
  URLs; the candidate is `http`, `https`, `ws` or `wss`; **the estate rule**
  (`isSameEstate`); **the IP rule**, inside `isSameEstate` (when either host is an IPv4
  literal or a bracketed IPv6 one the hosts must be equal: `203.0.113.1` and
  `192.168.113.1` shared the "site" `113.1`); **the scheme rule** (from `https` or `wss`
  only to `https` or `wss`; `http` to `http` stays allowed for local development, and an
  upgrade is always allowed). The answer is a phrase for the log that names no URL.
  **Every path that follows a server-named address asks it, for the requests' address and
  the WebSocket's:**
  - `WRONG_DATACENTER` over HTTP, in `GraphQLClient.query` before the handler is called, so
    a bare client with a handler of its own is covered: not followed, **no retry, the
    refusal thrown as it is**, one warning for each client (`warnedMoveNotFollowed`).
    Judged against the endpoint the refused request was sent to. Until this, a refusal
    moved requests and the WebSocket wherever its `extensions` said (the medium).
  - `WRONG_DATACENTER` on the websocket (a subscription's errors and a websocket
    mutation's), in `RealtimeClient.applyDatacenterRedirect`: it answers false, so the
    refusal is reported as the failure it is; one warning.
  - The relay's reconnect directive (`handleReconnectDirective`): both of its addresses.
    Before, only the WebSocket address was checked and `onEndpointMove` took the requests
    to the HTTP one unchecked.
  - The shared origin's re-discovery answer and the fall back to `discoveryUrl`
    (`decideRediscovery`), and a refresh's address (`onAppToken`).
  **Not asked about:** what the caller's own code names (a `realtime.rediscover` callback,
  `setEndpoint`). **A new path that moves
  a client on a server's word calls `whyNotFollow` first; do not compare hosts by hand.**
  `exec.ts`'s `execGatewayRefusal` has its own, stricter check for the gateway that
  carries a connect token in its URL, and was left as it is. Tests:
  `test/unit/may-follow.test.mjs` (the rule, then each path refusing by it);
  `reconnect-directive.test.mjs` still holds the look-alike cases.
- **Public copy.** The new README and MIGRATION text prints no number Crowded Kingdoms can
  set for an organization: the fleet section's "at most 512 sessions, 256 players" became
  "`managedPlayers.settings` reports the numbers", and the two JSDoc lines that printed 512
  went the same way. **The README still says "keepalive" in the fleet sections written for
  18.41.0** (the heading "A refused keepalive is reported once" and its text, and
  MIGRATION.md's 18.41.0 point 6): the docs rule is "heartbeat", the API names
  (`keepalivesRefused`, `genericError`'s `keepalive`) stay, and the prose is a sweep of its
  own with a heading anchor that MIGRATION.md links to.
- **Tests:** `test/unit/fleet-sessions-api.test.mjs` (the list, an admin's close, a page with
  a session and with an org token, the guard on the transport's bearer,
  `fleetSessionsOpen`), `test/unit/stored-edits.test.mjs`,
  `test/unit/refresh-lost-answer.test.mjs`, `test/unit/request-path-rediscovery.test.mjs`,
  `test/unit/refresh-address.test.mjs`, `test/unit/may-follow.test.mjs`;
  `org-token-server-only.test.mjs` and
  `client-surface.test.mjs` name the new calls. A stub that stands in for the transport of
  `PortalAPI` needs `getEndpoint` and its session `getToken` (two older tests gained them).
  **`media-speakers.test.mjs` failed now and then under load** (reproduced on purpose: 1 run
  in 120, then 2 in 300 for its other case): two speaker frames are signed at the same
  time and either reaches the socket first, and both cases waited a fixed 20 ms for the
  signing. The test now compares the two kinds in one order and waits for the frames; 300
  loaded runs passed. The relay was not changed: the order of the two frames means nothing
  on the wire. No live suite was run: the fleet live suite
  (`test/e2e/fleet-sessions.test.mjs`) has no step for the list or an admin's close yet,
  and nothing live has exercised the request path's re-discovery or a refresh's address.
- **To publish:** open the pull request into `dev` with the security reviews in its body
  (2026-12-01: the first found one medium and two lows, the second confirmed those fixes
  and found one medium and two lows of its own, all fixed above; `src/estate.ts`,
  `src/client.ts`, `src/realtime.ts`, `src/binary-relay.ts` and `src/crowdy-client.ts`
  changed after the second), merge it, and tag the merge commit `dev/v18.42.0` (`18.42.0-dev.1`
  on `@dev`) once Application API v2.95.1 is on the dev tier (v2.95.0 is the floor of the
  selected fields; the refresh's address is meant for v2.95.1); test and prod follow their
  Application API with `promote.mjs` and their own tags. CrowdyCPP and CrowdyPy carry the
  same calls: keep the cases the same when one side changes.

**18.41.0: a player's client checks what it receives; Application API v2.90.0; a refused
keepalive (2026-11-27, #367 and the release pass on `release/18.41.0`).** It needs Application
API v2.90.0 (every app-token answer selects `userId`), and realtime servers v0.51.0 for the
not-present reports. First what #367 built, then what the release pass added.

- **A player's own realtime client checks what it receives (OI-2026-11-26-005).** CrowdyJS
  receives a player's notifications by two paths, and there is no Node UDP path for a player
  (`FleetSession` is the only UDP socket).
  - **The binary relay** (`BinaryRelayTransport`, `/realtime`): the Application API forwards
    each datagram its UDP socket received, verbatim, so only the HMAC shows the realtime
    server made a frame for this session. The transport reads every datagram with
    `parsePlayerDatagram` (`src/binary-wire.ts`, exported) and the session's own context (the
    app token and the `gameTokenId` of `ready`), one at a time in arrival order
    (`inbound`, as `FleetSession` does; `settled()` waits for it). **Dropped:** a
    `MESSAGE_BUNDLE_SIGNED` whose HMAC fails, whole (`hmacFailures`); a long-spatial
    notification whose own HMAC fails (`hmacFailures`); a long-spatial notification with
    `containsAuth` 0 outside a signed bundle (`unsigned`: the realtime servers sign every one
    they send, on every tier); what cannot be read (`malformed`). **Still delivered, on
    purpose:** an error frame (`[3][seq][code]`) and a channel notification (18, 36) outside a
    signed bundle, because neither has room for an HMAC and a correct server sends them so
    (every error frame to a player's session travels alone; a session whose capabilities have
    not landed gets its channel notifications plain). Control frames and a fleet session's
    frames are skipped. No option turns verification off: do not add one.
    `parseRelayFrame` stays as it was (pure, verifies nothing) for tools and tests.
  - **The GraphQL subscription** (`udpNotifications`): the Application API has already read
    the datagram, so no signature reaches the client and the API is the trust boundary. The
    one check that means anything there is the app.
  - **Both paths: `wrongApp`.** `RealtimeClient.dispatch` drops a notification whose `appId`
    is a number other than the subscribed app's, before the metrics, before
    `resolvePending`, and before any handler. It is the rule the Application API applies
    to the GraphQL subscription before it sends: no `appId` (a refusal, a channel message, a
    connection event) passes, and an app id that is not a number judges nothing. So a player
    whose session may stand in several apps is not given another app's state through a
    client subscribed for this one, on either transport, which is what the GraphQL path
    always did: one client for each app.
  - **Refusals.** `genericError(notification, verified)`; `verified` is true only inside a
    bundle the relay verified, which no server sends a player today, so it is false on both
    paths. **Nothing in a player's client acts on `TOKEN_EXPIRED` or any other code:** a
    refusal settles the awaited send with its sequence number (`resolvePending`, which the
    first-send `UNAUTHORIZED` retry and the stores' per-send records hang from) and nothing
    else. That stays so for an unverified refusal, because every refusal to a player is
    unverified: withholding it would turn each refused `...AndWait` into a timeout. If a
    later change makes the client act on a code (refresh, reconnect), gate it on `verified`.
  - **Stats:** `client.realtime.receiveStats()` (`RealtimeReceiveStats`: `hmacFailures`,
    `unsigned`, `malformed`, `wrongApp`, `errorsReceived`, `unauthorizedReceived`,
    `unverifiedErrorsReceived`, `FleetSession`'s names). The transport reports drops through
    `BinaryRelayCallbacks.onDropped`, so the counts outlive a relay that is rebuilt. A warning
    at the first drop of a kind and at each doubling names the counter and the count only.
  - **Tests:** `test/unit/player-connection-checks.test.mjs`. Its first half sends every
    downlink fixture of `binary-wire-fixtures.json` in each form a server sends it (a signed
    bundle, alone with its own HMAC, in a plain bundle) and gets the fixture's `expected`
    back with nothing counted: that is the proof that nothing a server sends is dropped. Two
    older tests changed: `channel-audio.test.mjs` awaits `settled()` (delivery is
    asynchronous now), and `generic-spatial.test.mjs` sent a bare 140 with no HMAC, which is
    the one case that is now dropped, so it sends it as the signed bundle member it is.
    **Live:** the relay suites passed on dev from #367's branch before it merged (15 of
    15, run by the operator).
- **The embedded authoring index is ckx-sdk 0.15.0's, and a test fails a stale one
  (OI-2026-11-26-010 item 6).** `test/unit/authoring-index-fresh.test.mjs`: every Rust path
  `schema.gql` names (`Caller::Org`, `Hub::on_world`, `Caller::Developer`) is a symbol of the
  index, the index's ckx-sdk is at least the newest one README.md and MIGRATION.md name, and
  with `CROWDY_AUTHORING_INDEX_SOURCE=<compute-toolchain/browser-authoring-index.json>` the
  bytes are the same. CI has no toolchain checkout, so the first two are what CI can know;
  **a release sets the variable** (or runs `authoring-index:drift`). The gate is a unit test
  because `/scripts/` and `/.github/` are the code owner's.
  `live-coding-analysis.test.mjs` pins the symbol count and the content hash: they move with
  the index.
- **`managedPlayers.settings` selects `fleetSessionsEnabled`, `maxFleetSessions` and
  `maxFleetPlayers`** (it needs Application API v2.89.0 now, v2.85.0 before), and
  **`exec.orgComputeCeiling(orgId)`** wraps the read of v2.88.0 (OI-2026-11-25-006;
  `setOrgComputeCeiling` is on `sdk-audience.test.mjs`'s list). Tests:
  `test/unit/org-compute-ceiling.test.mjs`.
- **The 18.40.1 rule, applied to the rest of `src/`.** Changed: `callAs`'s `player`
  (`notAPlayerId`), the gateway URL in three `CrowdyExecError`s (`gatewayName`: scheme, host
  and port only; `ExecConnection.open` / `openAsServer` take the URL beside a connect token),
  a WebSocket constructor's own error in `dialOnce` (it names the URL with `?token=`, so it
  is replaced and not kept as the cause), and a fleet server's `clientPort` and address
  (`shown`). Left: counts, lengths, limits and constants; file paths, node types, mod and
  build ids, revision ids; a numeric argument that sits beside no token (`voxel.x`,
  `frameId`, `maxDistance`); the server's own text (`CrowdyHttpError`'s body, a gateway's
  close reason, a build log); `portal.ts`'s endpoint (a configured origin, and a code
  owner's file). **`dialOnce`'s cause** was the WebSocket's error event, whose target is the
  socket whose URL ends in the connect token: the release pass made it an `Error` with the
  event's text and the token taken out (`socketFailureText`). **A message or a cause the SDK
  builds never carries a token or a URL that holds one.** Tests:
  `test/unit/error-messages-no-values.test.mjs`. CrowdyCPP 0.95 makes the same checks on its
  `Connection` (its `unsigned` is `unsignedNotifications`); keep the cases the same when
  either side changes.

**The release pass (2026-11-27).** `schema.gql` is cks-game-api `dev`'s at 3aabc3d1
(`dev/v2.90.0`), by `schema:sync:local`. What it wraps of v2.90.0, and the rest:

- **`userId` on every app-token answer** (`AppTokenResponse.userId`, `APP_TOKEN_FIELDS` in
  `src/domains/portal.ts`, a code owner's file: the PR carries the security review). One
  field list serves `mintAppToken`, `exchangePortalCode`, `refreshAppToken` (both forms),
  `exchangeManagedPlayerAssertion` and `signInWithMinecraft`. **The floor rises, the
  repository's way:** a release selects what the Application API it was built against has
  and needs that API or newer (the README's compatibility table), so these calls need
  v2.90.0 where they needed v2.85.0. Nothing selects the field conditionally: a GraphQL
  document cannot, and a retry without it would double every sign-in against an old API.
- **`managedPlayers.deleteMany(orgId, externalIds)`** wraps `deleteManagedPlayers`: 1 to 100
  ids (`MANAGED_PLAYERS_DELETE_MAX`, refused locally with a count and no id), each answered
  `DELETED`, `NOT_FOUND` or `LEGAL_HOLD`. It sits where `delete` sits and takes what `delete`
  takes: an org admin's session or an org token, so it has no `assertOrganizationServer`
  (Studio calls the single delete from a page).
- **`refreshFleetSession`'s `currentServer`** is `FleetCurrentServerInput` (`ip4` or `ip6`,
  exactly one). `fleetCurrentServer(server)` picks `ip4` when there is one, as
  `fleetServerAddress` picks what the session dials; `fleetSessions.refresh` passes every
  `currentServer` through it, and `FleetSession.refreshInput()` names the address it
  connected to. An `ip6` needs v2.90.0; an `ip4` is what v2.89.0 took.
- **`retryWaitMs` / `MAX_RETRY_AFTER_WAIT_MS` (30 s, CrowdyCPP's `kMaxRetryAfterWaitMs`).**
  The platform's `retryAfterMs` now comes from its queue (200 ms to 10 s). Every wait the SDK
  makes on a server's hint goes through it: `droppedReadWaitMs` (`src/dropped-read.ts`: the
  Studio controller's two waits and `exec.waitForModBuild`) and the kit runtime's
  `budget.hold`; `CrowdyExecError.retryAfterMs` is bounded too. `retryAfterMsOf` and
  `platformBusyOf` return what the server sent. A new wait on a server's number goes through
  `retryWaitMs`.
- **A refused keepalive (realtime servers v0.51.0).** From v0.51.0 a keepalive (26) is
  accepted only where the player's actor update would be; elsewhere each is answered
  `[3][seq][7]`, unsigned to a player's session and inside a fleet session's signed bundle.
  - **A player's client sends no keepalive at all:** `client.udp` has no heartbeat send, and
    World Stores (`keyframeEveryMs`) and the kit's `SpectatorHeartbeat` keep an actor present
    with actor updates, at a fixed rate whatever the server answers. `host.heartbeat` is a
    GraphQL presence call. So nothing applies on the relay or the GraphQL path, and
    `UdpNotificationHandlers` has no `notPresent`. If a keepalive send is ever added to
    `client.udp`, give it CrowdyCPP `Connection`'s reports.
  - **`FleetSession`** sends them (`heartbeatActors` every `actorHeartbeatMs`, and
    `sendHeartbeat`). It already kept its rate and changed no state on a refusal; it handed
    `genericError` one refusal every 2 seconds for each actor. Now `sentUnder[256]` holds the
    last message sent under each sequence number (cleared in `open()`: a new connection),
    `dispatchError` passes `keepalive` as `genericError`'s third argument, and a **verified**
    `UNAUTHORIZED` for a carried player's keepalive makes one `ActorNotPresent`
    (`handlers.notPresent`, `fleet.notPresent(player, uuid)`), which ends once
    (`notPresentEnded`): `accepted` (`KEEPALIVE_ANSWER_WAIT_MS`, 3 s, with no refusal),
    `moved` (the next keepalive or update names another chunk), `stopped`
    (`NOT_PRESENT_IDLE_MS`, 30 s, without a keepalive; `forgetActor`; the row gone). The
    first report needs a sequence number only that keepalive used in the last 3 seconds, so
    a session above about 85 messages a second makes none (`keepalivesRefused` still
    counts). Names and rules are CrowdyCPP 0.95's (`notPresent`, `notPresentEnded`,
    `ActorNotPresent`, `keepalivesRefused`, `notPresentReports`); its `NotPresentEnd` enum is
    a string union here, and its `GenericError::keepalive` is the handler's third argument.
    Tests: `test/unit/fleet-not-present.test.mjs`.
- **The gates the release ran:** the unit suite once with
  `CROWDY_AUTHORING_INDEX_SOURCE=../cks-game-api/compute-toolchain/browser-authoring-index.json`
  (no drift at 3aabc3d1; the host catalog neither). Before #367 merged, the operator ran the
  live relay suites on dev from its branch (15 of 15) and the live fleet suite with the hub
  step against realtime servers v0.51.0 (16 pass, 1 skipped).
- **To publish:** merge the release PR into `dev`, tag the merge commit `dev/v18.41.0`
  (`18.41.0-dev.1` on `@dev`) once Application API v2.90.0 is on the dev tier; test and prod
  follow their Application API with `promote.mjs` and their own tags.

**18.40.1: an id that is not a number is described in the error and never shown (2026-11-27).**
`idString` (`src/fleet/session.ts`) and `int64` (`src/fleet-wire.ts`) ended their `RangeError`
with `String(id)`, so a token passed where a game token id belongs was in the message, and
messages are logged. CrowdyPy's security review found the same line there first (CrowdyPy #161).
Both now say what kind of value was given (`notAnId`, a private copy in each file: a new export
would be a parity difference in CrowdyCPP and CrowdyPy). **A message built from a caller's value
names its kind or its length, never the value**; the tests in `fleet-session.test.mjs` and
`fleet-wire.test.mjs` hold a token against the message and the stack.

**18.40.0: fleet sessions, for an organization's own game servers (2026-11-26, #362).** They need
Application API v2.89.0 or later, realtime servers v0.50.3 and, for the hub connection, ck-exec
0.25.0; all three are on dev, test and prod since 2026-11-26 21:08Z (Application API v2.89.1).
They are off for every organization until a Crowded Kingdoms operator switches them on for one,
which also needs org-managed players; until then `openFleetSession` answers `FORBIDDEN`. Every
other call needs what 18.39.0 needs (v2.85.0). One realtime session
and one hub connection a game server, carrying its players (the workspace's
`DESIGN-2026-11-fleet-session.md`; the build contract's section 8 is the wire as built, realtime
servers v0.50.3). Four parts:

- **The Application API calls** (`src/domains/fleetSessions.ts`, `client.fleetSessions` and
  `client.admin.fleetSessions`; `exec.serverEndpoint` / `connectAsServer`): `openFleetSession`,
  `refreshFleetSession`, `closeFleetSession`, `execConnectAsServer`, with the organization's **org
  token as the bearer**. These are the first org-token calls the SDK wraps, on the operator's
  instruction for this feature; the mint is still not wrapped (`managed-players.test.mjs` and
  `fleet-sessions-api.test.mjs` both fail if a document names `mintManagedPlayerToken`).
  `assertOrganizationServer` (`src/server-only.ts`) refuses each of them before any request
  unless the runtime says it is a server: a page (`window` and `document`) is refused whatever
  else it defines; Node, Bun, Deno, the Cloudflare Workers runtime and Vercel's Edge Runtime pass
  by their own marks; a browser's worker and anything unmarked are refused, because a page's
  worker has no `window`. An org token and a fleet token never go into a page or a game client.
  A new server runtime is one more mark in `organizationServerRefusal`, never an escape option. The org token
  that opened a session refreshes and closes it (another of the same organization gets `NOT_FOUND`
  / `false`). Readers: `orgTokenRequiredOf`, `fleetSessionLimitOf`, `fleetSessionNotFoundOf`,
  `platformBusyOf` (`retryAfterMsOf` moved from `dropped-read.ts` to `errors.ts`, one reader).
  **18.40.0's `OrgManagedPlayerSettings.graphql` did not select `fleetSessionsEnabled` /
  `maxFleetSessions` / `maxFleetPlayers`,** to keep every existing call at 18.39.0's v2.85.0.
  18.41.0 selects them, so
  `managedPlayers.settings` needs v2.89.0 there.
- **The hub server role** (`src/domains/exec.ts`): `ExecConnection.callAs` / `callAsRaw` (client
  frame `0x05`, `rid:u32 player:u64 …`), `openAsServer`, `isServer`; refused locally `Denied` on any
  other connection, because a gateway closes one that sends the frame. `player` is the user id
  (`FleetCarryResult.userId`). `test/unit/fixtures/exec-client-frames.json` is ck-exec's
  copy, byte for byte (0.25.0's three call-as cases, and since 18.43.0 the vouch cases of
  0.27.0); CrowdyCPP's copy still holds its own three until it takes ck-exec's.
- **The wire codecs** (`src/fleet-wire.ts`, pure, exported from the root entry): 49 and 50 are
  built by `serializeLongSpatial`, the one writer of the layout; a carried player's message is any
  existing serializer with `carriedPlayerContext` (the player's id in the tail, the fleet token as
  the key). `parseFleetDatagram` **verifies before it returns** and is stricter than the relay
  path, which verifies nothing: 51 to 53 with their own HMAC or inside a verified signed bundle;
  a plain notification only signed (`containsAuth` 1 with a good HMAC, or inside a signed
  bundle), else dropped and counted `unsigned`, with **no option to take it** (`acceptUnsigned`
  was removed after the security review of 2026-11-25; do not bring it back, in the codec or the
  session); control frames 22 / 28 and their bound forms 44 / 45 / 46 (HMAC over the leading
  bytes, no token appended). An error frame (`[3][seq][code]`) has no room for an HMAC: it is
  the one thing delivered unverified, `genericError(notification, verified)` says which, both are
  counted (`unverifiedErrorsReceived`), and **no refusal changes the session's state, verified or
  not**: the realtime servers send every error frame alone and unsigned, and `TOKEN_EXPIRED` is
  about a carried player's token. The signed word that the fleet token expired is
  `COMMAND_SESSION_RELEASED` (45, or 28) with reason 2. The golden vectors' inputs are in
  `test/unit/fleet-frames.mjs`; 49, 50 and the carried actor update are CrowdyCPP's
  (`tests/wire_test.cpp`), and 51, 52 and 53 in both forms are pinned in `fleet-wire.test.mjs` for
  CrowdyCPP and CrowdyPy to take.
- **`FleetSession`** (`src/fleet/`, entry `@crowdedkingdoms/crowdyjs/fleet`): Node, `node:dgram`,
  straight to the realtime server the answer names (the relay is for a page). **No static `node:`
  import anywhere:** `socket.ts` takes `process.getBuiltinModule('node:dgram')` or a dynamic import
  with a variable specifier, `index.ts` throws at import where neither can work, and
  `fleet-node-entry.test.mjs` fails if any other entry of `package.json` reaches `dist/fleet/` or
  the string `node:dgram`. The session advertises `BUNDLE_SIGNED | BOUND_CONTROL` with a nonce for
  each connection, sends under its own id only 29, 49, 50 and 26 (`sendOwn` refuses anything
  else), paces carries at 60 a second in any second with retries taking at most half while first
  sends wait, retries a carry every 250 ms with a new time (always later than the last one for
  that player) and proof, times it out 5 s after its first send and then sends a
  `FLEET_RELEASE`, keeps itself alive (26, no actor, every 2 s) and its players' actors present
  (26 under the player's id, 2 s after an actor's last message), and never calls the API:
  `refreshDue()`, `refreshInput()` (no `currentServer` after a move order), `applyRefresh(answer)`
  (same server: capabilities only; another server, or the same one after
  `COMMAND_SESSION_RELEASED` (any reason) or 45 s of silence: a new socket and nonce,
  capabilities, then a carry for every row). The same-server path sends the capabilities at once:
  after a refresh the server sends the session nothing until it hears from it. A new connection's capabilities are its first
  datagram: `binding` holds every other send and the tick until they are out.
  The capabilities go again every 15 s (`capabilitiesIntervalMs`, held to a third of
  `silenceTimeoutMs`, 45 s), and their acknowledgement (46) is the verified frame an idle session
  hears. The table holds `maxPlayers` + 32 rows (`FLEET_TABLE_MARGIN`); a `carry` for a new player
  past that ends `'tableFull'` with nothing sent.
  **A carried player's refreshed token:** `carry({ token, gameTokenId, replaces })` re-keys the
  row to the new id at once and keeps it carried (`previous` holds the old id, `aliases` maps it
  to the row). Sends name the old id until the new `FLEET_CARRY` is transmitted (the hook of
  `sendOwn` switches `row.ctx` in the same turn as the transmit) and the new id after; `sendFor`
  signs again when the context changed while it awaited, so nothing leaves under the old id
  after the carry. The old id's late 51 and 52 are ignored and counted (`replacedIdFrames`,
  ids kept in `replaced` for 60 s), a refused replacement goes back to the old id, and one that
  times out lets both go. Without `replaces` the answer's user id merges the rows, as before.
  **A carry answered status 1 is sent once more** 250 ms later (`noLiveTokenRetries`) before it
  settles. **Nothing waits for a `FLEET_RELEASED`:** it is sent once and can be lost or come 6 s
  late.
  Handlers get `players`: a list from a `FLEET_DELIVERY`, `null` for plain state. `toJSON` and
  Node's inspect show no token. Tests use an in-memory socket (`socket` in the config) and a clock
  the test moves (`now`, `tickIntervalMs: 0`, `tick()`); one runs over real UDP on loopback.

**The live suite, `test/e2e/fleet-sessions.test.mjs` (2026-11-26, first run on dev).** Gated on
`CROWDY_FLEET_API_URL`, `CROWDY_FLEET_APP_ID` and `CROWDY_FLEET_ORG_TOKEN` together; it makes the
org-token sign-in itself (`mintManagedPlayerToken`, stable `externalId`s
`crowdyjs-fleet-e2e-0..3`, `sessionTtlSeconds` 600) and leaves only those four players and their
10-minute sign-ins. Every failure and diagnostic is scrubbed of the org token, the fleet tokens,
the players' tokens and the hub connect token, and no assertion takes a token as an operand: keep
both when you add a step. What the first runs taught, all of it now in the suite or the SDK:

- **A session closed through the Application API is sent nothing** (step 3b / 9c): a third
  session, with `silenceTimeoutMs` 15 s, is closed by `closeFleetSession` while its `FleetSession`
  stays open; `refreshDue()` turns true on the silence alone and its refresh answers `NOT_FOUND`.
- **A carried player's refreshed token** (step 9b): `refreshAppToken` with the player's own token
  as the bearer, then `carry` with `replaces` while the player sends an update every 5 ms; no
  send is refused, no `released` fires, and the updates reach the other server.
- **A session whose players have no actor is sent no state.** Give every player an actor before
  expecting anything to arrive (the suite's step 5 sends one update for each first).
- **A just-carried player's first actor updates can go undelivered for seconds, with no refusal**
  (0.3 s usually; 2 to 17 s in about one run in ten on dev). The suite sends until the other
  server sees the actor. A game should keep sending position updates, as it does anyway.
- **A refused send comes back alone and unsigned** (`03 <seq> 07`, 3 bytes), also to a session
  that advertised signed bundles, so `genericError`'s `verified` is false in practice.
- **`stats().wrongApp`.** On dev, with a load run of the same organization in another app going
  on from the same machine, about half of the sessions were sent that other app's actor updates
  inside bundles signed with their own fleet token. The session now drops and counts a
  notification that names another app (unit test: "a notification that names another app"), and
  the suite's step 12 fails on it, naming the app, the chunks and the form. It is the realtime
  servers' to fix; do not relax the step.
- A session that takes a local UDP port another live session of this machine was using is sent
  that session's datagrams, signed with the other token: they fail the HMAC check and are counted
  (`hmacFailures`), as they should be.

**What the release pass did (2026-11-26).** The version is 18.40.0 in `package.json`,
`package-lock.json` and `VERSION` (`npm version 18.40.0 --no-git-tag-version`, whose `version`
script writes `src/index.ts`). The README's compatibility row and its "coming" notes name
18.40.0, and MIGRATION.md's section is "18.40.0: fleet sessions for an organization's game
servers". `npm run schema:sync:local` against cks-game-api `dev` (0813b8f9, `dev/v2.89.1` plus
the ckx-sdk 0.15.0 pin) changed nothing: `schema.gql` was already that file with the final
newline the script adds, and `dev/v2.89.1`'s `schema.gql` is the same. There is no gate in this
repo that compares `schema.gql` with the Application API's: `npm run check:schema` compares the
generated types with the committed copy, and the copy against a sibling is a `cmp` by hand
(or the no-change result of `schema:sync:local`). The live suite's last run before the release
was on dev against realtime servers v0.50.3: 16 pass, 0 fail, 1 skipped (the release pass did
not run it, and it has not run on test or prod). **18.40.0 shipped the embedded browser authoring
index of ckx-sdk 0.14.0** while cks-game-api `dev` had 0.15.0's (with `Caller::Org`); the next
release embeds 0.15.0's and adds the test that fails a stale one. To publish: merge #362 into `dev`,
then tag the merge commit `dev/v18.40.0` (`18.40.0-dev.1` on `@dev`); test and prod follow with
`promote.mjs` and their own tags.

**18.39.1: a dropped build-status read is a missed poll (2026-11-23, the Unreal SDK's runner asks).**
`src/dropped-read.ts` (not exported) decides which failed read to read again: `CrowdyNetworkError`
(a malformed body arrives as one), `CrowdyTimeoutError`, a `CrowdyHttpError` 5xx or 429 whose body
carries no GraphQL errors, and a fault `playerFaultOf` reads as `blame: 'PLATFORM'` with an explicit
`retryable: true` (`PLATFORM_BUSY`). Anything else, `CrowdyProtocolError` included, is an answer.
The controller's `awaitModBuild` counts a dropped read as a missed poll (toward `compilePollLimit`,
waiting at least `extensions.retryAfterMs`), `readAgainOnce` reads the CLIENT-only rider's
`myMods` and `modStarter` once more, and `exec.waitForModBuild` reads again until `timeoutMs`.
Mutations are never read again (18.42.0 sends one again, `refreshAppToken`, by a narrower rule:
its record above). CrowdyCPP (0.93.0) and CrowdyPy (0.39.1) apply the same rule;
change all three together. Tests: the "Dropped reads" cases in
`test/unit/crowdy-studio-controller.test.mjs`, `test/unit/exec-wait-for-mod-build.test.mjs`.

**18.39.0: the Application API names (2026-11-22, cks-biz BIZ-039 Q5; Application API v2.85.0).** The SDK
selects `applicationApiUrl` / `applicationApiWsUrl` (and `sharedApplicationApiUrl` / `sharedApplicationApiWsUrl`
on `platformConfig`) and fills the deprecated `gameApi*` properties through GraphQL aliases
(`gameApiUrl: applicationApiUrl`), so it never queries a deprecated field: `AppTokenResponse`, `AppEndpoint`,
`AppRoute`, `PlatformConfig` and `DatacenterMove` carry both names, the old marked `@deprecated` until January 1,
2027. `moveFromError` reads `WRONG_DATACENTER`'s `applicationApiUrl` or, from an older API, `gameApiUrl`;
`createMintRediscover` accepts either shape. The operations need Application API v2.85.0, so a tier's SDK
release follows that tier's API. The relay's frame keys (`binary-relay.ts`) are the relay's own protocol and keep
their names. `setAppBudget`'s JSDoc says the cap pauses the app (v2.84.0) and `"0"` removes it.

**18.38.0: the speakers each player receives (2026-11-22, cks-biz BIZ-031 Q2).** `udp.setSpeakers({ voice,
video })` (`RealtimeClient.setSpeakers`, `BinaryRelayTransport.setSpeakers`) sends Buddy v0.49.0's
`CLIENT_MEDIA_SPEAKERS` (47, `serializeClientMediaSpeakers`, `SpeakerListMode`): per kind an array of actor uuids
(only those; `[]` none), `null` (everyone again) or omitted (kept). A changed kind goes at once; every list goes again
on each capabilities tick (every `ready` and 15 s), since the server forgets it with the session; a relay opened later
starts with the lists. Over 32 names throws `SPEAKER_LIST_TOO_LONG`; the app's own numbers are
`gameClientBootstrap.maxVoiceSpeakers` / `maxVideoSpeakers` (ck-api v2.83.0, now in the bootstrap operation), and the
server refuses a longer list `INVALID_REQUEST`. Relay only. Schema at cks-game-api #738. Tests:
`test/unit/media-speakers.test.mjs`.

**18.37.0: the owner echo turns on and off on a live session (2026-11-21).** `udp.setOwnMediaEcho(on)`
(`RealtimeClient.setOwnMediaEcho`, `BinaryRelayTransport.setOwnMediaEcho`) changes the bit and
advertises at once when it changes, so a microphone or camera check asks for the copy only while it
runs; a relay opened later starts with the last value. Tests: the toggle case in
`test/unit/own-media-echo.test.mjs`.

**18.36.0: a speaker's own voice and video stop coming back (2026-11-21, cks-biz BIZ-031 Q8).**
Buddy v0.48.0 does not send a session its own spatial voice and video (`CLIENT_AUDIO_PACKET_2`,
`CLIENT_VIDEO_PACKET_2`) unless its `CLIENT_CAPABILITIES` carries `ClientCapability.OWN_MEDIA_ECHO`
(bit 2). `realtime.ownMediaEcho` (default false) adds the bit to the relay's advertisement, for a
game that checks capture by playing back what came round. Relay only: the GraphQL transport sends
no capabilities. The same Buddy release bills keepalives as data in. Tests:
`test/unit/own-media-echo.test.mjs`.

**18.35.0: an organization's cap of apps, and its shared compute ceiling (2026-11-20, cks-biz
BIZ-027 Q43 and Q49).** ck-api v2.80.0 refuses `createApp`, or restoring an archived app, past 10
apps that are not archived for an organization without a funded wallet or auto-billing, with
`APP_LIMIT_REACHED` (409): `appLimitReachedOf` returns `{ limit, max }` (`APP_LIMIT_REACHED_CODE`).
New apps are created `UNLISTED` (set `visibility: PUBLIC` to list one). `ExecAppStatus` adds
`orgMaxInstances`, `orgMaxReservedMb`, `orgInstances` and `orgReservedMb`, the ceiling an unfunded
organization's apps share per datacenter (ck-exec 0.22), so `exec.status` needs v2.80.0. Schema at
cks-game-api `feat/build4` (v2.80.0). Tests: the `APP_LIMIT_REACHED` case in
`test/unit/refusals.test.mjs`.

**18.34.0: a full channel or team names its cap; the card requirement takes a card alone
(2026-11-19, cks-biz BIZ-031 and BIZ-028).** ck-api v2.77.0 refuses a join, an add (including
approving a request) or a creation past `maxMembers` / `maxGroupsPerUser` with
`GROUP_LIMIT_REACHED` (409): `groupLimitReachedOf` returns `{ limit, max }`
(`GROUP_LIMIT_REACHED_CODE`). `AppPauseReason` names `payment_method_required` (#337, unreleased
before this), which from v2.77.0 wallet funds no longer meet. Schema at cks-game-api
`dev/v2.77.0`. Tests: the `GROUP_LIMIT_REACHED` case in `test/unit/refusals.test.mjs`.

**18.33.0: a mod knows the Studio revision it runs (2026-11-18, the Unreal SDK's dev request of
2026-11-17).** ck-api v2.73.0 takes an optional `studio: { projectId, revision }` on
`execModBuild` / `execModClientBuild` and reports it on `ExecBuild`, `ExecMod` and `ExecModClient`
(`ExecBuildFields`, `ExecModFields`, `ExecModClientFields` select both fields, so every mod read
needs v2.73.0). `compileTarget` sends the open project and `revision.id` it saved. New:
`exec.modClientStarter` (`execModClientStarter`; a 503 means the host's toolchain predates
v1.18.0, and `createProject` then uses `clientHalfStarterFiles`, which must stay byte for byte the
platform's `compute-toolchain/client-starters/client-half` with the package renamed) and
`crowdyStudio.links()` (`crowdyStudioLinks`). `CrowdyStudioMods.modClientStarter` is optional.
Tests: `test/unit/crowdy-studio-dock-platform.test.mjs` and the two cases at the end of
`crowdy-studio-controller.test.mjs`.

**18.32.0: a voxel's time is its chunk's whole-chunk write (2026-11-13, OI-2026-11-13-003).**
ck-api v2.70.0 supersedes every edit recorded at or before a whole-chunk write (`updateChunk`,
`world.set_chunk`) and reports it as `Chunk.voxelsUpdatedAt`; chunk-state and LOD writes move only
`updatedAt`. `CachedChunk.storedAt` is that voxels time (null: not written whole since v2.70.0, and
merges fall back to arrival order, matching the server's any-age rule for such chunks), and the
new `rowAt` is the row's `updatedAt`, which orders copies (`hydrate`'s newer-copy check,
`catchUp`'s re-read). `chunkChanged` still compares with `storedAt` (`world.set_chunk` sends its
voxels write). Tests: the `18.32.0` cases in `test/unit/chunk-store-region.test.mjs`, whose fake
server models v2.70.0 (`voxelsUpdatedAt` defaults to the entry's `updatedAt`).

**18.31.0: the ChunkStore merges by the server's time (2026-11-12, the Unreal team's feedback-1
B1-B8, mirroring CrowdyCPP 0.84.0).** Each voxel's confirmed value carries the server's time:
`cellTimes` (per chunk, the voxels newer than `storedAt`) and `arrivals` (the voxels merged since
the stored copy, with `mergeSeq` for sources without times). `confirm` drops a change older than
the value held (`epochMillis`, an entry's `updatedAt`, a recorded edit's `createdAt`; a time more
than 5 min past `Date.now()` is clamped). `pendingCells` replace `stale`/`previous`: a voxel's
unanswered edits over its confirmed `base`; another client's edit becomes the base, the newest
optimistic edit shows, and `finishEdit` (echo, refusal, timeout) shows the next edit or the base.
An echo matches sender, sequence, voxel, type and state (`sameEncodedState`). `adoptCopy` (bulk
read and `hydrate`) keeps merged values newer than the copy's for their voxel; the voxelUpdate
handler makes an entry for a chunk in `inFlight`/`hydrating`, so a change made during a load
survives it. `catchUp(since, boxes?)` reads every tracked chunk (`tileBoxes`, at most 17³ each)
or the given boxes (`cutBox`; over 64 resolves false), `missing` chunks included; `lastArea` is
gone. `evict`/`pruneIf` (`forget` drops `inFlight` too, so an evicted chunk's read is not
applied); `hydrate` resolves whether its copy was applied. GetChunk selects
`voxelStates.updatedAt` (ck-api v2.69.0). 18.31.1 clamps a stored copy's times (`adoptCopy`, the
`hydrate` and catch-up staleness checks, `chunkChanged`) as `confirm` clamps the others. Tests: the `B1`-`B8` cases in
`test/unit/chunk-store-region.test.mjs`, and `chunk-store-echo.test.mjs`.

**18.30.0: the ChunkStore rework (2026-11-11, the Unreal team's C3-C5 in CrowdyJS first).**
`ensureAround` reads only untracked chunks, as boxes (`coverWithBoxes`: cut where the halves'
boxes are smallest; more than 8 boxes reads the bounding box), each paged by the `limit` the server
echoes, counting a repeated chunk in `duplicatePageChunks`. `setVoxel` queues and paces sends
(`maxEditsInFlight` 128, `maxEditsPerSecond` 250 with a quarter second's burst, on the session
ticker every 50 ms); a `genericError` whose sequence number is an in-flight edit, a `false` or a
throw from the transport, or no echo within `editTimeoutMs` undoes it (`undoEdit`: restore
`previous` unless a newer edit shows; a newer edit inherits `previous`) and reports it on
`onEditRefused`. `chunkChanged` reloads (deduped, `storedAt` skips one already applied) and drops a
seed's write-back; `realtime.onStatus` connected-after-down runs `catchUp` (chunks `since`, then
`voxels.listByDistance` `since`). `hydrate` clears states and overlay before applying the stored
copy, then `reapplyPendingEdits`. Tests: `test/unit/chunk-store-region.test.mjs`.

**18.29.0: chunk-changed notifications (2026-11-11).** The realtime servers' `v0.45.0` send
`CHUNK_CHANGED_NOTIFICATION` (146, `[i64 updatedAt ms]`) for a hub's or mod's `world.set_chunk`
(ck-api `v2.68.0`, cks-game-api #654). `binary-wire.ts` decodes it, the `udpNotifications` document
selects `ChunkChangedNotification`, and it dispatches as `chunkChanged` (handler and bus key).
`schema.gql` is #654's. The embedded browser authoring index is compute-toolchain v1.17.0's
(ckx-sdk 0.14.0, cks-game-api #657). CrowdyCPP's `Handlers::chunkChanged` is the same event.

**18.28.0: region reads (2026-11-11).** ck-api `v2.67.0` (cks-game-api #652): `chunks.byDistance`
and `voxels.listByDistance` take a box (`lowChunk` / `highChunk`), pages are stable and answer
the paging applied, `chunks.byDistance` takes `since`, `voxels.list` pages (`limit` / `skip`) and
`gameApps.nearbyGrids` selects the caller's `permissionKeys`. The wrappers pass inputs through;
`schema.gql` is #652's (`schema:sync:local`). CrowdyCPP and CrowdyPy carry the same reads.

**18.27.0: a new account confirms its email (2026-11-11).** ck-api `v2.65.0` (cks-game-api #648)
refuses a gameplay token with `EMAIL_CONFIRMATION_REQUIRED` to a password account made since
2026-11-11 until it confirms (operator decision D1(b), OI-2026-11-10-008).
`isEmailConfirmationRequiredError` reads it, and `auth.resendConfirmationEmail` / `confirmEmail`
wrap the two existing mutations. `schema.gql` is cks-game-api's at #648 (descriptions only).
CrowdyCPP and CrowdyPy carry the same predicate.

**18.26.0: a session released for idleness is final (2026-11-10).** ck-api `v2.64.0`: the status
`inactive`, `GAMEPLAY_IDLE_CLOSE_CODE` / `IDLE_TIMEOUT_CODE`, and the app's idle timeout fields
(MIGRATION.md).

**18.25.0: appointed moderators and regions (2026-11-02).** `schema.gql` is cks-game-api's at
`dev/v2.61.0` (#623, #624; dev now admits players from 13). New: `safetyModeratorRequiredOf` /
`SAFETY_MODERATOR_REQUIRED_CODE` (decision 52: only an appointed `moderate_safety` holder counts,
not an admin), `App.hasSafetyModerator` on `App.graphql` / `UpdateApp.graphql` (null for a
non-member), `regionCode` on `territoryPolicies`, `region` on `ManagedPlayerAssertionClaims` (the
mint input's comes from codegen). `parentalConsentUnavailableOf` now returns `{ reason } | null`
(the API's `extensions.reason`: `not_configured`, `provider_refused`, `provider_unavailable`).
The player's own-records read is the existing `inputLog.sessions` / `messages` (no new field).
`childSafetyReports`, `eraseAccount` and `recordParentalConsentWithdrawal` are operator fields, on
`sdk-audience.test.mjs`'s list. **The e2e's under-13 sign-up is opt-in
(`CROWDY_E2E_UNDER13_SIGNUP=1`):** since v2.61.0 an age refusal blocks the client's address and
user agent from signing up for 24 hours, which on the shared builder blocks every harness. The
existing-account and managed tests register nobody; on 2026-11-02 they passed on dev.

**18.24.0: the teen safety program (2026-10-30).** `schema.gql` is cks-game-api's at `dev/v2.60.0`
(#613 to #616; the program's contracts are the workspace's `teen-safety-program/DESIGN.md` and
`DECISIONS-2026-10-30.md`).
New: `client.safety` (`src/domains/safety.ts`, app token: `commSettings`, `setCommSettings`,
`requestParentalConsent`, `contacts`, `contactRequests`, `requestContact`, `acceptContact`,
`removeContact`, `blocks`, `block`, `unblock`, `fileReport`), `client.moderation` (also
`client.admin.moderation`; `moderate_safety`, an org role, identity session: `reports`,
`resolveReport`, `escalateReport`), `auth.recordPlayerAge`, `playerLegalDocuments`,
`appRequiredDocuments`, `developerLegalDocuments`, `developerLegalAcceptance`,
`recordDeveloperConsents`, `apps.recording` (the notice and the indicator, readable with an app
token), `apps.setRequiredDocuments`, `platform.territoryPolicies`, `portal.minecraftChallenge` /
`signInWithMinecraft` (public, but FORBIDDEN for any app outside CK's first-party organizations),
and readers with `*_CODE` constants for `LEGAL_ACCEPTANCE_REQUIRED` (`missingDocuments`),
`AGE_REQUIRED`, `AGE_REQUIREMENT_NOT_MET`, `TERRITORY_NOT_SUPPORTED`, `SAFETY_LOG_REQUIRED`,
`PARENTAL_CONSENT_UNAVAILABLE`, `SOCIAL_LIMIT_REACHED` and the two `MINECRAFT_VERIFICATION_*`.
`register` takes `birthDate` / `country` / `parentalConfirmation`; `me`, `App.graphql` and
`UpdateApp.graphql` select the new fields, so **18.24 needs ck-api v2.60.0** for them.
**Decision 35 (no refusal names an age) is a rule here:** `ageRequirementNotMetOf` returns a
boolean and never reads `minimumAge` / `ageBracket` (v2.60.0 still sends them; the identity
follow-up removes them); do not add a reader that surfaces them, and no SDK string shows an age.
**Kept on purpose:** `recordPlayerConsents` and `playerLegalAcceptance` send their 18.23 documents
(`Boolean!` attestation, no app) when called as before and a second document only with `appId`,
`method` or no attestation, so old calls still work against v2.59 (the `RefreshAppTokenOnServer`
pattern). **Still no org-token mint:** `ageYears` / `country` reach the org's server as the
re-exported `MintManagedPlayerTokenInput` and `ManagedPlayerAssertionClaims` (the claims ck-api's
`managed-assertion.ts` reads). No age-screen helpers: the SDK has no sign-up UI. `setTerritoryPolicy`
and `exportPlayerData` are operator fields, on `sdk-audience.test.mjs`'s list. **Inline documents**
(`auth.ts`, `portal.ts`) are not seen by codegen: `teen-safety.test.mjs` validates every one the new
calls send against `schema.gql`; do the same for a new inline document.
`test/e2e/teen-safety.test.mjs` (env in the README's maintainers section) passed 2/2 on dev on
2026-10-30. CrowdyCPP and CrowdyPy mirror the names.

**18.23.1: Crowded Kingdoms no longer hosts games (2026-10-29).** Crowdy Games is retired
on every tier, and the hosting API is switched off: writes answer `CONTENT_HOSTING_DISABLED`,
reads return null or an empty list. The 17.2.0 surface stays in the package, `@deprecated`
and unchanged (the 17.2.0 paragraph below says what it is and what to keep). The README's
"Hosting your game" and MIGRATION.md's 18.23.1 entry send developers to their own origin.

**18.23.0: the game editor and bridge protocol v5 (2026-10-29).** A project the API reports
as a Construct game (`crowdyStudioGitHubLayout.kind === 'CONSTRUCT_GAME'`, cks-game-api on the
live-code branch) gets the game editor when the host passes `draftStore` (a factory) to the
controller: `src/crowdy-studio/draft/` holds the `DraftStore` contract, `GitHubDraftStore` (the
hosted backend: an overlay over the bound branch in IndexedDB on the game's own origin, blob text
cached by blob id, one-commit publish through `crowdyStudioGitHub.commitFiles`, rebase and
per-file conflicts on a moved branch) and the one repository path policy (`draft/paths.ts`;
`crowdy-dsh/game-paths.ts` keeps only `assertPlaybookPage`). Versions are git blob SHA-1s. The
controller asks `layout().kind` once per mirror commit (`refreshRepositoryMode`), and
`whenEditorKnown()` lets the bridge boot the harness in the right editor. Bridge protocol **v5**
(mirrored in crowdy-dsh `src/bridge/protocol.ts`): `draft.tree` / `read` / `write` / `delete`
(with `createIfAbsent` / `ifHash` preconditions and stable `DRAFT_*` error codes) / `commit`
(confirmed in the pane with the agent's message), `preview.status` (the host's
`dshHost.previewStatus`), `studio.listSkills` (`<playbookBase>skills/index.json`), the
`page.draftChanged` event and the `worker.ready` mode handshake; game boots write
`agent-presets.default: crowdy-game` into `settings.yaml` and persist under `<scope>/game`. The
v4 game requests from #284 (`studio.putGameFile`, `listRepo`, ... and the `gameFiles` option)
were never published and are gone. `schema.gql` is ck-api's live-code branch. A game hosting the
editor passes `draftStore` on the embed and `projectId` on an open (never `runtimeOverrides`,
which is for browser regressions). An agent's `draft.commit` commits exactly the paths the
player confirmed and is `DRAFT_STALE` when one changed while they decided (security review,
2026-10-29). The game editor hides the mod build tools.

**18.22.0: `ExecInstance.orphaned` (2026-10-26).** `ExecInstances` selects `orphaned`
(cks-game-api #603, v2.58.0): true for an instance whose node type the app's active version no
longer deploys. ck-exec 0.19 stops such an instance at once when a deploy or a rollback drops its
type, keeps its saved state, and drops the type from `disabledTypes` (the Unreal SDK team's report
of 2026-10-26). It is null from a manager older than 0.19. **Needs ck-api v2.58.0 on the tier:** an
older API refuses the selection, so `exec.instances` throws there. The `deploy`,
`activateVersion`, `setEnabled` and `restartType` doc comments say what a deploy or a rollback now
stops and unswitches. `schema.gql` is ck-api `dev`'s v2.58.0.

**18.19.0: a draining instance moves every client, without splitting it (2026-10-24).** The
game balancers move to HAProxy, which drains an instance without cutting its sockets, and ck-api
(cks-game-api #581) now tells every client of a draining instance to move: `SERVER_DRAINING`
on `udpNotifications`, a relay `reconnect` with reason `draining`, and an expired `cks_ga` on
every HTTP response. The SDK follows in one step. `LbCookieStore` forgets `cks_ga` when a
response expires it (empty value, `Max-Age` of zero, a past `Expires`) and has `clear()`; a
draining move clears it, so the next balancer request is placed on an instance that is staying.
After `SERVER_DRAINING` the rediscovery reopens the GraphQL websocket at once instead of on the
next reconnect: the draining instance no longer drops it, and HTTP had already moved. A relay
directive already moved HTTP and socket together. `schema.gql` carries the new
`SERVER_DRAINING` description.

**18.18.0: text chat and direct-message keys, the recording switch, managed players' input logs
(2026-10-23).** `schema.gql` is ck-api `dev`'s v2.55.0 (cks-game-api #569 on #566/#567).
`appAccess.createTier` / `updateTier` take `applyCommunicationDefaults` (the generated input): a
tier that grants `access` also gets `use_text_chat` and `use_direct_messages` unless it is
`false`. `apps.update` takes `replayLoggingRecordsMedia` (leave voice and video out of an app's
recording). The realtime servers refuse text (`udp.sendTextPacket`, `world.sendText`), channel
text and direct messages (`sendSingleActorMessage`, `world.sendToActor`) without the keys; the
doc comments say so, and a refused channel message is answered `UNAUTHORIZED`, not dropped
silently as the old comment said. The operator-only erasure and legal-hold fields in the schema
are not wrapped. `test/e2e/two-client-managed-players.test.mjs` reads the input log as the
players with `CROWDY_MANAGED_APP_RECORDS=1` (A reads its own, B gets `NOT_FOUND`; passed on dev,
test and prod on 2026-10-23); turn logging on 20 s before the run.
`test/e2e/managed-players-communication.test.mjs` runs on the binary relay: on
`CROWDY_QUIET_APP_ID` (its default tier lacks both keys) a player moves but its text and direct
message are refused `UNAUTHORIZED`; on `CROWDY_NO_MEDIA_APP_ID` (logging on,
`replayLoggingRecordsMedia: false`, set 20 s before) its text is recorded and its voice is not.
The relay keeps a player's sends on its session's socket. HTTP sends stay on that instance
too since 2026-10-23: the game balancers pin a client by the `cks_ga` cookie, which
`LbCookieStore` (`src/lb-cookie-store.ts`, on by default) sends back on HTTP and on the
WebSocket upgrade, and by its IP when it has no cookie. README: the admin surface takes an
org admin's session, or an org token for the managed-player calls.

**18.17.0: the Org-Managed Players Addendum, and every tier (2026-10-21).** ck-api v2.53.0
(cks-game-api #560) serves org-managed players on dev, test and prod, and refuses an
organization's managed sign-ins, refreshes and provisioning with `ORG_LEGAL_ACCEPTANCE_REQUIRED`
until an admin of the organization accepts the addendum in Studio. The SDK reads it
(`orgLegalAcceptanceRequiredOf`, `ORG_LEGAL_ACCEPTANCE_REQUIRED_CODE`), and `managedPlayers.settings`
carries the terms fields and `viewerMayAcceptTerms`. **No wrapper for `acceptManagedPlayerTerms`,
on purpose:** the acceptance binds the organization, so a person makes it in Studio.
`isLegalAcceptanceRequiredError`'s message fallback now refuses to match the org code: a
managed player has no clickwrap, and treating the org's refusal as the player's sent it to one.

**18.16.0: org-managed players (2026-10-21, dev only at the time).** An organization that runs its own
accounts signs its players in itself (cks-game-api #557). Its server calls `mintManagedPlayerToken`
with an org token, or its sign-in service signs an assertion; either way the device ends up
with the player's own app token. **The SDK carries the device's two steps and the org admin's
surface, and deliberately no org-token mint:** an org token signs in any of the org's players,
so it stays on the org's server (the API refuses one sent with an `Origin` header).
`managed-players.test.mjs` fails if an operation document ever names `mintManagedPlayerToken`.
`portal.adoptAppToken(response)` stores the token the org's server minted (it refuses a `cko_`
token); `portal.exchangeManagedPlayerAssertion({ appId, assertion })` is public and stores the
result. `client.managedPlayers` (also `client.admin.managedPlayers`) is the org's
administration (`manage_players`; `setAppMods` needs `manage_billing`); `setOrgManagedPlayerSettings`
is the operator's and is on `sdk-audience.test.mjs`'s platform-only list. `organizations.createToken`
takes `scopes` / `appIds`, `revokeToken(id, { endSessions })`. `assertionRejectedOf` and
`managedPlayerNotAllowedOf` read the new refusals. `test/e2e/two-client-managed-players.test.mjs`
is the replication proof (`CROWDY_ORG_TOKEN`, `CROWDY_MANAGED_APP_ID`): on the builder's local
stack (Citus scratch database, ck-api from #557, two Buddies), two managed players' actor
updates crossed Buddies. Needs the Game API release carrying #557 on the tier; merge after it
is deployed on `dev`, with `schema.gql` re-synced from `dev`'s. CrowdyCPP and CrowdyPy mirror
the device's two steps and the error readers.

**18.15.0: sending opcode 140 (2026-10-20).** `udp.sendGenericSpatial` sends
`GENERIC_SPATIAL_1` (140), the counterpart of CrowdyCPP's `Connection::sendGenericSpatial`
(the Unreal SDK team's ask, `crowdycpp-issues-2.md`); 18.7.0 only received it.
`serializeGenericSpatial` in `src/binary-wire.ts` is held to CrowdyCPP's golden vector
(`kGoldenSpatial`) in `test/unit/generic-spatial.test.mjs`; the defaults are `SpatialSend`'s
(`distance` 8, `decayRate` 0) and the payload limit one datagram's, 1,123 bytes. **Binary relay
only, with no fallback:** the method does not go through `sendViaRelay`, which turns any
serializer error into "use GraphQL", because there is no mutation for opcode 140. Off the
relay it throws `BINARY_RELAY_UNAVAILABLE` (`retryable: false`), and a serializer error (too
large a payload, a long uuid) reaches the caller as itself. No schema change, so it needs no
particular Game API release. `test/e2e/two-client-generic-spatial.test.mjs` is the live proof:
on `dev` (2026-10-20) A's message reached B's `genericSpatial` over the relay, payload, uuid,
distance 8 and decay 0 intact. CrowdyCPP's parity matrix maps the new surface to
`Connection::sendGenericSpatial`.

**18.14.0: billing descriptions and a deprecation (2026-10-20).** `schema.gql` is cks-game-api
`dev`'s after #550 (the billing descriptions describe the lossless ledger; `playerUsageCharges`
is `@deprecated`). `playerWallet.charges()` is `@deprecated` with it: read `transactions()`'s
`usage_debit` entries. `src/domains/voxels.ts`'s comments say what `getChunk` returns (an edit is
in the chunk's `voxelStates`; only `updateChunk` writes the packed grid). The authoring index
already matched cks-game-api's (same content hash), so it is unchanged.

**18.13.0: the economy (2026-10-15).** `src/kit/modules/player.ts`: `PlayerKit` (`kit.player`),
the caller's own `player` hub, whose key is their player id (`runtime.playerId()`); its mirrors
are made once the key is known, so its stores are relays that exist from the start. The views
`InventoryKit`, `WalletKit`, `ProgressionKit`, `AchievementsKit`, `QuestsKit`, `CraftingKit`,
`LootKit` and `ProductionKit` share it. `src/kit/modules/market.ts`: one `MarketCore` per market
key behind `kit.market.at`, `kit.shops.at` and `kit.trades.at`. Calls send only the arguments
given (`buy` without a count, `craft` without times): the replay compares arguments. A
`KitError` coded `unavailable` is resent when the call has an action id (the hubs keep no
receipt for it). The economy is not a ledger (HS-52). The embedded authoring index is
cks-game-api's at its ckx-sdk 0.13.0 re-pin (1306 symbols: 0.13.0 adds the hooks a hub answers a
player's erasure and data export with, and the node calls `players.blocked` and `safety.report`).

**18.12.0: the genre starters (2026-10-15).** Nine more modules in `src/kit/modules/`, one per
ck-exec genre starter (ckx-sdk 0.11.0): `leaderboards` (`leaderboard`), `tables` (`deck`, the
hand as `PrivateState`), `tactics`, `encounters` (`director`), `minigames` (`minigame`),
`instances` (`instance`), `arenas` (`arena`), `racing` (`race` and `ball`, one crate) and
`territory` (`territory` and `zone`, one crate). Each is a `XxxKit(runtime, nodeType)` with a
per-key handle holding a `HubState` on the hub's topic and calling changes with
`{ action: true }`; `GameKitNodeTypes` names them for an app that deploys a starter under
another type. Their scripts are in the record and replayed in `game-kit.test.mjs`
(`replayOf(t, crate, nodeType)`). Positions (`arenas.move`, `race.pos`, `ball.pos`) go without an
action id: the next report replaces a lost one. The embedded authoring index is cks-game-api's at
its ckx-sdk 0.11.0 re-pin (1059 symbols). A re-embed is `npm run authoring-index:drift -- --source
<cks-game-api>/compute-toolchain/browser-authoring-index.json --write`, then `npm run
authoring-index:generate`, then the hash, count and version pins in
`live-coding-analysis.test.mjs`.

**18.11.0: the Game Kit on ck-exec (2026-10-15).** `client.kit(appId)` is the client half of
the game kit whose server half is ck-exec's `ckx_sdk::kit` (ckx-sdk 0.10.0) and the starter
packs; the operator chose both halves on ck-exec, and items and soft currency in hub state (not
a ledger, HS-52) for the economy modules to come. `src/kit/`: `protocol.ts` (kit messages with
`epoch` and `seq`, `KitError` from `kit:<code>:` refusals, action ids, shard keys),
`runtime.ts` (`KitRuntime`: one shared `ExecConnection`, a call budget under the gateway's 120
per 10 s, resends only when a call did not run or carries an action id the hub answers once,
the 256-subscription cap), `mirror.ts` (`HubState`, `CollectionMirror`, `PrivateState`: subscribe,
snapshot, apply in order, resync on a new epoch, a delta gap or a reconnect), `realtime.ts`
(actor and event codecs for World Stores), `topology.ts` (compose a manifest from `exec.starters`,
check it as the manager would, build, deploy) and `modules/` (`world`, `matchmaking`,
`sessions`, `npcs`, `presence` for spectate and emotes). **The protocol is held to ck-exec's
golden record**, `test/unit/fixtures/kit-protocol.json` (a copy of ck-exec
`crates/ckx-kit-protocol/kit-protocol.json`): `game-kit.test.mjs` replays every starter script
through a gateway that answers only the next recorded step, so a module's call must be that
step's method and arguments from that step's player. A starter change rewrites the record in
ck-exec; copy it here on the same tier, and CrowdyCPP and CrowdyPy copy it too.
`test/e2e/game-kit-local.test.mjs` runs the kit against a ck-exec local cluster
(`CROWDY_KIT_LOCAL_*`, `CKX_BIN`, `CKX_CONNECT_SEED`), and `test/e2e/game-kit.test.mjs` against
a tier as a throwaway org admin (`CROWDY_E2E_THROWAWAY_OWNER=1`, `CROWDY_PROVISIONING_TOKEN`):
`kit.topology` composes the session and npcs starters, builds them on the platform (81 s on dev,
2026-10-15) and deploys them, and two players play them. Kit types are the hubs' MessagePack
maps as they arrive (snake_case fields), the same in all three SDKs. Without options
`client.kit(appId)` now returns one kit per app. **Also a fix in `ExecConnection.call`:**
under `useBigInt64` the MessagePack encoder wrote a `number` of 2^32 or more as a float, which
hubs' integer fields refuse (timestamps, player ids); `execWireIntegers` sends them as 64-bit
integers. Found by the kit's local-cluster run. CrowdyCPP and CrowdyPy mirror the kit (their
parity gates scan `src/kit/**`). The embedded authoring index is cks-game-api `dev`'s after its
ckx-sdk 0.10.0 re-pin (#532: 608 symbols, `core` and `alloc` included); the copy here had last
been synced at ckx-sdk 0.7.0, so Studio's editor completed neither `kit`, `testing` nor `limits`.

**18.10.0: bans, the access-ended close, and the block and ban codes (2026-10-13).** The
operator's rule: suspending or blocking a player cuts every access path in scope.
`channels.ban` / `channels.unban` and `teams.ban` / `teams.unban` (the `manage_members`
permission; a ban refuses join, request and add with `GROUP_MEMBER_BANNED` until unbanned) need
the Game API release after v2.43.1 (cks-game-api #514) on the tier. `ExecConnection` treats a
close with `EXEC_CLOSE_ACCESS_ENDED` (4403, ck-exec 0.16) as final: no reconnect, pending calls
fail `Denied`, and `onAccessEnded(listener)` hears the host's reason. `accountBlockedOf`
(`ACCOUNT_BLOCKED`, with `blockedUntil` for a timed block) and `groupMemberBannedOf` read the new
refusals. `blockAccount`, `unblockAccount` and `accountBlock` are super-admin fields: on the
platform-only list, not wrapped. CrowdyCPP mirrors the bans, the codes and the close.

**18.9.0: the input log says what it lost, and when to retry (2026-10-10).** Selects
`InputLogSession.missingRecords`, so it needs the Game API release after v2.40.2 (cks-game-api
#497 to #499) on the tier: merge it once that release is deployed on `dev`, with `schema.gql`
re-synced from `dev`'s. Docs only otherwise: the end reasons `logging_off`, `shutdown` and
`paused`, `INPUT_LOG_TEMPORARILY_UNAVAILABLE` and `INPUT_LOG_RATE_LIMITED` (retryable, same
cursor; a read over its share waits for the earlier one first), cursors bound to their session,
the funds refusal's amounts, the paging loop on `hasNextPage` with a back-off (MIGRATION.md; the
18.6.0 example stopped early), and the README's server-compatibility table. No new method, so
CrowdyCPP and CrowdyPy have no surface to mirror; they port `missingRecords` from this release's
dev tag. (Drafted as 18.8.0, which #225 took for `ExecBuild.sdkVersion`.)

**18.8.0: `ExecBuild.sdkVersion` (the Minecraft mod's updated asks, 2026-10-10).** The
`ExecBuildFields` fragment selects `sdkVersion`, the SDK version the platform compiled a build
against; the `ExecBuild` type and the mapper take it from the fragment. Needs ck-api v2.40.2
(older APIs refuse the selection in every build call).

**18.7.0: voice helpers, channel audio, opcode 140, wide voxels, self-echo, pause and access
refusals (the Minecraft mod's platform asks, 2026-10-10).** Needs the ck-api release after v2.39.0
(the token mutations select `runtimeGate`) and Buddy v0.37.0 for channel audio and the voxel echo.
`media/voice-frames.ts` is an optional voice payload convention: a 10-byte
header (version 1, codec 0 raw / 1 Opus 48 kHz / 2 µ-law 8 kHz, `u16` seq, `u32` timestamp,
frameMs, talk-spurt flags), `VoicePacketizer` and `VoiceJitterBuffer` (per sender key; 60 ms
target delay, gaps, late drops, 64 frames a sender, starts over on a talk spurt or 200 ms of
silence). `test/unit/fixtures/voice-frames.json` is the case set CrowdyCPP copies byte for byte
(`tools/parity/fixtures/voice-frames.json`, held to the pin by its parity test) and replays: a
behaviour change edits the fixture and both replays. No codec ships; browsers use WebCodecs.
Opcode 140 (`GENERIC_SPATIAL_1`) reaches `genericSpatial` (handler, bus key, metrics kind) on the
**binary relay only**: the GraphQL union has no member for it and nothing was added to the schema.
`ChunkStore` keeps an edit the one-byte 16³ grid cannot hold (type outside 0-255, position outside
0-15) in `CachedChunk.overlay` instead of truncating or aliasing it, and `createGridHostCalls`
takes `voxelBounds` (default 0-15 / 0-255). Channel audio: `udp.sendChannelAudio` (opcode 35 =
opcode 17's builder with type 35, `serializeChannelFrame` in `binary-wire.ts`, else the mutation)
and opcode 36 parsed like 18 into `ChannelAudioNotification` (handler / bus key `channelAudio`).
`ChannelAudioNotification` is the generated union member (cks-game-api `feat/mc-platform-asks`
added it to `udpNotifications`); `UdpNotifications.graphql` selects it, so the GraphQL transport
reaches the same `channelAudio` handler and the subscription needs a game API that has it. UDP
error 33 is `APP_PAUSED`.
`assertVoxelEdit` is the one int16 / 1,024-byte state check for `sendVoxelUpdate` and
`ChunkStore.setVoxel`. `ChunkStore` keeps pending local edits per voxel until echoed, refused or
timed out (10 s; undone since 18.30.0); since 18.31.0 an echo confirms its edit and a foreign
edit in between becomes the voxel's confirmed value under it
(`test/unit/chunk-store-echo.test.mjs`). `errors.ts` adds `actorExistsOf`, `accessRefusalOf`,
`appPausedOf`, `isAppPaused`; `portal.ts` selects `runtimeGate` (identity path: security review
before the PR). CrowdyCPP 0.60.0 mirrors all of it; its wire_test and
`test/unit/channel-audio.test.mjs` pin the same opcode 35 bytes.

**18.6.0: the input log (2026-10-09).** `client.inputLog.sessions` / `messages` wrap cks-game-api's
`inputLogSessions` / `inputLogMessages`: the client inputs recorded for an app with replay logging on
(`App.replayLoggingEnabled`, now selected on every app read and set with `apps.update`). Both are game
plane (app-scoped token, the app's datacenter): a player reads their own, `manage_apps` reads every
session. A messages page can be short while `hasNextPage` is true, so the docs say to keep paging.
Turning logging on is refused with `INPUT_LOG_FUNDS_NEEDED` without a spendable wallet or a billing
exemption. The schema is cks-game-api's input-log branch; release it only after that merges to `dev`
and re-sync from `dev`'s `schema.gql`.

**18.5.0: distance-limited channel messages (2026-10-09).** `udp.sendRangedChannelMessage` wraps
cks-game-api's `sendRangedChannelMessage` and, on the binary relay, serializes Buddy's opcode 32
(`serializeRangedChannelMessage`): a channel publish that only members with a live actor within
`maxDistance` chunks of an origin chunk receive (Euclidean between chunk coordinates, boundary
included, 0 to 2147483647). Members receive the ordinary `channelMessage` notification, so an older
SDK on the receiving side needs nothing. It needs ck-api with the mutation and Buddy v0.35.0; an older
Buddy drops opcode 32 silently. The uplink fixture comes from cks-game-api's generator, and the golden
vector in `binary-wire.test.mjs` is the one Buddy, CrowdyCPP and CrowdyPy pin. The schema is the game
API's branch with the mutation (it also carries `dev`'s rate-card bands).

**18.4.1: graphql-codegen 7 (2026-10-09).** Dependabot #215's majors (codegen cli 7, typescript 6,
typescript-operations 6, typed-document-node 7). Codegen writes two files now (see `codegen.ts`), and the
generated documents are unchanged. Thirteen operation-result types lose an optional `__typename` the
operations never select (MIGRATION.md, 18.4.1). The schema types are unchanged.

**18.4.0: the terms and age gate (2026-10-07).** ck-api `v2.35.0` (cks-game-api #437) refuses a
gameplay token with `LEGAL_ACCEPTANCE_REQUIRED` until the player's consents are stored.
`client.auth.recordPlayerConsents` and `playerLegalAcceptance` wrap the two new player fields,
`auth.register` takes `acceptLegal` / `attestAgeOfMajority`, and `isLegalAcceptanceRequiredError`
reads the refusal. `recordPlayerConsents` records a person's agreement, so it is for a client that
showed its own checkboxes; our own scripts call the GraphQL directly. The schema is cks-game-api
`dev`'s after #437. CrowdyCPP mirrors it.

**18.3.0: a game answers the page-held host calls (#178, 2026-10-07).** `createGridHostCalls`
routes 21 client-only calls (input, the player's own body and sends, mod-owned actors, the
scene, presentation) to a `local.page(fn, args)` hook, and refuses each as not offered when the
game has none; `clock` is answered locally. Default-deny is unchanged: every other name still
falls to `GridHostCallRefused`, and no account, auth or out-of-grid call was added. The
grid-box limits are the page's to enforce (the-construct's `modChunkRuntime.ts` checks them).

**18.2.0: `ChunkStore` keeps the voxel edits it hydrated (OI-2026-10-02-006, 2026-10-03).**
Since ck-api `dev/v2.33.0` (cks-game-api #445) every voxel edit recorded for a chunk (a hub's or
mod's `world.set_voxels`, `updateVoxel`, realtime voxel updates) comes back only in `getChunk`'s
`voxelStates`; the bulk load's `voxels` hold none of them, so a store shows them only when it
hydrates (`hydrateVoxelStates`, on with a `voxelStateCodec`). `ensureAround` used to apply every
chunk the bulk response returned, also one it had already loaded and hydrated, which put the
stored grid back over the edits and never hydrated it again: a hub's block vanished as soon as
the player crossed into a new chunk, and so did realtime merges. A loaded chunk now keeps its
cache. `hydrate` also puts the edits on a chunk stored with `voxels: null` (it dropped their
types), and an entry without a state clears the cached state there. CrowdyCPP 0.56.0 selects
`voxelStates` in its one bulk load instead.

**18.1.0: open grids, and where a connect token may go (the W5 review's SDK follow-ups,
2026-10-01).** `client.gameApps.setOpenPermissions` / `openPermissions` wrap cks-game-api #436's
`setGridOpenPermissions` / `gridOpenPermissions` (ck-api `dev/v2.31.0`, `manage_apps`): since
#436 a zone everyone may build in must grant `update_voxel_data` itself. `client.exec.connect`
and `connectAsDeveloper` dial only a gateway `execGatewayRefusal(gameApiUrl, gatewayUrl)` passes
(`wss:` under an `https:` game API, the game API's estate or the default origin's, loopback for
a loopback game API; the cases are `test/unit/fixtures/exec-gateway-cases.json`, which
CrowdyCPP copies). Under Node's `ws` a gateway's `HTTP 401` is `Denied` with its body as the
reason (`unexpected-response`), and 4401 still is; a browser cannot read a refused upgrade.
`test/e2e/open-grid-and-exec-gateway.test.mjs` runs both against a tier as a throwaway org admin
(`CROWDY_E2E_THROWAWAY_OWNER=1`). The schema is cks-game-api `dev`'s after #436.

**18.0.4: `ChunkStore` drops a refused write-back (P3 W5 review B, 2026-09-29).** `updateChunk`
refuses a visitor on someone else's plot or a closed wilderness, so a store that retried forever
would hammer the API for the rest of the session. The store drops a refusal at once, retries
what can clear five times with backoff, and reports both through `onWriteBackFailed`;
`flush()` resolves with what it dropped. Also `App.wildernessWritesOpen` (cks-game-api #434) on
the app reads and `apps.update`.

**18.0.3 lets a player take back a CLIENT half (OI-2026-09-28-001, 2026-09-29).**
`exec.revokeClientModConsent` / `revokeAuthorTrust` wrap cks-game-api #431 (ck-api
`dev/v2.28.0`); `ExecClientHalves.revoke(modId)` and `forgetAuthor(authorId)` stop what runs and
take the agreement back (a trusted half's revoke drops the trust and re-consents the author's
other running halves). A game puts both controls beside each running CLIENT half.

**18.0.2 is the P3 W5 client security review (2026-09-29; MIGRATION.md has the list).** A
CLIENT half is someone else's code in the player's browser, so the page holds it to rules its
consent never waived: `createGridHostCalls` answers `grid_permission_check` only for the four
code-permission keys (`GRID_PERMISSION_CHECK_KEYS`, OI-2026-09-28-004) and refuses any other
key, sends a half's spatial and channel messages as `clientHalfActorUuid(gridId, name)` (never
a uuid the half names), and takes `voxel_set` voxels 0-15 of type 0-255; the broker refuses a
chunk named a second way (`chunk`, `chunk_x`, …); the glue caps what it copies out of a module
(`GLUE_HOST_CALL_REQUEST_MAX_BYTES`, `GLUE_STATE_MAX_BYTES`, `GLUE_INVOKE_REPLY_MAX_BYTES`);
the agent's `studio.draftTest` needs the page-side `confirmLiveDeploy` (`mode: 'draft'`),
because on ck-exec a draft test deploys the mod to the grid like a live deploy. A game router
must route on the fields the broker checks (`x`/`y`/`z`, `chunkX`/`chunkY`/`chunkZ`).

**18.0.0 removes the legacy engines' SDK surface (P3 W2, HS-42, 2026-09-28): it lands on `dev`
with the game API's deletion (cks-game-api #417, ck-api `dev/v2.27.0`).** Gone:
`client.gameModel`, `client.compute`, `client.playerModel`, **`client.playerCompute`** (its
CLIENT module path too), **`client.operator`** (it held only the compute ceilings) and
`playerWallet`'s WASM policies; the Game Kit's blueprints, `kit.deploy`, engines and
model-backed helpers (`client.kit(appId)` keeps `social`; `kit/wire.ts` and
`runOptimisticAction` stay); World Stores' `model` mirror; Studio's model lint; `GridScope`'s
`sessions`, `model` and `compute`; the marketplace's player-code listings and grid attachments
(`gridClientMods`, `consentGridClientMod`, `trustGridAuthor`, `clientArtifact(Bytes)`); and
Crowdy Studio's `'player-compute'` engine for both targets (`mods` is required; `serverEngine`,
`playerCompute`, the Runs panel, `state.usage` and the pairing control are gone). Each
replacement is ck-exec's: hubs and spokes, mods, and a mod's CLIENT half (MIGRATION.md has the
map; the docs' [from the legacy engines](https://docs.dev.crowdedkingdoms.com/exec/from-the-legacy-engines)
page the reasoning). **The player runtime runs CLIENT
halves only:** `PlayerCodeBroker` needs `artifactHash`, `fuelPerDispatch` and
`consentedHostCalls`, the allowlist is `EXEC_CLIENT_HOST_CALLS` (`ALLOWED_HOST_CALLS` is gone),
the glue refuses a module without the `ck_fuel` meter and offers only `EXEC_CLIENT_ABI_IMPORTS`.
**New in 18.0.0 (the P3 W1 review's findings):** a CLIENT half's `crowdy::log` lines reach
`onLog` (broker, `ExecClientHalves`, `startGridMod`; 20 a second, 1,000 characters, Studio's
Logs shows its preview's), the page can call its `handle_invoke` (`invoke`), and
`createGridHostCalls` answers `avatar_state_get` and `grid_permission_check` from the game's
knowledge (`local.avatarChunk`, `local.gridPermissionKeys` + `userId`). **Kept, because the game
API keeps their fields:** tier features (in `client.appAccess`), grid claims and the app-admin
marketplace fields. It needs ck-api `v2.24.0` for exec (as 17.14.0) and `v2.25.1` for Studio's
CLIENT projects. The embedded authoring index is cks-game-api `dev`'s after #417 (`ckx-sdk`
and `crowdy-client-sdk`, 338 symbols); the host catalog is unchanged. **The release's
`schema.gql` is cks-game-api `dev`'s after #417** (`schema:sync:paths`); a 17.x SDK against
`v2.27.0` fails every legacy call as a GraphQL validation error. [MIGRATION.md](MIGRATION.md).

**17.14.0 adds ck-exec CLIENT halves (cks-game-api #422, P3 W1, HS-40, 2026-09-27).** A mod
may carry browser WASM from one `crowdy-client-sdk` crate, which its grid serves to visitors who
consent to it or trust its author. `client.exec`: `modClientBuild` (a build of `kind` `client`,
polled with `modBuildStatus`), `modClientDeploy` / `modClientDelete`, `gridClientMods` (both
capability summaries parsed beside their JSON), `consentClientMod`, `trustAuthor`,
`modClientArtifact` and `modClientArtifactBytes` (recomputes the SHA-256 with WebCrypto and
refuses bytes that differ from `digest`, or a CLIENT ABI other than 0, as `CrowdyProtocolError`).
`ExecBuild.kind`, the artifacts' capability fields and the listings' `client*` fields are in
the shared fragments, **so 17.14.0 needs an API with #422 for every exec build and listing
call**: deploy the API first. `ExecClientHalves` (`src/grid-mods/exec-client-halves.ts`) is the
game-side runner, the exec twin of the-construct's `runConsentedGridMod` + `ClientModLifecycle`:
keyed by `modId` + `digest` + `capabilityHash` (+ tick interval), one prompt per author or per
mod, a module cache by digest, `NOT_FOUND` / `RATE_LIMITED` backoff. `PlayerCodeBroker({ engine:
'ck-exec' })` allows exactly `EXEC_CLIENT_HOST_CALLS` (the client catalog less the `model`
group, `sessions_list` and `grid_state_*`, what crowdy-client-sdk calls) and the glue offers
exactly `EXEC_CLIENT_ABI_IMPORTS` and requires the `ck_fuel` meter; the broker also refuses
calls outside `consentedHostCalls` (the served summary's `hostFunctions`, required with
ck-exec), since the build derives the summary by a byte scan that a name assembled at run time
escapes. The default engine, `'player-compute'`, keeps the legacy catalog until 18.0. Crowdy Studio's CLIENT target runs on
ck-exec with `serverEngine: 'ck-exec'`: a crowdy-client-sdk starter, `modClientBuild`, attach to
the project's mod, consent as its author, and a preview from the served artifact; a CLIENT-only
project rides the mod named for its CLIENT module and deploys the mod starter under that name
when the player has none (and says so in the build log). The legacy client-mod methods in
`marketplace.ts` and `GridScope.compute.clientMods` are `@deprecated` (superseded). The schema
is cks-game-api `dev`'s after #422 merged (`schema:sync:paths`).
`test/unit/exec-client-runtime.test.mjs` runs a real CLIENT half when `CROWDY_EXEC_CLIENT_WASM`
names one (Studio's starter built with cargo, `instrument` and `wasm-opt`, as the API builds it).
**The Studio authoring index is generated in cks-game-api**
(`compute-toolchain/scripts/generate-authoring-index.mjs`) and embedded here byte for byte
(`authoring-index:drift -- --source ... --write`, then `authoring-index:generate`); 17.14.0's
still held only the legacy compute SDK and game kit, and 18.0.0 embeds the one #417 generated
from `ckx-sdk` and `crowdy-client-sdk`. [MIGRATION.md](MIGRATION.md).

**17.13.0 adds ck-exec observability to `client.exec` (ck-api `v2.22.0`, 2026-09-26).**
`endpointStats(appId, { nodeType, sinceMinutes })` (`execEndpointStats`: calls per endpoint by
outcome, latency over `timedCalls`), the `flow` filter on `logs` and `flow` on each
`ExecLogLine` (32 lowercase hex, null outside a call), and `manifestJson` plus a parsed
`manifest` on `versions`. `CrowdyExecError` gained `rateLimited` and `retryAfterMs`: a gateway
refuses a player's calls over 120 per 10 s per app and host as `Busy` with "rate limited: …;
retry in N ms". The SDK retries only a closed connection or `Moved`, never `Busy`. The
schema came from the dev game API (`schema:sync:paths` with cks-game-api `dev`'s
`schema.gql`), so these fields exist only in a `-dev.N` build until ck-api promotes them.

**17.13.0 also runs Crowdy Studio's SERVER target on ck-exec by default
(2026-09-26, P2 W9, #186).** The embed's `serverEngine` defaults to `'ck-exec'` when the client has
`exec`; the controller and `mountCrowdyStudio` take `serverEngine` too (default `'ck-exec'`
with `mods`, else `'player-compute'`, which stays selectable until the legacy deletion).
On ck-exec, `createProject` starts the SERVER target from `mods.modStarter` (`execModStarter`)
instead of the `crowdy-compute-sdk` crate, Invoke calls the mod over an exec connection, Logs
read `modLogs`, and Runs and a SERVER-only project's usage no longer read player compute.
`CrowdyStudioMods` grew `modStarter`, `modLogs` and `connect`. The CLIENT target stayed on
legacy player compute in 17.13.0 (`playerComputeDeploy` target CLIENT, `playerComputeArtifact`,
refused with `ENGINE_SWITCHED_OFF` where player compute is off); 17.14.0 moved it to ck-exec
CLIENT halves, and `serverEngine: 'player-compute'` still keeps both targets legacy.
[MIGRATION.md](MIGRATION.md).

**17.12.0 adds ck-exec mods to `client.exec` (dev-tier preview, 2026-09-25, P2 W7).** A mod is
a player's code on a grid they own, the node type `mod:<name>` (`execModType`) keyed by the
grid id, which players call through an `ExecConnection` like any node. `modBuild` /
`modBuildStatus` / `waitForModBuild` build one crate (one build at a time per player,
`write_server_code` in the app); `modDeploy`, `modSetEnabled` (on needs `run_server_code` and
the app's code admission), `modDelete`, `mods(appId, gridId)`, `myMods` and `modLogs` are the
owner's; `modPublish`, `modListings`, `modUnpublish` and `modInstall` are the marketplace
without payments. For developers: `appMods`, `modSwitches` and `modSetSwitch` (the kill
ladder, `ExecModScope`). The schema came from the game API's mods branch (`schema:sync:local`,
cks-game-api #406). Crowdy Studio's SERVER target can run as a mod: the controller's `mods`
option (the embed's `serverEngine: 'ck-exec'`, which passes `client.exec`) builds the project's
server crate with `modBuild`, deploys it to the grid and enables it, with no client pairing;
the server module name must be a mod name. Without it the SERVER target stays on legacy player
compute (the default until W9 switches it off); the CLIENT target is unchanged.

**17.11.0 adds ck-exec builds to `client.exec` (dev-tier preview, 2026-09-25, P2 W6).**
`starters(appId)` wraps `execStarters`: the four starter crates (world tick, matchmaker,
sessions, NPCs and mobs) and a parsed `manifest` whose types name their crate. `build(appId,
crates)` wraps `execBuild` (each crate's `files` as a path map or the starters' file list),
`buildStatus` wraps `execBuildStatus`, and `waitForBuild` polls it until the build succeeds or
fails. `deploy` takes a `buildId`, and a type may name a `crate` of it instead of passing
`wasm`. `starters` and `build` need `manage_compute`; `buildStatus` needs
`view_compute_diagnostics`. The schema came from the dev game API (`schema:sync:local`, ck-api
`v2.18.0`).

**17.10.0 adds ck-exec operations to `client.exec` (dev-tier preview, 2026-09-25, P2 W5).**
`connectAsDeveloper(appId, { nodeType, key })` (and `developerEndpoint`) wraps
`execConnectAsDeveloper`. It needs your own session with the org's `manage_compute`, not an app
token, and its calls reach any node type as `Caller::Developer`; it reconnects like `connect`.
Also `logs(appId, { nodeType, key, maxLevel, before, limit })`, `instances`, `versions` and
`status` (`view_compute_diagnostics`), and `activateVersion(appId, version)` and
`setEnabled(appId, enabled, nodeType?)` (`manage_compute`). The schema came from the dev game
API again (`schema:sync:local`, ck-api `v2.17.0`).

**17.9.0 adds `client.exec`, ck-exec's client (dev-tier preview, 2026-09-25).**
`src/domains/exec.ts`: `connect(appId, { nodeType, key })` calls `execConnect` with the app
token and opens a WebSocket to the host's gateway; `ExecConnection` does calls, subscriptions
and pings in the binary client protocol of ck-exec's `ckx-proto/src/client.rs`, MessagePack
payloads (`@msgpack/msgpack`, a new dependency), reconnects with a fresh `execConnect` when the
socket closes and renews subscriptions, and retries a call once after a lost connection or a
`Moved` reply. `deploy({ appId, root, types })` wraps `execDeploy`. The schema sync came from
the dev game API (`schema:sync:local`), so `execConnect` / `execDeploy` exist only in a
`-dev.N` build until ck-api promotes them. `test/unit/fixtures/exec-client-frames.json` is a
copy of ck-exec's `crates/ckx-proto/tests/client-frames.json`: a protocol change updates both.

**17.6.0 tracks Buddy `v0.30.0` (2026-09-20): one HMAC per downlink bundle, opt-in.**
The binary relay sends `CLIENT_CAPABILITIES` (29; `serializeClientCapabilities`, the
long-spatial layout with a `u32` flags word at offset 68) on every `ready` and every
15 s after (`advertiseCapabilities` / `capabilitiesIntervalMs` on `BinaryRelayConfig`;
the repeat covers a token refresh or a relay-side Buddy migration, both of which reset
the server's per-slot record silently). A Buddy at v0.30.0+ then sends
`MESSAGE_BUNDLE_SIGNED` (30): the bundle framing, members with `containsAuth = 0`, and
one trailing 32-byte HMAC over the datagram. `parseRelayFrame` strips the tail and
walks; this SDK does not verify downlink HMACs (it never did). Older Buddies ignore 29
and keep sending per-member forms, which still parse. Tests count frames: the
bundling tests set `advertiseCapabilities: false`; the capability frame has its own.

**17.5.0 tracks the bulk-container release (ck-api v2.6.0, PRs #346–#349, 2026-09-16):**
`containers()` pages for real (omitted `limit` = 200, max 1,000, `BAD_REQUEST`
above; the document now forwards `bindingKey`), `containerStates({ appId,
containerIds })` is the bulk twin of `containerState` (max 500), `seed` carries a
per-container `bindingKey` (admin-instantiable or bind-policied types; an existing
row is adopted only if its owner matches) and a per-type `scope: 'session' | 'app'`,
`createSession({ seedFromApp })` stamps the app's keyed template rows into the new
session (template types must be admin-instantiable or bind-policied; max 2,000
rows; `GmSession.seededContainerCount` on the create response only), and
`kit.matches.create({ seedFromApp })` forwards it. Seeded copies of an ended
session are dropped by the server after the tier's retention window (7 days on
every tier since 2026-09-16; only the stamped copies, never hand-made rows).
[MIGRATION.md](MIGRATION.md).

**17.4.0 exposes the game-model session system (ck-api PR #319 on top of v2.3.0, 2026-09-14):**
`client.gameModel` gains `leaveSession`, `setSessionAdmission`,
`transferSessionHost`, `endSession`, `sessionSnapshot`, `sessionEvents`,
`sessionInspect` and the `sessionChanged` subscription; `GmSession` carries
`admission` / `maxParticipants` / `participantCount` / `hostUserId` / `hostTerm` /
`revision` / `endedAt` / `endReason`, and the join result is the roster row
(`state`, `incarnation`, `actorUuid`, ...). Two rules a caller must know:
`leaveSession` REQUIRES the `incarnation` the join returned (a superseded client
cannot remove the one that took over), and **presence is the player's Buddy
actor** -- a participant with no fresh actor in the app after the join grace
window is expired by the server, and an empty session is abandoned after its
timeout. Pass `actorUuid` on join only with the uuid the client actually
replicates with (`session.self.uuid`), never the match kit's channel-ping uuid.
A session created with `presence: 'none'` opts out of the rule (its exits are
leave, end and the empty timeout); `kit.matches` creates with it, because a kit
match never replicates an actor, and therefore owns those exits itself:
`kit.matches.leave(match)` (incarnation remembered from create/join) and
`finish()` ending the backing session are new in 17.4.0 (`finish()` reports the
session end as `sessionEnd: 'ended' | 'already_ended' | 'forbidden'` rather than
throwing on a caller `end_match` admitted but the session did not).
Wrappers are thin: branch on `CrowdyGraphQLError.code` (`SESSION_FULL`,
`SESSION_LOCKED`, `SESSION_CLOSED`, `SESSION_ENDED`, `SESSION_NOT_PARTICIPANT`,
`SESSION_TARGET_NOT_PARTICIPANT`, `SESSION_INCARNATION_STALE`,
`SESSION_HOST_TERM_STALE`). The `sessionChanged` push is per datacenter; the
events table (`sessionEvents`) is the record. `schema.gql` matches ck-api
v2.4.0, which is on all three tiers as of 2026-09-15 (published SDL on every
docs host). Numbered 17.4.0 because #158 took 17.3.0 while this was open.
**Known gap (2026-09-15):** `kit.matches.create` makes its match channel with
no `membershipPolicy`, so it inherits the app's channel default, which is
`invite`; a second player's `kit.matches.join` then fails at `channels.join`
("This group is invite-only"). Pre-existing; the kit e2e only passes on an app
whose channel default is `open` (the tier sandboxes were set so). Fix in the
kit (`membershipPolicy: 'open'` on the match channel), mirrored in CrowdyCPP.
[MIGRATION.md](MIGRATION.md).

**17.2.0 added third-party hosting on Crowdy Games (ck-api `v2.1.0`, 2026-09-14); it was
retired on 2026-10-29 and is dormant.** Crowded Kingdoms no longer hosts games: the games
site, its shell, the lobby and the content CDN are gone on every tier, and the hosting API
answers every write with `CONTENT_HOSTING_DISABLED` and every read with null or an empty
list. The surface stays in the package, marked `@deprecated` with its behaviour unchanged:
`client.hosting` and `uploadPublishFiles`, the Node subpath `@crowdedkingdoms/crowdyjs/hosting`
(`publishDirectory`, `manifestForDirectory`), and `EmbeddedHost` (`client.embeddedHost`,
`src/domains/embedded-host.ts`), the bridge `portal.signIn` used when a game ran inside the
shell's iframe (protocol v1). With no shell, `hello()` resolves null and `signIn` takes the
top-level flow, the hosted sign-in on the game's own origin. Removing the surface is a
breaking change and the operator's call; until then do not change its behaviour, and do not
document it as a way to ship a game. If the bridge is ever used again, keep its rules: it
trusts only `window.parent`, only a `returnUrl` on the hello's own https origin, and posts
`navigate` only to that origin; the shell honours only Studio `/authorize`. **The verifier
never leaves the game origin and the shell never holds a token.**
`test/unit/embedded-host.test.mjs` is the offline proof and still runs. Hosting mutations
were identity-session only. [MIGRATION.md](MIGRATION.md).

**17.3.0 (ck-api v2.3.0) adds the guided "Create repository on GitHub" path:** `githubNewRepositoryUrl` / `githubRepositorySlug`, `controller.createGitHubRepository()` (prefilled `/new`, bind input prefilled, PUSH_PROJECT default), `status.repositorySelection`. The App still cannot create a repository itself. Additive.

**17.0.0 tracks ck-api `v2.0.0`: a bound GitHub repository is the working tree, and
GitHub stays optional.** `CrowdyStudioProject.source` is `STUDIO` until the owner
binds a repository (`crowdyStudioGitHub.bind({ initial: 'PUSH_PROJECT' | 'TAKE_REPOSITORY' })`)
and `GITHUB` while bound; `files` are then the server's mirror at `github.sha` and
`client.crowdyStudio.saveProject` commits each changed file (`putFile` /
`deleteFile` with `expectedCommitSha`) — the controller never learns which path
ran. Push / Pull / autosave-push and the SDK's own `crowdy.json` parse are gone
(`layout()` is the grammar). `playerCompute.deploy` takes `projectId` (+
`commitSha` for GITHUB); `sourceFilesJson` is gone — no client body is compiled.
Bridge protocol v3 carries `source` / `githubSha`. **Token rule for games:** the
default `client.crowdyStudioGitHub` is the app-token client that plays; the API
scopes every GitHub field to that user's own projects, so a game needs no identity
session for GitHub and a third-party game must never read one. Only hosted
first-party Studio passes the embed's `github:` option. [MIGRATION.md](MIGRATION.md).

**16.2.0 completes the ck-api `v1.100.x` sync that 16.1.0 started:**
`AppPlayerUsageRow.chargedMicrousd` is selected, `playerWallet.appMarkupAccruedMicrousd()`
wraps `appPlayerMarkupAccruedMicrousd` (`appMarkupAccrued()` is deprecated —
cents truncate), and `schema.gql` matches ck-api `dev` exactly. 16.1.0's
snapshot predated the review-fix commit that added those two fields.

**16.1.0 tracks ck-api `v1.100.x` (lossless billing ledger):** org and player
wallets expose `balanceMicrousd` / `holdsMicrousd`, transactions
`amountMicrousd` / `balanceAfterMicrousd` (the cents fields stay, deprecated —
they are the micro-USD rounded down, not what was charged). Schema sync and
codegen only; no runtime behaviour change.

**16.0.0 replaces Crowdy Agent with the DeepSeek Harness in-browser pane (`crowdy-dsh`):**
The bespoke ck-api orchestrator transport (`client.crowdyStudioAgent`,
`@crowdedkingdoms/crowdyjs/agent`), the Crowdy Agent dock (`agent-dom-shell.ts`),
and the lease-based game control machinery (`PlayerControlGate`,
`AgentControlBanner`, `AgentControlLeaseManager`, browser tool handlers) are
removed. Crowdy Studio mounts the in-browser DeepSeek Harness via the `dsh`
option on `createCrowdyStudioEmbed` and `mountCrowdyStudio`. The harness runs
in a Web Worker in the player's browser, edits the open project through the
game API (or the bound GitHub repo), and calls the metered model endpoint
(`POST /v1/model/chat/completions`) with the player's own app token. New entry
`@crowdedkingdoms/crowdyjs/crowdy-dsh` exposes `CrowdyStudioDshPane`,
`StudioDshBridge`, `CrowdyStudioDshTransport`, and the bridge protocol.
`@crowdedkingdoms/crowdyjs/player-host` is retained as an observation-only
contract (`PlayerHostAdapterV1.observe`).

**15.12.0 drops paid player-code commerce and grid sales from the SDK.**
`client.marketplace` keeps free publish / acquire / install / consent / claim.
`purchaseGrid`, `createGridListing`, `gridListings`, `setListingPricing`,
renew/top-up/refund, seller onboarding/payouts, and the risk queue are gone
with the GraphQL documents — the schema no longer has those fields.

**15.11.0 tracks ck-api `v1.96.0` (Crowdy Studio GitHub repos):** `client.crowdyStudioGitHub`
is a transport on the ONE session (`status`, `connectUrl`, `repos`, `bind`, `unbind`,
`setAutosave`, `tree`, `getFile`, `putFile`); reads and writes carry only
`(appId, projectId)` and the API resolves the bound repository. The Studio settings
pane grows a "GitHub repository" card (Connect, Bind `owner/repo@branch`, Unbind,
Push, Pull, Refresh, and an "Also push autosaves" toggle that is **off by default**).
Pull is always explicit and refuses over unsaved edits. No second endpoint, no
second session, no `loginStudioLocal`. Card hides when the tier has no App.

**15.10.0 (no ck-api dependency):** `portal.completeEntry` returns `null` when
the query carries `github` / `installation_id` / `setup_action` — a GitHub App
callback is never spent as an Overworld portal code. `CrowdyStudioAgentController`
resumes the last matching BUILD session on Studio mount instead of creating an
empty one each time (`session-resume.ts`, `sessionMemory` option). Agent error
redaction, trailing-slash strip, and starter module slug are linear scans
(CodeQL `js/polynomial-redos`). No GitHub or DSH surface ships in this
version; see the wrapper `studio-github-program/` design before adding one.

**15.9.0 tracks ck-api `v1.93.0`:** `gameApps.nearbyGrids` (player-safe bounds),
codegen for `player_joined` / seed upsert / `now()`, and Studio ops select
`bindPolicyJson` on container types (authoring surface; no live Titan Assault
policy writes). Package version stays bare (`15.12.1`) — the publish tag adds
`-dev.N` / `-test.N`.

**15.12.1** is a dependency-only patch: DOMPurify 3.4.15, `ws` 8.21.3,
`graphql-ws` 6.2.1. `web-tree-sitter` stays on 0.26.11 (0.27 breaks the Monaco
worker). No API change.

**15.8.0 papercuts:** `ChunkStore.setVoxel` without `state` omits
`voxelState` (no more `''`); starter `Cargo.toml` includes `serde_json`;
`refreshGameplayToken` waits for in-flight `sendActorUpdate` and new UDP
sends wait for an in-flight rotation. CLIENT `on_tick` still needs
`tickIntervalMs` — the README minimal example now sets it.

**15.7.0 tracks ck-api `v1.89.0`: invoke policies apply to app admins.**
`gameModel.invoke` gains the optional administrative `bypassPolicy` input and the
`policyBypassed` result field; nothing else changed. Until v1.89.0 a `manage_apps`
holder skipped every invoke policy implicitly, so a developer testing with their
own account saw policies that looked unenforced. GM tooling that depended on that
must now pass `bypassPolicy: true` (refused with `NOT_ALLOWED` without
`manage_apps`).

**15.6.0 adds hosted sign-in** (ck-api `v1.88.0`): `portal.signIn` /
`portal.handleSignInCallback`, `defaultHostedSignInUrl`,
`isHostedSignInRequiredError`, and the README's sign-in story rewritten around
"where does your code run". Nothing was removed; `auth.*` is unchanged for
first-party and non-browser callers. See the mental-model section below.

**15.5.0 added** webcam video and the server-announced departure (Buddy `v0.25.x`,
ck-api `v1.87.x`): `udp.sendVideoPacket` / `udp.sendVideoFrame`, the `video` and
`actorLeft` handlers, `ClientVideoNotification` / `ActorLeftNotification`, the pure
`media/video-frames.ts` (6-byte fragment header, `fragmentFrame`,
`VideoFrameAssembler`; the seven fixtures CrowdyCPP mirrors), and
`RemoteActorStore.remove` wired to `actorLeft` so `onLeave` fires the moment the
server says so rather than after the 12 s reap. Video is gated by `use_video_chat`
(bit 9), opt-in on the app's tier; the world grid follows the tier for it since
ck-api `v1.87.1`. On the GraphQL proxy a frame is a mutation PER FRAGMENT -- use
`binaryTransport` for live video. The wire contract is published under "Wire
formats" on docs.crowdedkingdoms.com.

**15.3.0 added** the ck-api v1.67 surface (`channel_name` on channel
notifications, the two `NOTIFICATION_CHANNEL_*` lint codes,
`NOTIFICATION_UNDELIVERABLE`, the two notification counters on
`GmAppDiagnostics`), the `kit/notifications.ts` builders, and a `quarantine`
field on `CrowdyModelRefusal`. **15.2.0** was the release before it.

**Do not hardcode consumer SDK pins here — they rot.** Ask
`npm view @crowdedkingdoms/crowdyjs dist-tags` for what npm serves, and in
Crowdy-Games use `scripts/ci/check-sdk-pins.mjs` /
`grep '"@crowdedkingdoms/crowdyjs"' */package.json` for what each game actually
pins. CrowdyCPP's parity pin is `crowdyjsParityTarget` in
`CrowdyCPP/package.json`, and CrowdyPy's is `[tool.crowdypy.crowdyjs]` in
`CrowdyPy/pyproject.toml` — read them there, not from this page. Both SDKs follow
this one's public surface under a strict parity gate, so a surface change here is
ported in CrowdyCPP and then CrowdyPy (which vendors CrowdyCPP's native core).

`dev/vX.Y.Z` / `test/vX.Y.Z` publish
`X.Y.Z-dev.N` / `X.Y.Z-test.N` to the `@dev` / `@test` dist-tags; only a `prod/`
tag moves `latest`. A dist-tag never moves back: `scripts/ci/resolve-npm-publish-version.mjs`
refuses a publish whose base version is older than the one its dist-tag serves (a
re-run that publishes nothing stays a no-op). The `publish` job runs in the
`npm-publish` environment, which admits only `dev/v*`, `test/v*` and `prod/v*` tags;
once npm's trusted publisher is bound to it, a run of an older `publish.yml` (one
queued for days, say) cannot publish at all. Consumers pin the EXACT prerelease for their tier — never a
caret, which cannot match a prerelease at all. `GameClientBootstrap` selects
`gameApiUrl`, `gameApiWsUrl` and `discoveryUrl`.

**TIER ALIGNMENT (hard rule for consumers).** A consumer branch may only
reference CrowdyJS artifacts from the **same** tier: Crowdy-Games / CrowdyCPP /
CrowdyPy `dev` → `@dev` / the `dev/` tag’s commit; `test` → `@test`; `prod` → `latest`.
Publishing `prod/vX.Y.Z` does **not** authorize bumping Games-`dev` or
CPP-`dev` to that plain version — those ladders promote separately
(`test`↔`test`, `prod`↔`prod`).

**15.0.0 IS A BREAKING MAJOR, AND THIS FILE DESCRIBED THE PREVIOUS ONE FOR A
DAY.** It **removed `devLogin`** and added **`auth.login` / `auth.register`**.
The SDK is **not passwordless**, and "dev bypass" is not a sign-in route on any
tier — `DEV_AUTH_BYPASS` is gone from all three. If you find either phrase still
written anywhere in this repo or in `cks-docs`, it is stale; the published SDK
pages were the last to be corrected. [MIGRATION.md](MIGRATION.md) is the
accurate account. Do not quote a version out of this paragraph:
`npm view @crowdedkingdoms/crowdyjs version`.

**15.1.0 finished that job one method deeper.** `login` and `register` were
wrapped and password MANAGEMENT was not, so the SDK could get a player a session
and then had no way to let them set or change the password behind it —
`requestPasswordReset`, `resetPassword`, `changePassword` and
`setInitialPassword` were all served by the API and wrapped by nothing, and the
surface test asserted two of them were absent. All four are wrapped now. They
are four rather than one because each is defined by what the caller has
**proven** (an emailed token, the current password, or the session);
`setInitialPassword` refusing an account that already has a password is the
load-bearing part, not an inconvenience.

Read [README.md](README.md) first. [MIGRATION.md](MIGRATION.md) covers breaking
changes. This file is the game-concept → API map the README does not repeat.

There is **one origin**. `managementUrl` / `client.management` were removed in
v14. The `cks-management-api` GitHub repo still exists (**archived**) but is
not a running service and is not a schema source; gameplay data lives in
**PostgreSQL + Citus** via `cks-game-api`, not galaxy.

## Repo orientation

- `src/domains/` — one file per sub-client. Doc comments there are the precise
  concept→API notes.
- `src/operations/<domain>/*.graphql` — GraphQL documents behind each method.
- `src/world.ts` — `client.world(appId)` facade.
- `src/stores/` — World Stores (`@crowdedkingdoms/crowdyjs/stores`); the core
  client never imports it. See the README.
- `src/kit/` — the Game Kit: the kit protocol, runtime, mirrors, topology and the starter
  hubs' modules (`modules/`, 18.11.0), `social`, the wire codecs (`kit/wire.ts`) and
  `runOptimisticAction`. The model-backed kit went in 18.0.0.
- `src/fleet-wire.ts` and `src/fleet/`: the fleet session, as its wire codecs (pure, in the root
  entry) and `FleetSession` over `node:dgram` (`@crowdedkingdoms/crowdyjs/fleet`, the only entry
  that opens a UDP socket; the core client never imports it). The golden bytes other SDKs
  copy are `test/unit/fixtures/fleet-v0.52-frames.json`.
- `schema.gql` + `src/generated/graphql.ts` + `src/generated/graphql-schema.ts` — committed artifacts. Refresh from
  the published SDL (`npm run schema:sync:prod` + `npm run codegen`); never
  depend on sibling repos at build time.
- `test/e2e` — live suites; they skip without `CROWDY_*`. Point
  `CROWDY_HTTP_URL` at the **tier's public origin** — the same value
  `CROWDY_DEFAULT_HTTP_ORIGIN` in `src/default-origin.ts` carries, e.g.
  `https://ck.dev.crowdedkingdoms.com` — and not at a single datacenter.
  This used to say `ck.<tier>.v7.cks-env.com`, the FLEET root. That was the same
  host on every tier until dev's root moved on 2026-08-25, and it was never the
  name a client is supposed to hold: an SDK test that dials an origin no
  customer is given proves the wrong thing works.

  **`CROWDY_HTTP_URL` ALONE IS NOT ENOUGH AGAINST A TIER, and the suite does not
  say so — it fails as if the server were broken.** Five things are required, and
  three of them have defaults or fallbacks that are right for the local smoke
  stack and wrong for every deployed tier:

  | variable | against a tier |
  |---|---|
  | `CROWDY_HTTP_URL` | `https://ck.<tier>.crowdedkingdoms.com` |
  | `CROWDY_OWNER_EMAIL` / `_PASSWORD` | `infra-cp/<tier>/org-admin/crowdedkingdomstudios` |
  | `CROWDY_OPERATOR_EMAIL` / `_PASSWORD` | `infra-cp/<tier>/admin/ck-operator` |
  | `CROWDY_TEST_APP_ID` | a real app id — **never leave this unset** |
  | `CROWDY_PROVISIONING_TOKEN` | dev and test only: the `harness` token, `infra-cp/<tier>/loadtest/provisioning-token-harness` (`.token`). Dev and test are staff-only, so the suite's new `crowdy-e2e-*@test.invalid` players are refused without it; sent on `register` only |

  plus the app's Studio-agent policy, which a rebuilt tier leaves fail-closed:
  `infra-control-plane/scripts/ops/enable-studio-agent.sh --tier <tier> --app-id <id>`.

  WHY THE TABLE IS WORTH THE SPACE. `CROWDY_TEST_APP_ID` defaults to `'1'`, and no
  deployed tier has an app numbered 1 — ids are Snowflake53 and sixteen digits
  long. Unset, the suite asks about an app nobody owns, and the answer is
  `Missing app permission 'manage_access_tiers'`, which reads as a broken
  permission model rather than a missing variable. On 2026-08-26 that presented as
  19 of 34 failing on dev and 21 on test, and survived a from-scratch tier rebuild
  — which is exactly the evidence that argues "it must be the server". With all
  five set, both tiers pass 33 with 1 skip.

  **ON A COLD-STARTED TIER THE OWNER AND THE OPERATOR ARE THE SAME ACCOUNT.** The
  org-admin secret survives a rebuild but names an account the dropped database
  took with it, so `infra-cp/<tier>/org-admin/*` will not authenticate until it is
  re-provisioned. Point both pairs at `infra-cp/<tier>/admin/ck-operator` and use
  an app that account owns. Prod after its 2026-08-27 rebuild: **38 pass, 1 skip.**

  **THE ONE SKIP IS `payments: ORG_WALLET_TOPUP checkout`, AND ON PROD IT MUST
  STAY SKIPPED.** It is gated behind `CROWDY_TEST_PAYMENTS=1` and is sandbox-only.
  Prod's `paypalEnv` is `live`, so setting that variable there moves real money. A
  skip normally deserves the same scrutiny as a failure; this is the case where the
  skip is the correct answer, which is why it says so in its own name.

- **`src/default-origin.ts` IS GENERATED PER BRANCH — NEVER HAND-EDIT IT.**
  `dev` carries the dev origin, `test` test's, `prod` prod's. Regenerate with
  `infra-control-plane/scripts/ops/sync-client-origins.mjs --write --tier <tier>`;
  `check-sdk-default-origin.mjs` refuses a file naming the wrong tier.

  **EVERY MERGE RESOLVES THIS FILE SILENTLY AND CAN GO EITHER WAY.** A back-merge
  from prod put `tier = 'prod'` on `dev`, and both promotions in the 2026-08-27
  cycle carried the source branch's origin onto the destination with **no
  conflict**. After any merge between branches, regenerate for the
  DESTINATION tier and run the gate. The SDK pins in `Crowdy-Games` are the same
  hazard for the same reason: git has no idea these files are per-branch.

  **AND IT DOES REACH THE REGISTRY — THIS PARAGRAPH USED TO SAY OTHERWISE.** It
  read "the published artifact was fine throughout; the BRANCH had drifted from
  what it had published," which held for 2026-08-27 and then stopped being the
  general rule. `15.4.0` was tagged while `dev` and `test` still carried prod's
  origin, so `@dev` and `@test` **published** artifacts declaring
  `ck.prod.crowdedkingdoms.com`, and every consumer of either tag that built a
  client with no explicit origin dialled production. Fixing the branches did not
  fix that; only `15.4.1` did. Do not read branch drift as harmless — a release
  cut during the drift window ships it.

  **Promote with the tool:** `infra-control-plane/scripts/ops/promote.mjs --repo CrowdyJS --from <tier> --to <tier>`
  regenerates this file for the destination tier (`--only crowdyjs`, so the
  CrowdyCPP checkout is never touched), resyncs `schema.gql` from `cks-game-api`
  at `origin/<to>`, runs codegen and `check:default-origin` as the PR will judge
  it, and opens the PR. The paragraphs below explain what it does and why; they
  stay true, and the gate stays the backstop.

  **THE PROMOTION THAT DOES NOT CONFLICT IS THE DANGEROUS ONE.** On 2026-09-02
  this hit CrowdyJS and CrowdyCPP on the same day, in the same release, both
  silently, both times putting `tier = 'test'` on `prod` — the tier where it costs
  the most, since `latest` is what an unconfigured production consumer resolves.
  Both were caught only by re-reading the file after a merge that reported no
  conflict.

  **The mechanism, measured in a scratch repository rather than reasoned about,
  because the reasoning here was wrong for a day.** This paragraph used to say the
  carry happens because resolving the `dev` → `test` conflict leaves `test` as the
  only side that touched the file. That is not it, and a lab reproduction says so:
  a promotion rewrites this file silently whenever **the merge base already holds
  the DESTINATION's value and the destination has not re-committed it while the
  source has.** One side changed, so git resolves it trivially and reports
  success. The wrong explanation mattered because it implied the risk lives at one
  particular rung; it does not.

  That measurement also killed the tidier-looking fix, twice over. **A
  `.gitattributes` merge driver cannot help.** Git never consults a merge driver
  for a one-sided change, and one-sided *is* the dangerous case — the driver
  logged zero invocations while the carry happened. And `.gitattributes` can
  *name* a driver but cannot ship it: `merge.<name>.driver` is local config, so a
  fresh clone reads it as unset and git falls back to its default silently. A CI
  runner has no driver at all.

  So it has to be an assertion, and now it is one. `npm run check:default-origin`
  runs on every push and pull request, judging the PR **base** so a promotion is
  refused before the merge rather than after; the same check runs in
  `publish.yml`'s `guard` against the tier the **tag** names, before anything is
  built; and after `npm publish` the workflow packs the dist-tag back down and
  reads what the registry actually serves. Reading the file by hand after a
  promotion is still a good habit, but it is no longer the only thing standing
  between a promotion and a wrong-tier release.

  One footgun in the generator itself: `sync-client-origins.mjs --write --tier X`
  writes **both** SDK working trees, CrowdyJS and CrowdyCPP, with no regard for
  which branch either one has checked out. Regenerating CrowdyJS for `test` will
  happily stamp `test` onto a CrowdyCPP checkout sitting on `dev`. Check
  `git status` in the sibling too, and revert what you did not mean to change.

## Core mental model: one endpoint, two tokens, two clients

1. Sign-in (`auth.login` / `auth.register`, magic link, or social/OIDC) yields an
   **identity session token** — account, studio
   admin, minting. Rejected for gameplay.
2. Gameplay needs a short-lived **app-scoped token** per game
   (`portal.mintAppToken` or the PKCE portal flow).
3. Build one identity client and one client per game. When `mintAppToken`
   returns `gameApiUrl` / `gameApiWsUrl`, point the game client at them.
4. `udp.subscribe(handlers, appId)` requires the appId and an app-scoped token.

**A BROWSER GAME ON ITS OWN DOMAIN NEVER CALLS `auth.*` (ck-api v1.88.0,
2026-09-08).** Step 1 is served only to first-party browser origins (Studio)
and to non-browser callers (no `Origin` header). From
any other browser origin the API answers `HOSTED_SIGN_IN_REQUIRED`
(`isHostedSignInRequiredError`). A customer's game does steps 1 and 2 in one
hop with **`portal.signIn({ appId, redirectUri })`** -> Studio `/authorize` ->
**`portal.handleSignInCallback()`**, which stores an app token; the player's
password is typed into Studio, never into the game. `signIn` derives the hosted
page from the API host (`ck.<tier>.` -> `studio.<tier>.`, `localhost:3000` ->
`:3001`; `defaultHostedSignInUrl`); the game's origin must be in the app's
`redirect_uris`, which is also what admits it to CORS. `beginEntry` /
`completeEntry` / `handleAuthorizeRequest` are the underlying steps and stay
(Studio's own `/authorize` page uses `handleAuthorizeRequest`). Do not write a
README example that calls `auth.login` from a game page; the-construct is the
reference consumer of the hosted flow.

## Game concept → API surface

| Game concept | API surface |
|---|---|
| Player presence & movement | `udp.subscribe` + `udp.sendActorUpdate`; `world(appId)`; World Stores `session.self` / `session.actors` |
| Client-side bookkeeping | `createWorldSession` from `@crowdedkingdoms/crowdyjs/stores` |
| Persistent terrain | `chunks.*` (durable) + `udp.sendVoxelUpdate` (realtime) |
| Server-side rules and state (inventory, stats, NPCs, sessions) | ck-exec hubs: `exec.connect` + `call` / `subscribe`; built and deployed with `exec.starters` / `build` / `deploy` (`manage_compute`) |
| The starter hubs, typed | `kit(appId)`: `world`, `matchmaking.queue`, `sessions.open`, `npcs.area`, `leaderboards.board`, `tables.table`, `tactics.battle`, `encounters.encounter`, `minigames.duel`, `instances.run`, `arenas.arena`, `racing.race` / `ball`, `territory.map` / `zone`; `kit.topology` composes and deploys them; mirrors (`HubState`, `CollectionMirror`, `PrivateState`) for their topics |
| World life between requests | hub timers (`ctx.timer_every`, `ctx.timer_after`) — see the presence rule below |
| Parties, guilds, chat rooms | `kit(appId).social` |
| Client-side simulation authority | `host.heartbeat`; the hub decides from its caller |
| Tier-gated features | `appAccess.defineFeature` / `grantTierFeature`; a hub reads `players.features` |
| Voice / chat / guilds | `udp.sendAudioPacket` (optionally framed with `VoicePacketizer`, played back through `VoiceJitterBuffer`); `udp.sendTextPacket`; `channels.*`; `teams.*` |
| Land claims | `gameApps.createGrid` / `grantPermissions` |
| Players' code on their grids | ck-exec mods (`exec.modBuild` / `modDeploy`) and their CLIENT halves (`exec.modClientBuild` / `modClientDeploy`); visitors run a grid's with `ExecClientHalves` (`PlayerCodeBroker`, `createGridHostCalls`) |
| Direct player-to-player | `udp.sendSingleActorMessage` |
| Age, documents, the player gate | `auth.register` (`birthDate`, `country`, `parentalConfirmation`), `auth.recordPlayerAge`, `auth.playerLegalDocuments` / `appRequiredDocuments` / `recordPlayerConsents`; refusals `territoryNotSupportedOf`, `ageRequiredOf`, `ageRequirementNotMetOf`, `legalAcceptanceRequiredOf`, `safetyLogRequiredOf` |
| A player's voice/video scopes, contacts, blocks, reports | `safety.*` (app token); the recording notice from `apps.recording`; moderators `moderation.*`; a hub checks ck-exec's `players.blocked` before relaying one player's words |
| An organization's own game servers (18.40.0; an operator switches fleet sessions on for the organization) | `fleetSessions.open` / `refresh` / `close` / `list` and `exec.connectAsServer` / `callAs` with the org token; `FleetSession` from `@crowdedkingdoms/crowdyjs/fleet` carries the server's players. Server side only: never in a page or a game client. An admin's session (`manage_players`) may `list` and `close` from a page (18.42.0). Where the app requires a player's pass for `callAs` (`exec.setCallAsPolicy`, 18.43.0), the server shows it with `ExecConnection.vouch` |
| A world's recorded edits, counted and cleared (18.42.0; `manage_apps`, an app token) | `voxels.count`, `voxels.delete` (a dry run unless `dryRun: false`), `voxels.deleteUntilComplete` |
| Save / characters / teleport | `state.*`; `avatars.*`; `teleport.request` |
| Version / capability | `serverStatus.gameClientBootstrap(appId)` |

Everything realtime is addressed to a **chunk** and fanned out within
`distance` chunks. GraphQL `chunks.*` is the durable store;
`udp.sendVoxelUpdate` is the live edit path. An app's hubs must be deployed by a
developer with `manage_compute` before players can call them. Host election is
informational; a hub decides host-only actions from its caller.

**Nothing runs for an app with no player in it.** A hub's timers fire only while
the hub runs, and a pending timer keeps an idle hub running only while players
are present; a repeating timer's missed runs are not made up, and a one-shot
timer that came due while the hub was stopped fires once when it starts again.

Write timers so they are **idempotent in elapsed time**: advance the world by
`now - lastTick` rather than by one fixed step per tick, and store expiries as
timestamps rather than as remaining-tick counters. Code that assumes a cadence
will silently stall while nobody is playing.

Blocks with Friends (source not public; it was played on crowdy.games until that
site was retired on 2026-10-29) is the complete
consumer of these surfaces: World Stores + ck-exec hubs + a hand-authored
remainder. **The public consumer is
[`CrowdedKingdoms/the-construct`](https://github.com/CrowdedKingdoms/the-construct)**
(2026-09-07): an engine-agnostic starter over this SDK with two renderers, the
Crowdy Studio embed with mods and their CLIENT halves, ck-exec hubs, and an in-app org → app
→ tier → seed wizard, verified end to end on dev by a third-party account. It
pins the tier's exact prerelease per branch and its `AGENTS.md` lists the
platform facts it depends on. It is also the
[build-a-game tutorial](https://docs.crowdedkingdoms.com/build-a-game/intro)'s
companion since 2026-09-07; `simple-web-demo` (the June 2026 companion with a
`file:` SDK dependency) was deleted the same day.

The Construct papercuts from 2026-09-07 (`voxelState: ''`, starter
`serde_json`, in-flight `actorUpdate` across `refreshGameplayToken`, and
the omitted `tickIntervalMs` in the minimal CLIENT example) are fixed in
`15.8.0`. `PlayerCodeBroker` still ticks only when `tickIntervalMs`
is set — that is the contract, not a bug; the README example now sets it.

## Docs

Canonical: <https://docs.crowdedkingdoms.com> ([/llms.txt](https://docs.crowdedkingdoms.com/llms.txt)).
Each tier has its own site (`docs.dev.crowdedkingdoms.com`, `docs.test.crowdedkingdoms.com`). The README
links the site of the tier its branch releases to, because the npm package carries it; a
promotion re-points those links (`docs.dev.` → `docs.test.` → `docs.`), and `promote.mjs`
does not do it for you.
Published SDLs: `/schema/application-api.graphql` (whole schema; `/schema/game-api.graphql` until January 1, 2027),
`/schema/management-api.graphql` (management surface **derived** from that
schema — not a second source repo), `/schema/crowdyjs.graphql`.

## Working in this repo

GitHub default branch is **`prod`** (verified 2026-08-13). Long-lived trunks
are **`dev`**, **`test`**, **`prod`**, and nothing else. Work lands on `dev`.
`main` was deleted on the remote in every repo on 2026-08-21.

**You cannot push to any of the three.** A branch policy applied on 2026-08-22
requires a pull request everywhere, for every identity including the admin's.
Push a branch, open the PR and merge it yourself on `dev` — no approval is
required there. `test` and `prod` need an admin to perform the merge, and a PR
touching `/.github/` or `/scripts/` needs the code owner. `GH013: Repository rule
violations found` is the rule working, not a credential problem.

Publishing is an environment-prefixed tag (`dev/v15.0.0`, `test/v15.0.0`,
`prod/v15.0.0`); npm accepts a version once, so only `prod/` publishes the
bare `15.0.0` under `latest`. The examples use the CURRENT major deliberately:
written with 14.x they invited a copy that cannot resolve, since a caret never
matches a prerelease. The tag's commit must be contained in the
branch it names (`scripts/ci/resolve-release-tier.sh`).

Never hand-edit `src/generated/graphql.ts` or `graphql-schema.ts`. `npm install && npm run build`
must succeed in a clean clone of this repo alone.

## Security review on the identity surface (2026-09-08)

A PR that touches `src/domains/auth.ts`, `src/domains/portal.ts`, `src/pkce.ts`, `src/session.ts` or `src/auth-state.ts` runs the Cursor **`security-review`** subagent
against the branch before it is opened, and the PR body carries its findings
(or "security-review: no findings"). CODEOWNERS requests the code owner on
the same paths. This is the process half of the lesson from the v1.87.2
`register` account takeover: two individually correct pieces composed into a
takeover, and nothing in the pipeline was positioned to notice. `security.yml`
(gitleaks, dependency audit, SAST) is the mechanical half and runs on every PR.
