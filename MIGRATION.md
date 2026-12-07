# CrowdyJS v18 — the legacy engines are gone

**Breaking.** The game API deleted its legacy developer-code engines on dev (cks-game-api #417,
ck-api `v2.27.0`): Studio compute, the game model and its automations, player compute (its
browser CLIENT modules too) and the player model. `18.0.0` removes their SDK surface. Their
code moves to ck-exec (`client.exec`): an app's server code as hubs and spokes, a player's grid
code as mods, and a mod's browser code as its CLIENT half. Nothing is migrated for you; port the
code, then upgrade.

**Which 18.** 18.0.0 was published only on the `dev` channel (`18.0.0-dev.1`). **18.0.1 is the
first 18.x a client on the production channel will see**, and it carries everything on this page:
the legacy engines' removal (18.0.0) and the platform-administration removal
([below](#platform-administration-is-not-in-the-sdk), 18.0.1).

**What it needs.** 18.0.0 calls nothing the legacy engines served, so it runs against any API
with ck-exec CLIENT halves (ck-api `v2.24.0`, as 17.14.0 did). **Crowdy Studio's CLIENT
projects need ck-api `v2.25.1` or later:** `v2.24.0` and `v2.25.0` refuse to save a
`crowdy-client-sdk` crate in a Studio project (`CROWDY_STUDIO_MANIFEST_INVALID`, cks-game-api
#425). The other way round, a 17.x SDK against `v2.27.0` fails every call into a deleted field
as a GraphQL validation error.

| 17.x | 18.0 |
| --- | --- |
| `client.gameModel` (containers, properties, functions, `invoke`, sessions, events, timers, automations, `seed`, lint, the player-count feed) | A hub's own state and endpoints: `client.exec.connect(appId, { nodeType, key })`, then `call` / `subscribe`; timers are `ctx.timer_after` / `ctx.timer_every` in the hub; sessions are a keyed hub (the `session` starter) |
| `gameModel.defineFeature`, `grantTierFeature`, `revokeTierFeature`, `features`, `tierFeatures` | `client.appAccess.defineFeature`, `grantTierFeature`, `revokeTierFeature`, `features(appId)`, `tierFeatures(appId, tierId?)` (same fields; a hub reads them with `players.features`) |
| `client.compute` (modules, `invoke`, templates, runs, logs) | `client.exec.starters` / `build` / `waitForBuild` / `deploy`, `logs`, `instances`, `versions`, `activateVersion`, `setEnabled`; manual calls through `connectAsDeveloper` |
| `client.playerModel` (containers, automations) | A mod's own state and timers |
| `client.playerCompute` SERVER side (`deploy` with `target: SERVER`, `setEnabled`, `setRequires`, `invoke`, `runs`, `logs`) | Mods: `client.exec.modBuild` / `waitForModBuild` / `modDeploy` / `modSetEnabled`, calls through `connect(appId, { nodeType: execModType(name), key: gridId })`, `modLogs` |
| `client.playerCompute` CLIENT modules (`deploy`, `versions`, `artifact`, `artifactBytes`, `usage`, `myModules`, `delete`, `setSwitch`, `switches`) | A mod's CLIENT half: `client.exec.modClientBuild` (polled with `modBuildStatus` / `waitForModBuild`), `modClientDeploy` / `modClientDelete`, `modClientArtifactBytes`; its kill ladder is the mod's, `modSetSwitch` |
| `marketplace.gridClientMods`, `consentGridClientMod`, `trustGridAuthor`, `clientArtifact`, `clientArtifactBytes`, and `client.grid(...).compute.clientMods` | `client.exec.gridClientMods`, `consentClientMod`, `trustAuthor`, `modClientArtifactBytes` (which checks the bytes against their digest); `ExecClientHalves` runs a grid's CLIENT halves |
| `marketplace.listings` / `versions` / `publishListing` / `publishVersion` / `acquire` / `install` / `uninstall` / `myAcquisitions` / `myInstalls` | `client.exec.modPublish` / `modListings` / `modInstall` / `modUnpublish`; a listing carries its mod's CLIENT half |
| `playerWallet.policies` / `setPolicy` / `deletePolicy` (`playerWasmPolicies`) | Mods run under the platform's mod limits; the kill ladder is `client.exec.modSetSwitch` |
| `client.operator` (`computePlatformCeilings`, `setComputePlatformCeilings`) | ck-exec code is bounded by its manifest limits within the platform's; there is nothing to call |
| `client.kit(appId)` blueprints, `kit.deploy`, engines, `kit.inventory` … `kit.minigames`, `kit.features` | Hubs; the starters for NPCs and mobs, sessions and matchmaking. `kit.social` stays; `kit/wire.ts` codecs and `runOptimisticAction` stay |
| `createWorldSession({ model })` (`ContainerMirror`) | Subscribe to the hub's topic |
| `client.grid(...).sessions`, `.model`, `.compute` | A mod on the grid (`client.exec.mod*`) |
| `PlayerCodeBroker` / `startGridMod` without `engine` (a legacy CLIENT module: unmetered, with the whole client catalog), `ALLOWED_HOST_CALLS` | A CLIENT half, the only kind of player module: `artifactHash`, `fuelPerDispatch` and `consentedHostCalls` are required, the allowlist is `EXEC_CLIENT_HOST_CALLS`, and the module must carry the `ck_fuel` meter |
| `MODEL_LINT_QUERY`, `modelLintDiagnostics`, `CrowdyModelLintLog`, the `'model-lint'` diagnostic source | The Rust compiler's diagnostics from the build |

- **The player runtime runs CLIENT halves only.** `PlayerCodeBroker`'s `artifactHash` (the
  served `digest`), `fuelPerDispatch` and `consentedHostCalls` are required, and `engine` is
  `'ck-exec'` or absent; a broker without them, or asked for another engine, does not start.
  The glue offers exactly `EXEC_CLIENT_ABI_IMPORTS` and refuses a module without the `ck_fuel`
  meter; its inert wasi stubs and the `wasi_unstable` alias are gone. `ALLOWED_HOST_CALLS` is
  gone, and `GLUE_HOST_FUNCTIONS` names the CLIENT allowlist. `startGridMod`'s wasm spec needs
  the same three values.
- **CLIENT host calls the legacy engines answered are refused** by the broker as not allowed:
  the Game Model group (`container_*`, `containers_list`, `property_set`, `edge_*`,
  `model_invoke`), `sessions_list`, and `grid_state_get` / `grid_state_set`. A mod's server
  half, a hub keyed by the grid, holds grid state now. `createGridHostCalls` / `startGridMod`
  lost `allowModelInvoke` and the client's `gameModel`.
- **What a CLIENT half says and answers, on the page** (new):
  - `onLog`: its `crowdy::log` lines (crowdy-client-sdk levels 0 debug, 1 info, 2 warn,
    3 error), at most `PLAYER_CODE_LOG_LINES_PER_SECOND` (20) a second and
    `PLAYER_CODE_LOG_MAX_CHARS` (1,000) characters each, then a `warn` counting what was
    dropped. On `PlayerCodeBroker`, `ExecClientHalves` (with the mod) and `startGridMod`. The
    text is the mod author's: render it as text. Crowdy Studio shows its preview's lines in
    Logs.
  - `invoke(payload)`: the module's `handle_invoke` export, called by the page:
    `PlayerCodeBroker.invoke`, `ExecClientHalves.invoke(modId, payload)` and
    `RunningGridMod.invoke`, up to `PLAYER_CODE_INVOKE_MAX_BYTES` (256 KiB) each way. The reply
    is the module's: treat it as untrusted input.
  - `createGridHostCalls` answers `avatar_state_get` and `grid_permission_check` as the host
    catalog scopes them: an avatar whose live actor the game places inside the grid
    (`local.avatarChunk`, then the public `avatarAppState`), and the visiting player
    (`userId`) on this grid, from the permission keys the game knows
    (`local.gridPermissionKeys`). Without those they are refused as not offered, as
    `actors_list` is without `local.actorsInChunk`.
- **Crowdy Studio runs on ck-exec only.** Drop `serverEngine` from the embed, the controller
  and `mountCrowdyStudio`, and `playerCompute` from the embed's services and the controller's
  and `mountCrowdyStudio`'s options (`CrowdyStudioPlayerCompute` is gone); they require
  `mods: client.exec`, and the embed requires `client.exec`. `CrowdyStudioState` loses
  `serverEngine`, `runs` (the Runs panel went) and `usage` (`CrowdyStudioUsageSnapshot`:
  nothing on ck-exec spends player compute quota, and the `'usage'` surface reads the
  wallet); `logs` are `CrowdyStudioLogLine`s (`id`, `source` `'mod' | 'preview'`,
  `moduleName`, `level`, `at`, `text`); `CrowdyStudioInvokeResult` is
  `{ resultJson, durationUs }`. `createCrowdyStudioStarterProject` needs `modStarter` for a
  kind with a SERVER target and has no `engine`: a CLIENT target is a `crowdy-client-sdk`
  CLIENT half. The pairing control went: a mod has no pairing.
- A CLIENT crate still on `crowdy-compute-sdk` is refused before any build, with what to
  change: `crowdy-client-sdk = "0.1.0"` in `Cargo.toml` and `crowdy_client_sdk` in place of
  `crowdy_compute_sdk` in `src/`. Its host calls are the same less the Game Model, sessions and
  grid state (`grid_state_get` / `grid_state_set`).
- `ENGINE_SWITCHED_OFF` left `CrowdyFaultCode`: nothing raises it now.
- The kit's type-98 parser is `parseZoneChangeEvent` beside the other wire parsers.

## Platform administration is not in the SDK

The SDK is for normal clients and designed for production: it carries what players,
developers and org-admins call, and nothing only a super-admin or a platform operator can
call. **18.0.1** removes the wrappers that were left (18.0.0 still had them). The API still has every one of these
fields; **use the API directly from your own tooling** (a GraphQL request with an operator's or
super-admin's session). There is no SDK replacement.

| Removed | Root field |
| --- | --- |
| `client.users.paginated`, `client.users.listConnection` | `usersPaginated`, `usersConnection` |
| `client.users.setSuperAdmin` | `setSuperAdmin` |
| `client.users.setOperator` | `setOperator` |
| `client.users.setEarlyAccessOverride` | `setEarlyAccessOverride` |
| `client.users.updateType` | `updateUserType` |
| `client.users.forceLogout` | `forceLogoutUser` |
| `client.payments.all`, `allConnection` (also `client.admin.payments`) | `checkouts`, `checkoutsConnection` |
| `client.payments.events`, `eventsConnection` | `paymentEvents`, `paymentEventsConnection` |
| `client.organizations.setStatus` | `setOrgStatus` |
| `client.apps.setVisibility` | `setAppVisibility` |
| `client.hosting.all` | `allHostedGames` |
| `client.hosting.setListing` | `setHostedGameListing` |
| `client.hosting.takeDown` | `takeDownHostedGame` |

- `client.quotas.set` takes a `ScopedSetQuotaInput`: an `appId` or an `orgId` (and optionally a
  `tierId`) is required, and it refuses a platform-global rule before any request.
  `client.quotas.remove` is unchanged; it removes a rule on an org or app the caller manages.
- `client.users.get` and `client.users.updateState` stay: any session can call them
  (`updateState` writes only the caller); their docs had said super-admin only.
- The generated types and documents for those operations are gone from
  `@crowdedkingdoms/crowdyjs/generated` as well.

`schema.gql` and the generated types follow the game API: the release carries cks-game-api
`dev`'s SDL after #417 merged (`npm run schema:sync:paths -- --schema <that schema.gql>`, then
`npm run codegen`).

## 18.45.0: the sign-in line

18.45.0 adds calls and changes none. A program that works with 18.44.1 works with 18.45.0
without a change, against the same Application API.

When more players sign in than the platform can take at that moment, a managed player's
sign-in is refused `PLATFORM_BUSY` with a place in a line, an estimated wait, and a ticket
(Application API v2.99.0). A program that does nothing about it still works: it is told
`PLATFORM_BUSY`, as before, and a try without a ticket keeps its place. What 18.45.0 adds
lets a game show the wait:

| New | What it does |
| --- | --- |
| `signInQueueOf(error)` | Reads a refused sign-in's `ticket`, `place`, `estimatedWaitMs`, `line`, `retryAfterMs` and `newChallenge`; `null` for any other error, and for a ticket that is not a string of 1 to 512 characters (`QUEUE_TICKET_MAX_CHARS`). `platformBusyOf` is unchanged |
| `queueTicket` and `signal` on `portal.exchangeManagedPlayerAssertion` and `portal.signInWithMinecraft` | Sends the ticket with the next try. Sent only when you give one that can be a ticket. `signal` ends the request and is never sent |
| `portal.signInQueue(tickets)` | Up to 1,000 tickets' places in one call, for a server that holds many waiting players. An entry that cannot be a ticket is answered `expired` without being sent; the answer is checked to be one place for each ticket |
| `waitInSignInLine(signIn, options)` | Tries, reports the place (`onPlace`, which may be `async`), waits the time the platform asked (200 ms at least, 30 seconds at most), and tries again with the ticket. Each try is handed a `signal` |

**What needs which Application API.** A sign-in that is given no `queueTicket` sends exactly
what 18.44.1 sent. `portal.signInQueue`, and a sign-in that sends a ticket, need v2.99.0;
only v2.99.0 or later hands a ticket out, so a ticket never reaches an older API.

**`line` is read when the Application API sends it.** `signInQueueOf(error).line` is `null`
against an API that does not name the line, except for a sign-in held by the check of a
Minecraft account, which reads `MOJANG`. `portal.signInQueue` does not answer a line in this
release.

**A sign-in with a ticket, against an Application API before v2.99.0,** is sent once more
without the ticket. That API refuses the field in a text that repeats the request; the SDK
drops that refusal and gives you the second answer. Only an environment taken back to an
older release while clients hold tickets meets this.

**The line is switched on or off for a whole environment.** While it is off, no place
arrives: `signInQueueOf` answers `null`, `waitInSignInLine` waits on a busy answer as the
platform asks, and `signInQueue` answers every ticket `ready`.

## 18.44.1: the schema of Application API v2.100.0, a dependency update, and credentials kept out of errors

18.44.1 adds no call and changes no call's arguments or answer. A program that works with
18.44.0 works with 18.44.1 without a change.

1. **`schema.gql` and the schema types are the Application API's at v2.100.0** (18.44.0
   carried v2.97.0's). The SDK's operations are the same documents. The types of fields the
   SDK does not call yet (seat plans, the sign-in line, `App.appStateNotices`) are in
   `graphql-schema.ts` for a caller who sends its own documents.
2. **`dompurify` 3.5.1** (was 3.4.17), for two advisories published on December 6, 2026
   (GHSA-qm7q-q8h9-jg8q, GHSA-hrxw-jjj6-2g2j). The SDK's own code does not call it.
3. **A token that cannot travel in an HTTP header is refused before the request is made.**
   A Bearer token with a NUL, a line break at its start or inside it, or a character above
   U+00FF used to make `fetch` throw, and the SDK reported that as `CrowdyNetworkError` with the header,
   token included, in its message, counted the request as one the endpoint did not answer,
   and logged it. Such a request now throws `CrowdyProtocolError` with a message that
   describes the token without showing it. Nothing is sent, and it does not count toward
   re-discovery. **What changes for you:** only if your client held such a token, the error
   class is `CrowdyProtocolError`, where it was `CrowdyNetworkError`. Every token `fetch`
   accepts is sent exactly as before, one that ends in a line break or starts with a space
   included. A grid program's host builds its header the same way, and tells the program a
   fixed text when it cannot.
4. **A hub connection's errors do not show its connect token.** A gateway's close reason,
   the body of a refused upgrade, and a socket's error are reported with every copy of the
   connect token replaced by `<token>`, as it is and percent-encoded to any depth, and with
   whatever follows `token=` replaced too. A text that ends inside the token, because its
   sender cut it, loses the part of the token it holds. `onAccessEnded` listeners are told
   the reason the same way. The body of a refused upgrade is now scrubbed before it is cut to 500
   characters. **What changes for you:** nothing, unless a gateway or a proxy quoted the
   connect URL back. A failed send's `cause` is still the socket's own exception, unless
   its text held the token.
5. **Nothing is sent on a WebSocket that opened somewhere else.** If the WebSocket class in
   use followed a redirect and reports another scheme, host, or path in `url`, a hub
   connection fails with `CrowdyExecError` (`Unavailable`) before any frame is sent, a
   subscription closes the socket before `connection_init`, reports a `CrowdyRealtimeError`,
   and connects again, and a grid program's host closes the socket before it relays
   anything. An address you gave as `http:` or `https:` counts as the `ws:` or `wss:`
   address every socket opens it as. **What changes for you:** nothing with a browser's
   `WebSocket`, Node's built-in one, or `ws` with its defaults, none of which follows a
   redirect. A class you pass must not follow redirects.

No new export.

## 18.44.0: a game server hears what changed, and four developer calls need Application API v2.97.0

18.44.0 wraps three server releases: realtime servers v0.52.0, Application API v2.97.0, and
hub servers on ck-exec 0.28.0. Nothing was removed and no call changed its arguments.

**Check these four calls before you upgrade.** From 18.44.0 they select a field that
Application API v2.97.0 added, so against an older API they fail with HTTP 400
(`CrowdyHttpError`) before anything runs:

| Call | New in its answer | Needed before 18.44.0 |
| --- | --- | --- |
| `voxels.count` | `newestCreatedAt` | v2.95.0 |
| `usage.appGraphqlOperations` | each row's `calls`; the argument `to` | v2.85.0 |
| `exec.instances` | the filter, and the held-back and fuel fields | v2.85.0 |
| `exec.status` | `heldBack` | v2.85.0 |

They are developer tooling. On December 2, 2026, Application API v2.97.0 is on the dev tier,
and the test tier and production run v2.96.0: against those two, keep 18.43.0 for a tool
that makes one of these calls, or wait for v2.97.0. Every call a game or a game server
makes at run time that 18.43.0 had needs what it needed, `voxels.listByDistance` included
(item 10).

### Game servers: named refusals and player notices (realtime servers v0.52.0)

This part needs realtime servers v0.52.0 for the two new forms. On a tier whose realtime
servers are older, nothing changes. As of December 2, 2026, v0.52.0 is on no tier.

1. **A fleet session asks for two more things by default.** Its capabilities carry two new
   bits: `ClientCapability.FLEET_NAMED_REFUSAL` (16) and
   `ClientCapability.FLEET_PLAYER_NOTICES` (32). A realtime server before v0.52.0 ignores
   both. To send what 18.43.0 sent, pass `namedRefusals: false` and `playerNotices: false`
   to `FleetSession`, or call `fleet.setNamedRefusals(false)` and
   `fleet.setPlayerNotices(false)`.
2. **A refusal names its player.** A v0.52.0 server sends a session that asked each refusal
   in 11 bytes, the last 8 the `gameTokenId` the refused message carried. The new
   `sendRefused` handler receives each one that verified, as `FleetSendRefused`:
   `{ playerGameTokenId, userId, sequence, code, carried, heartbeat }`. The name comes from
   the refusal, so a session that sends more than about 85 messages a second now learns
   which player a refusal is for.
3. **`genericError` gets a fourth argument for a named refusal that verified.** `player` is
   the id the refusal names, or `null` when the refused message was the session's own. A
   refusal that did not verify never names a player: its id is whatever its sender wrote,
   so the handler is called with three arguments, exactly as for a 3-byte refusal, and
   as in 18.43.0. When `player` is given, the realtime server signed it. A handler written
   for 18.43.0 keeps working: it receives every refusal it received before, with the same
   notification and the same `verified`. Its third argument, `keepalive`, is judged for a
   verified named refusal from the named player's own messages under that sequence number,
   so it is right for a busy session where the 3-byte rule could not tell.
4. **A refused heartbeat is reported without the sequence-number rule.** With a named
   refusal, `notPresent` fires for the player, the actor, and the place even when other
   messages used the same sequence number in the last 3 seconds. It still fires once. A
   heartbeat refused `UNAUTHORIZED` does not reach `sendRefused`.
5. **A notice tells you when a carried player changed.** The new `playerChanged` handler
   receives `FleetPlayerChanged`: `{ playerGameTokenId, userId, what: { groups, contacts,
   comm, appState, raw } }`. The session reads nothing again by itself. A notice can be
   lost, so keep your slow re-read of each player. Each notice is a datagram the session is
   sent, and the platform meters it as data out.
6. **What changes if you change nothing.** On realtime servers before v0.52.0: nothing
   but the two bits in the capabilities, which those servers ignore. On v0.52.0: every
   refusal the session receives is 11 bytes where it was 3; the session receives notices,
   which no handler of yours hears; your `genericError` handler receives the same refusals;
   and `notPresent` can fire, and `keepalivesRefused` can count, for a busy session where
   they could not before. The 8 more bytes of each refusal and each notice are data out.
   `fleet.stats()` gains seven counters.
7. **A refusal of another length is malformed.** The session reads a refusal of 3 or 11
   bytes. Until 18.43.0 it read the first 3 bytes of a longer one. No realtime server sends
   another length.
8. **`FleetInbound` has a new kind.** `parseFleetDatagram` returns `{ kind: 'playerChanged',
   playerGameTokenId, what }` for a notice, and a refusal in its named form carries `named:
   true` and `playerGameTokenId` beside `notification` and `verified`. Code that switches on
   `kind` and fails on an unknown one needs a case for it.

The README's
[A refusal names the player it is for](README.md#a-refusal-names-the-player-it-is-for) and
[A notice tells you when a carried player changed](README.md#a-notice-tells-you-when-a-carried-player-changed)
have the rules.

New exports, from the root entry and from `@crowdedkingdoms/crowdyjs/fleet`:
`parseFleetRefusal`, `parseFleetPlayerChanged`, `FleetPlayerChange`, `FLEET_REFUSAL_BYTES`,
`FLEET_NAMED_REFUSAL_BYTES`, `FLEET_PLAYER_CHANGED_BYTES`, and the types `FleetRefusalFrame`
and `FleetPlayerChangedFrame`. From `@crowdedkingdoms/crowdyjs/fleet` alone: the types
`FleetSendRefused` and `FleetPlayerChanged`. `WireMessageType` gains `FLEET_PLAYER_CHANGED`
(61), and `FleetSessionStats` gains `namedRefusalsReceived`, `sendRefusalsNamed`,
`sendRefusalsNotCarried`, `ownSendsRefused`, `playerNoticesReceived`,
`playerNoticesIgnored`, and `sendRecordsDropped` (send records dropped past the cap that
bounds the session's memory; 0 for a session whose players send within their budget).

### Application API v2.97.0 and ck-exec 0.28.0

9. **`fleetSessions.playerChanges({ appId, userIds, since? })` answers when your players
   last changed.** For up to 1,000 players of one app (`PLAYER_CHANGES_MAX_USER_IDS`), it
   answers when each player's teams and channels, contacts and blocks, communication
   settings, and app state last changed, and `asOf`, the `since` of your next call. Call it
   every few seconds for the players a server carries, and read a thing again only when its
   time differs from the one you hold. It takes an org token with the scope `fleet:session`
   or an organization admin's session, and needs Application API v2.97.0.
   **`fleetSessions.readPlayer({ appId, token, what? })`** reads one player's teams,
   channels, contacts, blocks, and app state as one HTTP request, sent with that player's
   app token while your client keeps its org token. It takes a `playerChanged` notice's
   `what` as it is, and needs no newer Application API than the single reads.
10. **`voxels.listByDistance` answers `completeThrough`.** Pass it as the next read's
    `since`, with no margin of your own. The return type is now `VoxelUpdatesByDistance`,
    whose `completeThrough` is a string, or `null` from an Application API before v2.97.0.
    Against such an API the client asks again once without the field and remembers for its
    lifetime, so the read keeps working: there, keep passing the newest `createdAt` you
    have read, less a few seconds. Code that passed its own margin keeps working on both.
11. **`voxels.count` answers `newestCreatedAt`,** the newest `createdAt` among the edits it
    counted, or `null` when none match. It needs Application API v2.97.0 now.
12. **A voxel write can be refused `PLATFORM_BUSY`.** From Application API v2.97.0,
    `voxels.update`, `chunks.update`, and an applied `voxels.rollback` are refused when the
    write could not be recorded within 5 seconds, and nothing is written.
    `platformBusyOf(err)` reads it, as it reads every `PLATFORM_BUSY`. Send the write again
    after the wait it names. If your code treated every error of a voxel write as final,
    add this case.
13. **`usage.orgTokenOperations(orgId, { from, to?, orgTokenId?, appId?, perMinute? })`
    answers what your servers called with your org tokens,** by operation, with the calls
    and the errors. It takes a person's session with `view_usage` and needs Application
    API v2.97.0. **`usage.appGraphqlOperations` takes a fifth argument, `to`,** and each
    row has `calls`: read `calls` for the number of calls, since `totalOps` counts each
    call twice. It needs Application API v2.97.0 now.
14. **`exec.instances(appId, { heldBack?, nodeType?, key? })` filters, and each instance
    says more.** `heldBackSince`, `startFailures`, `nextStartAt`, `erasuresWaiting`,
    `lastStartFuel`, `lastStartFuelLimit`, `lastSnapshotFuel`, `lastSnapshotBytes`, and
    `fuelPerCall` are new, and null from hub servers before ck-exec 0.28.0.
    **`exec.status(appId).heldBack`** says how many instances are held back, with the first
    ten. Both calls need Application API v2.97.0 now. `exec.activateVersion` and
    `exec.setEnabled` answer a status without `heldBack` and need what they needed.
15. **`CrowdyExecError.startFailed`.** A call to a hub whose own start failed is answered
    `Unavailable` with a message that starts `START_FAILED: ` (ck-exec 0.28.0;
    `EXEC_START_FAILED`). Calling again at once does not help: the platform holds the hub
    back. If your code retries every `Unavailable`, or every `retryable` error, exclude
    this one. The Game Kit's runtime, which sends a call with an action id again after an
    `Unavailable`, no longer does for it.

### For every client

16. **A request that carries your token follows no redirect.** Every GraphQL request is
    sent with `redirect: 'manual'`, and a redirect answer is a `CrowdyHttpError` with the
    redirect's status (0 in a browser). Until 18.43.0 the `fetch` in use decided: the
    platform's own followed a redirect, dropped the `Authorization` header when it left the
    origin, and sent the request's body there on a 307 or 308. The Application API never
    answers a GraphQL request with a redirect, so a working setup sees no change. A client
    whose URL redirects (`http://` to `https://`, for example) now gets this error: give it
    the final URL. **If you pass your own `fetch`, it must honor `redirect: 'manual'` or
    never follow a redirect to another origin.**
17. **Logging a client does not print its token.** `console.log(client)`,
    `JSON.stringify(client)`, and the same for any sub-client used to include the Bearer
    token the client held, an org token on a game server among them. They now show
    `{ hasToken: true }` for the session. `client.session.getToken()` reads the token, as
    before. Code that read the private `token` property of `client.session` gets
    `undefined`: call `getToken()`. A binary relay and a hub connection (`ExecConnection`)
    show a summary too, as `FleetSession` does.
18. **`GraphQLRequestOptions.bearer`.** `client.graphql.request(document, variables,
    { bearer })` sends one request with a token other than the client's own, which stays as
    it is. `fleetSessions.readPlayer` uses it.

The README's
[Keep your copy of each player current with one read every few seconds](README.md#keep-your-copy-of-each-player-current-with-one-read-every-few-seconds),
[See what your servers call with your org tokens](README.md#see-what-your-servers-call-with-your-org-tokens),
and [What 18.44.0 needs](README.md#what-18440-needs) have the examples and the rules.

New exports from the root entry: `PLAYER_CHANGES_MAX_USER_IDS`, `EXEC_START_FAILED`, and
the types `PlayerChanges`, `PlayerChange`, `FleetPlayerRead`, `FleetPlayerReadSelection`,
`VoxelUpdatesByDistance`, `OrgTokenOperations`, `OrgTokenOperationRow`,
`OrgTokenOperationsOptions`, `ExecInstancesFilter`, and `ExecHeldBack`. `SessionStore`,
`ExecConnection`, and the binary relay gain `toJSON()`.

## 18.43.0: the player pass

This release needs Application API v2.96.0 or later, because every call that answers an app
token now selects `playerPass`. Nothing was removed and no call changed its arguments. A
game needs a change only if its organization runs game servers that make hub calls for
players (`callAs`) and it wants those calls checked.

1. **Every app-token answer carries `playerPass`.** `portal.mintAppToken`, `exchangeCode`,
   `refresh`, `exchangeManagedPlayerAssertion`, and `signInWithMinecraft` return
   `AppTokenResponse.playerPass`: a signed statement from Crowded Kingdoms that this
   player is signed in to this app. It expires when the token does, and each refresh
   answers a new one. It is null when hubs are not set up on the tier. These calls needed
   Application API v2.90.0 through 18.42.0 and need v2.96.0 now: an earlier API refuses the
   selection. A pass signs nobody in. Keep it on your servers and out of your logs.
2. **`portal.playerPass()` answers a pass for a token in hand.** It returns `{ pass,
   expiresAt }` (`PlayerPass`) for the app token the client holds. Use it when your server
   was given a player's token without the answer it came in. The SDK sends whatever token
   the client holds, and the Application API refuses another kind: a session token with
   `APP_TOKEN_REQUIRED` (`appTokenRequiredOf`), an org token with `ORG_TOKEN_NOT_ALLOWED`.
3. **`ExecConnection.vouch(player, pass)` shows a pass on a server connection.** It
   resolves `{ ok: true }`, or `{ ok: false, error }` with the refusal
   (`ExecVouchResult`). It needs hub servers on ck-exec 0.27.0. The SDK never vouches by
   itself, because a hub server before 0.27.0 ends a session that is sent a message it does
   not know. A pass belongs to the connection: vouch again for each player after a
   reconnect (`onReconnect`) and after each refresh of the player's token.
4. **Two refusals are readable on `CrowdyExecError`.** `passRequired` is true for a
   `callAs` (or `callAsRaw`) that an app refused for want of a pass. `passInvalid` is true
   for a vouch whose pass was not taken. Both are `Denied`, and the message starts with
   `PASS_REQUIRED: ` or `PASS_INVALID: ` (`EXEC_PASS_REQUIRED`, `EXEC_PASS_INVALID`). Code
   that treated every `Denied` from `callAs` as final can read `passRequired`, vouch, and
   call again.
5. **`exec.callAsPolicy(appId)` and `exec.setCallAsPolicy({ appId, requiresPass })` read
   and set whether an app requires a pass.** Both need `manage_apps` on the app, with a
   person's session. Off is the default, and with it off nothing changes. Turn it on after
   your servers vouch. `setCallAsPolicy` answers `NOT_FOUND` for an app with no hubs
   deployed, and `FEATURE_DISABLED` for `requiresPass: true` on a tier whose hub servers do
   not check passes yet.
6. **Not in this release.** A sign-out does not end a pass, and neither does access that
   is taken away: a pass stays good until it expires, 30 minutes at most.

The README's
[A call for a player can require the player's pass](README.md#a-call-for-a-player-can-require-the-players-pass)
has the example and the rules.

New exports: `PlayerPass`, `ExecVouchResult`, `ExecCallAsPolicy`, `EXEC_PASS_REQUIRED`,
`EXEC_PASS_INVALID`, `EXEC_PASS_MAX_BYTES`, `APP_TOKEN_REQUIRED_CODE`, and
`appTokenRequiredOf`. `ExecClientFrame` gains the `vouch` kind.

## 18.42.0: open fleet sessions listed, recorded edits counted and removed, and a client that finds another address

This release needs Application API v2.95.0 or later, because `managedPlayers.settings`
selects `fleetSessionsOpen`. Nothing was removed and no call changed its arguments, so most
games need no change. Read the points that name what you use: a game server fleet (1, 2),
an organization's Players page (2, 3), a world whose edit log grows (4, 5), code that
refreshes app tokens (6, 9), and a client that only makes requests (8). Three things
change where a client sends its requests without any change in your code: points 8, 9,
and 11.

1. **`fleetSessions.list(orgId, { appId? })` lists an organization's open fleet sessions.**
   Each has its `gameTokenId`, `appId`, `orgTokenId`, `maxPlayers`, `openedAt`,
   `refreshedAt`, and `expiresAt`, and none has a token (`FleetSessionListing`). A game
   server that is killed leaves its session open until it expires. A session whose
   `refreshedAt` is older than your servers' refresh interval belongs to a server that has
   gone: end it with `fleetSessions.close`. An org token with scope `fleet:session` lists
   its own organization's sessions, and so does an admin of the organization with a
   session that holds `manage_players`. The README's
   [A killed server leaves its session open](README.md#a-killed-server-leaves-its-session-open)
   has an example.
2. **An admin of the organization closes any of its fleet sessions.** `fleetSessions.close`
   keeps its arguments and its answer. With the org token that opened the session it ends
   that session, as before, and it answers `false` for a session another org token opened.
   With an admin's session that holds `manage_players` it ends any session of the
   organization in that app, whichever org token opened it. With a session as the bearer,
   `list` and `close` also run in a browser page. With an org token they refuse to run
   there, as before. The check reads the token from the transport that sends the request
   (`GraphQLClient.bearer()`), so it cannot be told another token than the one that goes
   out. A transport of your own that has no `bearer()` runs `list` and `close` only on a
   server.
3. **`managedPlayers.settings(orgId)` reports `fleetSessionsOpen`.** It is the number of
   fleet sessions the organization holds now, over all its apps, beside `maxFleetSessions`.
   The call needed Application API v2.89.0 in 18.41.0 and needs v2.95.0 now: an earlier API
   refuses the selection.
4. **`voxels.count(selection)` counts an app's recorded voxel edits.** It answers `edits`
   (a decimal string) and `chunks` for every edit of the app, a box of chunks, a time
   window, or both. It needs `manage_apps` on the app, with an app token of an account that
   holds it.
5. **`voxels.delete(input)` removes recorded voxel edits, and it is a dry run unless you
   pass `dryRun: false`.** The SDK sends `dryRun` only when you give it, and the Application
   API's default is a dry run. A removal with neither a box nor a time window is refused
   unless it says `everything: true`. Removed edits cannot be brought back. One call
   removes for a bounded time and answers `complete: false` when matching edits are left:
   call again with the same input, or use `voxels.deleteUntilComplete(input, { maxCalls? })`,
   which repeats the call and sums what was removed (`VoxelUpdatesDeletion`). A reader that
   keeps a region current with `voxels.listByDistance` and `since` reads the region again
   after a removal, because a read with `since` cannot report an edit that is gone. Pass
   `since` the newest `createdAt` you have read, less a few seconds. The README's
   [Recorded voxel edits](README.md#recorded-voxel-edits-count-them-and-remove-them) has
   the rules.
6. **A refresh whose answer is lost is sent again.** From Application API v2.95.0 the old
   app token stays valid for one minute after a refresh, or until its own expiry if that is
   sooner, and a refresh sent again with it answers the same new token. `portal.refresh()`
   (and `refreshGameplayToken()`, which calls it) now sends a refresh again when no answer
   came: a network failure, a timeout, or a gateway's 502, 503, or 504. It sends it up to
   twice more, 0.5 and 2 seconds apart, with the token it still holds, and then throws the
   last failure. A refusal is thrown at once, as before. Two things change for your code. A
   refresh that fails this way takes longer to fail, by the resends and their waits. And
   your own retry is safe now: after a failed refresh the client still holds the old token,
   and calling `refresh()` again within the minute answers the same new token. A game
   server that refreshes its players' tokens with its own HTTP client can send a lost
   refresh again in the same way. Signing out with either token ends both.
7. **`serverStatus.serverWithLeastClients()` asks once.** Nothing changed here, and its
   documentation now says so: after `PLATFORM_BUSY` the SDK does not ask again. Wait
   `retryWaitMs(platformBusyOf(err).retryAfterMs)` before your next call, and make that
   call from one place.

8. **Requests that get no answer start a re-discovery.** Until 18.42.0 only the realtime
   connection made the client ask the shared origin (`realtime.discoveryUrl`) where to go.
   A client that only made requests stayed on an API instance that had gone, and every
   request failed. Now the client counts requests in a row that got no answer: a network
   failure, a timeout, or a gateway's 502, 503, or 504 with no GraphQL errors. Any answer
   starts the count again. At `realtime.rediscoverAfterFailures` (3 by default) the client
   asks the shared origin where its app is served and moves there, its requests and its
   realtime connection together. What to know:
   - The request that failed is not sent again. Your next request goes to the new address.
     The request that reached the count waits for the question, 10 seconds at most, before
     it fails.
   - The client asks about its app. It learns the app from its realtime subscription, from
     an app token it stored (`portal.exchangeCode`, `refresh`, `adoptAppToken`,
     `exchangeManagedPlayerAssertion`, `signInWithMinecraft`), or from the new `appId` of
     its configuration. `client.activeAppId()` returns it. A client that knows no app logs
     one warning and stays. Set `appId` on a client you give a minted token with `setToken`.
   - The client remembers the addresses it could not reach, eight at most, five minutes
     each (`UnreachableAddresses`). When the shared origin's answer names one of them, the
     client moves to the shared origin itself. The realtime connection's own re-discovery
     uses the same memory.
   - The shared origin's answer is now followed only by the rule of point 11: an answer
     that fails it is logged and not followed. This also applies to the realtime
     connection's re-discovery through `discoveryUrl`, which followed any answer before.
     A `realtime.rediscover` callback of your own is followed as before.
   - `client.rediscoverEndpoint({ appId?, unreachable? })` asks on your word, counts the
     address in use as one you could not reach, and returns `{ moved, endpoint,
     onSharedOrigin, nowhereElse }` (`RediscoverResult`).
   - `realtime.rediscoverAfterFailures: 0` switches the requests' count off. A client with
     no `discoveryUrl` and no `rediscover` callback never re-discovers, as before.
   - The re-discovery question now waits 10 seconds at most
     (`REDISCOVER_PROBE_TIMEOUT_MS`, or the client's `timeout` when that is shorter), and
     it goes through the `fetch` you configured.
   - A bare `GraphQLClient` has `setUnreachableHandler(afterFailures, handler)` and
     `bearer()`, and `request` and `query` take `{ endpoint }` to send one request to an
     endpoint you name.
9. **The client uses the address a refresh answers.** From Application API v2.95.1 a
   refresh is answered with the address of the API instance that answered it while that
   instance stays in service. The address then differs from the endpoint in use only when
   the instance is about to be removed, or when the client called through the shared
   origin. After `portal.refresh()` (and `refreshGameplayToken()`), when the answer's
   `applicationApiUrl` names another address, the client sends its next request there and
   opens its next realtime connection at `applicationApiWsUrl`. What to know:
   - A refresh closes nothing. While a realtime connection is open or opening, requests
     and the connection both stay, and the instance's word that it is leaving moves them
     together, as before. `refreshGameplayToken()` on the binary relay closes the relay
     before the refresh, so the relay opens at the answered address.
   - A client whose `httpUrl` is the shared origin moves to an instance's own address at
     its first refresh with no realtime connection open. If your page's content policy
     names only the shared origin, set `followRefreshAddress: false`.
   - An address the client could not reach in the last five minutes is not followed, and
     neither is one that fails the rule of point 11.
   - The rule is made for Application API v2.95.1 and later. An earlier API answers a
     refresh with the instance that has the fewest realtime connections, another one most
     of the time. Each such address serves the app, but clients that only make requests are
     not counted, so they can all be sent to one instance: set `followRefreshAddress: false`
     on such clients against an older API.
   - Code that moved a client itself after a refresh
     (`client.graphql.setEndpoint(refreshed.applicationApiUrl)`) can stop.
10. **Every send of one refresh goes to one address.** `portal.refresh()` reads the
    endpoint once. A refresh sent again after a lost answer goes where its first send
    went, whatever moved the client meanwhile, and the address the answer names is used
    only once the answer is in hand. `voxels.deleteUntilComplete` copies its input once,
    before the first call: changing your object while the calls run changes none of them.

11. **One rule decides whether the client follows an address a server names.** It applies
    to a `WRONG_DATACENTER` refusal (over HTTP and over the WebSocket), the binary relay's
    request to reconnect elsewhere, the shared origin's answer to a re-discovery, the move
    to the shared origin itself, and the address a refresh answers. The address must be
    on the estate the client is on (the same host, or the same site). When either host is
    an IP address, the two must be the same host. A client on `https` or `wss` is not
    moved to `http` or `ws`; a client on `http`, as in local development, still follows
    an `http` address. What changes for your code:
    - **A `WRONG_DATACENTER` refusal that names an address outside the estate is no longer
      followed.** Through 18.41.0 the client moved wherever the refusal said. Now the
      refusal comes back to you as it is, with no retry, and the client logs it once.
      Every address the platform names for a tier is on that tier's estate, so a client
      of the platform sees no difference.
    - **The relay's request to reconnect is checked on both of its addresses.** Before,
      only its WebSocket address was checked, and the requests followed its HTTP address
      unchecked.
    - **Two different IP addresses are no longer one estate.** The estate rule compared
      the last two labels, which two IPv4 addresses can share. A client you run against IP
      addresses follows a move only to the same address.
    - **A move from `https` to `http` is refused on every path.** Before, only the host
      was compared.

New exports: `FleetSessionListing`, `FleetSessionInfo`, `VoxelUpdatesDeletion`,
`VOXEL_UPDATES_DELETE_MAX_CALLS`, `RediscoverResult`, `UnreachableAddresses`, `addressKey`,
`UNREACHABLE_ADDRESSES_MAX`, `UNREACHABLE_ADDRESS_FORGET_MS`, `REDISCOVER_PROBE_TIMEOUT_MS`,
`GraphQLRequestOptions`, `UnreachableEndpoint`, and the generated
`VoxelUpdateSelectionInput`, `DeleteVoxelUpdatesInput`, `VoxelUpdateCount`, and
`DeleteVoxelUpdatesResult`.

## 18.41.0: a player's client checks what it receives, and Application API v2.90.0

This release needs Application API v2.90.0 or later, because every call that answers an app
token now selects `userId`. Most games need no other change. Read the points that name what
you use: the binary relay (1), a game server's fleet session (6, 7), tests that match an
error message (9), and code that waits on `retryAfterMs` (8).

1. **The binary relay verifies what it receives.** With `realtime: { binaryTransport: true }`
   the client checks each datagram's HMAC with the player's app token before a handler runs.
   It drops a signed bundle or a spatial notification whose HMAC fails, and a spatial
   notification that nothing signed. It still delivers channel messages, channel audio, and
   refused sends, which have no field for a signature. The client drops nothing the realtime
   servers send a player for the app the client subscribed for. Two things change for your
   code: a notification reaches its handler after an asynchronous check (in arrival order),
   and a test that feeds the relay an unsigned spatial notification must sign it. The
   README's
   [The client checks what it receives before a handler runs](README.md#the-client-checks-what-it-receives-before-a-handler-runs)
   has the table.
2. **The client drops a notification of another app on both transports.** It drops and
   counts a notification that names another app than the one you subscribed for. The
   Application API already applied that rule to the GraphQL subscription, and the binary
   relay now behaves the same. Run one client for each app, as before.
3. **`genericError` receives `(notification, verified)`.** `verified` is false for every
   refusal today, because the realtime servers send a player's session each refusal alone
   and unsigned. A refusal still rejects the awaited send whose sequence number it names,
   and changes nothing else in the client. `client.realtime.receiveStats()` returns
   `hmacFailures`, `unsigned`, `malformed`, `wrongApp`, `errorsReceived`,
   `unauthorizedReceived`, and `unverifiedErrorsReceived`. `parsePlayerDatagram(ctx,
   datagram)` is the reader the relay uses, exported with its types `PlayerDatagram` and
   `PlayerInbound`. `parseRelayFrame` is unchanged and verifies nothing.
4. **Every app-token answer carries `userId`.** `portal.mintAppToken`, `exchangeCode`,
   `refresh`, `exchangeManagedPlayerAssertion`, and `signInWithMinecraft` return
   `AppTokenResponse.userId`: the user the token signs in, as `users.me()` returns it. A
   game server reads the player from the answer and makes no `me` call. These calls needed
   Application API v2.85.0 through 18.40.1 and need v2.90.0 now: an earlier API refuses the
   selection. Every tier gets v2.90.0 before this release reaches it.
5. **`managedPlayers` gains two things.** `deleteMany(orgId, externalIds)` deletes 1 to 100
   players in one call (Application API v2.90.0, the authorization `delete` takes) and
   answers `deleted`, `notFound`, `held`, and each external id's outcome: `DELETED`,
   `NOT_FOUND`, or `LEGAL_HOLD`. A held player is kept and does not fail the call.
   `settings(orgId)` reports the organization's fleet limits: `fleetSessionsEnabled`,
   `maxFleetSessions`, and `maxFleetPlayers` (Application API v2.89.0).
6. **A fleet session reports a refused keepalive once.** Realtime servers from v0.51.0
   answer a carried player's keepalive `UNAUTHORIZED` where the player has no access.
   `FleetSession` calls `notPresent(report)` once for the player, the actor, and the place,
   and `notPresentEnded(report, end)` once when that ends (`accepted`, `moved`, or
   `stopped`). `genericError` still receives every refusal, with a third argument
   `keepalive`. `fleet.notPresent(player, uuid)` reads the report, and `fleet.stats()` adds
   `keepalivesRefused` and `notPresentReports`. The session keeps its keepalives at the same
   rate and changes nothing else. Code that counted a carried player's refused keepalives
   from `genericError` reads `keepalive` to tell them apart. The README's
   [A refused keepalive is reported once](README.md#a-refused-keepalive-is-reported-once)
   has the table. A player's own client sends no keepalive message, so nothing changes for
   it.
7. **A fleet refresh names an `ip4` or an `ip6`.** `FleetSession.refreshInput()` names the
   address the session connected to: the server's `ip4`, or its `ip6` when it has no `ip4`.
   Through 18.40.1 a session that connected over `ip6` named no server. Naming an `ip6`
   needs Application API v2.90.0. `fleetSessions.refresh` sends exactly one address
   (`fleetCurrentServer(server)`), so you can pass a session answer's whole `server`.
8. **The SDK waits 30 seconds at most on a server's `retryAfterMs`.** The platform's hints
   run from 200 ms to 10 seconds. `retryWaitMs(hint)` returns 0 for a hint of 0 or below,
   the hint up to `MAX_RETRY_AFTER_WAIT_MS` (30,000), and 30,000 for anything longer. It
   bounds the wait before a dropped build-status read is read again (Crowdy Studio's
   deploys, `exec.waitForModBuild`) and the Game Kit's hold after a rate-limit refusal.
   `CrowdyExecError.retryAfterMs` is bounded the same way. `platformBusyOf(err).retryAfterMs`
   still holds what the API sent: pass it through `retryWaitMs` before you wait on it.
9. **Four kinds of error no longer contain a value you passed.** `callAs` with a `player`
   that is not a whole number says what kind of value it was given
   (`and was a string of 64 characters`). A hub connection error names the gateway's scheme,
   host, and port, and leaves out the path and the query. Its `cause` is an `Error` with the
   socket event's text, with the connect token taken out; through 18.40.1 it was the event,
   which holds the socket and its URL. A fleet session's error about its server's address
   shows a number or an IP address, and describes anything else. Change a test that matched
   the old text or read the event from `cause`.
10. **`exec.orgComputeCeiling(orgId)`** is new: what each of the organization's apps may run
    in one datacenter once the organization is funded (`maxInstances`, `maxReservedMb`), and
    whether a Crowded Kingdoms operator set those numbers (`operatorSet`). It needs
    `view_compute_diagnostics` on the organization and Application API v2.88.0 or later.
11. **Crowdy Studio's editor knows ckx-sdk 0.15.0.** The embedded authoring index is the
    compute toolchain's with ckx-sdk 0.15.0, so completion and hover offer `Caller::Org`,
    `Call::org`, and `Call::player_or_org`.

`schema.gql` and the generated types are the Application API's at v2.90.0.

## 18.40.1: a fleet session's error for a bad id no longer contains the value

Your code needs no change. Update a game server that runs a fleet session.

- **What changed.** `FleetSession` and the `fleet-wire` helpers refuse an id that is not a whole
  64-bit number with a `RangeError`. In 18.40.0 the error's message ended with the value that
  was passed. A game server that passed a player's token or the fleet token where a
  `gameTokenId` belongs would have written the token to wherever it logs errors.
- **Now** the message says what kind of value was given and nothing of it:
  `the player gameTokenId must be a whole 64-bit number, and was a string of 64 characters`.
- **What you do:** update to 18.40.1. If your logs from 18.40.0 hold a `RangeError` that ends
  with a 64-character value, treat that token as exposed: a player's app token expires within
  30 minutes, and a fleet session ends when you call `fleetSessions.close`.
- Code that matched the old message's ending needs the new text. The error's type is unchanged.

## 18.40.0: fleet sessions for an organization's game servers

Your code needs no change, and nothing here changes a client that does not use it. This
release adds fleet sessions. They need Application API v2.89.0 or later, realtime servers
v0.50.3, and ck-exec 0.25.0 for the hub connection. All three have been on dev, test, and prod
since November 26, 2026. Fleet sessions stay off for an organization until a Crowded Kingdoms
operator switches them on, and the organization also needs
[org-managed players](README.md#org-managed-players). Until then, the Application API refuses
`fleetSessions.open` with `FORBIDDEN`. Every other call needs what 18.39.0 needs: Application
API v2.85.0 or later. The README's
[Game servers: fleet sessions](README.md#game-servers-fleet-sessions) is the guide.

A fleet session is one realtime session a game server opens for itself, in which it carries
the players who are on it. It runs on a server your organization runs. An org token and a
fleet token never go into a browser page or a game client.

- **`client.fleetSessions`** (also `client.admin.fleetSessions`): `open(appId)`,
  `refresh({ appId, gameTokenId, currentServer? })`, and `close({ appId, gameTokenId })` wrap
  `openFleetSession`, `refreshFleetSession`, and `closeFleetSession`, with the organization's
  org token (`cko_…`, scope `fleet:session`) as the client's bearer. `open` and `refresh` answer
  a `FleetSessionAnswer`: `token`, `gameTokenId`, `appId`, `expiresAt`, `maxPlayers`, `server`.
  The org token that opened a session is the one that refreshes and closes it: another org token
  of the same organization gets `NOT_FOUND` from `refresh` and `false` from `close`. The calls
  run on a server (Node, Bun, Deno, a server-side worker) and refuse a page or its worker. Revoking an
  org token ends every session and hub connection it opened. A session that is neither
  refreshed nor closed ends at its `expiresAt`, 24 hours after it was opened or last refreshed.
- **`FleetSession`**, from the new Node entry point `@crowdedkingdoms/crowdyjs/fleet`: the
  session itself, over UDP (`node:dgram`). `connect`, `carry`, `release`, a send for a carried
  player for each of `client.udp`'s sends, `sendHeartbeat`, `setSpeakers`, handlers that receive
  the players a notification is for, `refreshDue`, `refreshInput`, `applyRefresh`, `stats`, and
  `close`. Importing the entry point where `node:dgram` does not exist throws. The
  `genericError` handler receives `(notification, verified)`: a refusal that arrived alone
  carries no signature, so `verified` is false for it, and the session changes nothing on a
  refusal. After a player's token is refreshed,
  `carry({ token, gameTokenId, replaces })` keeps the player carried: sends name the new id
  from the moment the new `FLEET_CARRY` is sent, and a late message about the old id is
  ignored (`stats().replacedIdFrames`). A carry answered "no live token" is sent once more,
  250 ms later, before it settles (`stats().noLiveTokenRetries`).
- **`client.exec.connectAsServer(appId)`** and `serverEndpoint(appId)` wrap
  `execConnectAsServer`: one hub connection for a game server. `ExecConnection.callAs(player,
  nodeType, key, method, args)` and `callAsRaw` make a call for one of the organization's players
  (client frame `0x05`) and are refused locally, `Denied`, on a connection that is not a
  server's. `ExecConnection.openAsServer(gatewayUrl, token)` and the `isServer` getter are new.
  `ExecClientFrame` gains the `callAs` kind.
- **Refusals:** `orgTokenRequiredOf` (`ORG_TOKEN_REQUIRED`), `fleetSessionLimitOf`
  (`FLEET_SESSION_LIMIT`), `fleetSessionNotFoundOf` (`NOT_FOUND` on a refresh), and
  `platformBusyOf` (`PLATFORM_BUSY`, with `retryAfterMs`), each with its `*_CODE` constant.
- **Wire codecs**, pure functions in the root entry point: `createFleetSignContext`,
  `carriedPlayerContext`, `fleetCarryProof`, `serializeFleetCarry` (49), `serializeFleetRelease`
  (50), `parseFleetCarryResult` (51), `parseFleetReleased` (52), `parseFleetDelivery` (53), and
  `parseFleetDatagram`, which verifies a whole datagram. Also new there:
  `serializeActorHeartbeat` (26), `serializeClientCapabilities`, `serializeClientMediaSpeakers`,
  `parseNotification`, `ClientCapability` (with `BOUND_CONTROL` and `FLEET_OWN_STATE`),
  `SpeakerListMode`, and `MAX_MEDIA_SPEAKERS`. `WireMessageType` gains 22, 26, 28, 44 to 46, and
  49 to 53.
- **Unchanged:** the relay, what a player's session advertises, and every existing call. The
  SDK still has no wrapper for `mintManagedPlayerToken`.

`schema.gql` and the generated types are the Application API's at v2.89.1. Beside the fleet
session fields they carry the project profile's review, the organization's compute ceiling, and
`portalReturnAllowed`; the SDK wraps none of those in this change.

## 18.39.1: a dropped build-status read no longer ends a deploy

Your code needs no change. Until this release, one dropped read of a build's status ended a Studio
deploy. Now a deploy's build wait (`CrowdyStudioController`'s draft tests and live deploys) and
`exec.waitForModBuild` read the status again after a dropped read: no answer (a network failure or
a timeout), an HTTP 5xx or 429 that is not the API's answer, or `PLATFORM_BUSY`. A missed read
counts toward `compilePollLimit` (the controller) or `timeoutMs` (`waitForModBuild`), and a wait
that runs out after misses names the last failure. A CLIENT-only project's mod listing and mod
starter are read once more after a dropped read. A refusal still ends the wait at once.

## 18.39.0: the Game API is now the Application API

Rename as you go; nothing breaks before January 1, 2027. Every result that named the Game API's URLs now carries
the Application API names beside the old ones:

| Was (deprecated) | Now |
|---|---|
| `gameApiUrl`, `gameApiWsUrl` (mint results, discovery, `AppRoute`, datacenter moves) | `applicationApiUrl`, `applicationApiWsUrl` |
| `sharedGameApiUrl`, `sharedGameApiWsUrl` (`client.platform.config()`) | `sharedApplicationApiUrl`, `sharedApplicationApiWsUrl` |

The old properties hold the same values and are removed on January 1, 2027, when the Application API removes the
old GraphQL fields. This release needs Application API v2.85.0 or later.

## 18.38.0: choose the speakers each player receives

Nothing changes until you call it. With Buddy v0.49.0, `game.udp.setSpeakers({ voice, video })` tells the server
whose spatial voice and webcam video this player receives; streams a list leaves out are neither sent nor billed:

```ts
// Hear only the conversation, see nobody's camera, and leave a kind alone by omitting it.
game.udp.setSpeakers({ voice: conversation.map((p) => p.actorUuid), video: [] });
// Hear everyone in range again.
game.udp.setSpeakers({ voice: null });
```

A list names at most the app's `gameClientBootstrap.maxVoiceSpeakers` / `maxVideoSpeakers` (an org admin sets them
with `updateApp`; 32 by default and at most). Binary relay only.

## 18.37.0: the owner echo turns on and off on a live session

`game.udp.setOwnMediaEcho(true)` asks for your own spatial voice and video on a session that is
already connected, and `setOwnMediaEcho(false)` stops it; each change is advertised at once. Use it
around a microphone or camera check, so the copy is sent (and billed) only while the check runs.
`realtime.ownMediaEcho` is still the starting value. Binary relay only.

## 18.36.0: a speaker's own voice and video stop coming back

**What changed on the server.** From Buddy v0.48.0 a session is not sent its own spatial voice
(`CLIENT_AUDIO_PACKET_2`) or webcam video (`CLIENT_VIDEO_PACKET_2`). The copy was never needed by
anyone listening, and it was billed as data out. Channel audio never came back to its speaker.

**What to do.** Nothing, unless your game plays back what the server returns to confirm capture
(an "owner echo" check). Then ask for the copy on the binary relay:

```ts
const game = new CrowdyClient({
  // ...
  realtime: { binaryTransport: true, ownMediaEcho: true },
});
```

`ownMediaEcho` adds `ClientCapability.OWN_MEDIA_ECHO` to the capabilities the relay advertises on
every `ready` and every 15 seconds. The GraphQL transport advertises no capabilities, so on it a
speaker never gets its own copy; play your own capture locally instead.

## 18.33.0: a mod knows the Studio revision it runs

**What it needs.** ck-api `v2.73.0`: every exec mod build, mod and CLIENT half read selects
`studioProjectId` and `studioRevision`, which an older Game API refuses. Promote the Game API
before the SDK on each tier.

**A build names its Studio source.** `exec.modBuild(appId, crate, studio?)` and
`exec.modClientBuild(appId, crate, studio?)` take an optional `ExecStudioSource`
(`{ projectId, revision }`): a Studio project of yours in the app, at a saved revision it has
reached (`revision` is the project's `revision.id`). Another player's project is `NOT_FOUND`;
a revision past the project's is `BAD_REQUEST`. The build reports it (`ExecBuild.studioProjectId`,
`studioRevision`), and so does what is deployed from it: the `ExecMod` of that version
(`modDeploy`, `mods`, `myMods`, `modSetEnabled`) and the attached `ExecModClient`. An install,
a build that named none, and a version deployed before v2.73.0 report null. `CrowdyStudioController`
sends the open project and its saved revision on every draft test and live deploy.

**The CLIENT half starter comes from the platform.** `exec.modClientStarter(appId)` returns the
`client-half` crate (`Cargo.toml`, `src/lib.rs`), the same crate this SDK carries.
`createCrowdyStudioStarterProject` takes it as `clientStarter` and renames its package to the
CLIENT module, as it does the mod starter; without it the CLIENT target is the SDK's copy.
`CrowdyStudioController.createProject` asks for it when the project has a CLIENT target, and
uses its own copy when the API host's toolchain predates it (a GraphQL error with
`extensions.httpStatus` 503). `CrowdyStudioMods.modClientStarter` is optional, so a `mods` of
your own needs no change.

**Studio's address.** `client.crowdyStudio.links()` (public, `crowdyStudioLinks`) answers this
tier's Studio `origin` and its `walletUrl`, so a dock follows Studio without an SDK release:
pass the origin as the dock's `studioOrigin`.

## 18.32.0: a voxel's time is its chunk's whole-chunk write

**What it needs.** ck-api `v2.70.0` (cks-game-api #671): `chunks.get` and `chunks.byDistance`
select `Chunk.voxelsUpdatedAt`, which an older Game API refuses. Promote the Game API before the
SDK on each tier.

**What changed on the server.** A whole-chunk write (`updateChunk`, a mod's `world.set_chunk`)
now supersedes every voxel edit recorded at or before it, at every voxel, so the chunk reads back
as written. `Chunk.voxelsUpdatedAt` says when that was. Chunk-state and LOD writes move only
`updatedAt`. Before, an edit of any age showed where the chunk stored no state, and a chunk-state
or LOD write moved the time the stores judged a copy by.

**In the ChunkStore.**
- `CachedChunk.storedAt` is the copy's `voxelsUpdatedAt`: the time of every voxel it has no entry
  for. A change older than it is dropped, as before, but a chunk-state or LOD write no longer
  moves it.
- A chunk not written whole since v2.70.0 has a null `voxelsUpdatedAt`, so `storedAt` is null.
  A stored copy and the changes merged since its read are then ordered by arrival, and a realtime
  change of any age applies, as the server shows a recorded edit of any age over that chunk's grid.
- `CachedChunk.rowAt` (new) is the row's `updatedAt`. It orders copies: `hydrate` skips an older
  copy than the one it holds, and `catchUp` reads a chunk again when its row moved, a chunk-state
  write included.

**Writing a grid now overwrites.** `chunks.update` with a grid read earlier erases the edits other
players made since that read, as `world.set_chunk` always did. Read the chunk (or let the store
merge) before writing a whole chunk back.

## 18.31.1: a stored copy's times are clamped too

What 18.31.0 needs. A stored copy's `updatedAt` (the row's and each voxel state's) is held to 5
minutes past this machine's clock, as a notification's and a recorded edit's times already were,
so a copy dated far ahead cannot hold its voxels against every later change.

## 18.31.0: the ChunkStore merges by the server's time

**What it needs.** ck-api `v2.69.0` (cks-game-api #668): `chunks.get` selects each voxel state's
`updatedAt`, which an older Game API refuses. Promote the Game API before the SDK on each tier.
Buddy `v0.46.0` dates a realtime edit with the moment the server accepted it, so a catch-up's
`createdAt` and a notification's `epochMillis` come from one clock; with an older Buddy the merge
still holds, by the database's write time.

**What changes for a game using `session.chunks`.**

- **Changes merge by the server's time.** Each voxel keeps the value the server confirmed last
  and when: a stored copy's write, an entry's `updatedAt`, a notification's `epochMillis`, a
  recorded edit's `createdAt`. A change older than the value held is dropped, so a slow
  notification or a late page no longer overwrites a newer value. A time more than 5 minutes past
  this machine's clock counts as 5 minutes ahead. `confirmedAt(coord, x, y, z)` reads it.
- **A change that arrives while a chunk loads is kept.** The store tracks a chunk it is reading,
  and its copy merges under what arrived meanwhile: a newer change stays, an older one gives way.
  It dropped them before.
- **Another client's edit goes under this client's unanswered edit.** The voxel keeps showing your
  edit until the server answers it; if the server refuses it (or it times out), the voxel shows
  the other client's edit, not what it held before yours. `VoxelEditRefusal.restored` is true
  whenever the voxel stopped showing the edit. It showed the other edit at once before, and your
  echo put yours back.
- **An echo matches by its value too**: sender, sequence number, voxel, type and state. A change
  with your uuid and sequence number but another value is another change.
- **`catchUp(since, boxes?)` covers every chunk the store tracks**, the never-stored (`missing`)
  ones included, read in boxes of at most 17³; or the boxes you pass (cut to 17³; more than 64
  resolves false). It covered the last `ensureAround` area. It resolves whether anything was read.
- **`evict(coord)` and `pruneIf(predicate)`** drop chunks for a view that is not a cube; a chunk
  queued for write-back stays. `pruneBeyond` returns how many it dropped.
- **`hydrate(coord)` resolves whether its copy was applied**: false for a chunk never stored, or one
  evicted while the read was out (it is not brought back).

## 18.30.0: a ChunkStore the game can stand behind

**What it needs.** What 18.29.0 needs (ck-api `v2.68.0` for the GraphQL proxy); the box reads and
`since` are ck-api `v2.67.0`'s.

**What changes for a game using `session.chunks`.**

- **`ensureAround` reads only what the store does not hold, as boxes.** A step along one axis at
  range 8 reads the 289 chunks it uncovers instead of the 4,913 of the cube, and each box is read
  in pages of 1,000 (the size the server says it applied). Range 0 now reads one chunk; it read
  the 27 of radius 1. A chunk a later page repeats is counted in `duplicatePageChunks`.
- **A refused edit is undone.** An edit the server refuses (`UNAUTHORIZED` for a voxel the player
  may not edit), one the transport does not take (`NOT_SENT`, `SEND_FAILED`), and one whose echo
  does not come back within `editTimeoutMs` (10 s, `TIMEOUT`) put the voxel back as it was and
  reach `onEditRefused(listener)` as a `VoxelEditRefusal` (`coord`, `voxel`, `voxelType`, `state`,
  `reason`, `restored`). It was left showing. A store that hydrates reads a timed-out edit's chunk
  again, since its echo may only have been lost.
- **Edits are paced.** At most `maxEditsInFlight` (128) are unanswered and `maxEditsPerSecond`
  (250) go out a second; the rest wait in order (`queuedEdits`, `editsInFlight`), already shown.
  The server drops a session's traffic above 500 messages a second without a word. `setVoxel`
  resolves when its edit's turn came.
- **`chunkChanged` reads the chunk again** (`reloadReplacedChunks`), and the server's copy replaces
  a seeded chunk's queued write-back.
- **After a reconnect the store catches up** (`catchUpOnReconnect`, needs the client's `realtime`):
  `catchUp(since)` applies the recorded edits of the last area since 30 s before the connection
  dropped (`voxels.listByDistance`) and reads again the chunks whose stored row changed.
- **A read keeps this client's unanswered edits over a stored copy that predates them.** `hydrate`
  replaces the chunk's states and overlay with the stored copy's (a `world.set_chunk` drops older
  edits), then puts those edits back.
- `CachedChunk` has `voxelStatesTruncated` (the hydration got only part of the chunk's edits) and
  `storedAt` (when the server last wrote the stored row). `WorldStoresClient` takes optional
  `voxels` and `realtime`, which a `CrowdyClient` has.

## 18.29.0: a replaced chunk says so

**What it needs.** ck-api `v2.68.0` (cks-game-api #654) for the GraphQL proxy: the
`udpNotifications` document selects `ChunkChangedNotification`, which an older Game API refuses as
a whole subscription. The binary relay needs nothing new. The notification itself comes from the
realtime servers' `v0.45.0`.

**What changes for a game.**

- `chunkChanged` (a handler, a World Stores bus key, `ChunkChangedNotification`) fires when a chunk
  near the player was replaced as a whole by a hub's or mod's `world.set_chunk`. It carries the
  chunk and its new `updatedAtMs`: read the chunk again (`chunks.get`, or `chunks.byDistance` with
  `since`). It comes instead of a voxel update per voxel, so a game that ignores it sees the
  change only on its next read.

## 18.28.0: region reads take a box, a `since` and stable pages

**What it needs.** ck-api `v2.67.0` (cks-game-api #652): `gameApps.nearbyGrids` selects
`permissionKeys`, which older releases refuse as a whole query. The other changes are inputs.

**What changes for a game.**

- `chunks.byDistance` and `voxels.listByDistance` take a box, `lowChunk` and `highChunk`
  (inclusive, either order, at most 4,913 chunks), instead of `centerCoordinate` and
  `maxDistance`: a client streaming the world as the player walks reads only the slab a step
  uncovers. Give one region or the other; both is `BAD_USER_INPUT`.
- Pages are stable: a cube comes nearest first and then by x, y, z, a box by x, y, z, so each
  chunk is on exactly one page. `limit` and `skip` in the answer are the values applied (1000
  and 0 by default), not `null`.
- `chunks.byDistance` takes `since`: only chunks whose stored row was written at or after it
  (`updateChunk`, `updateChunkState`, `updateChunkLods`). Single voxel edits do not move it; read
  those with `voxels.listByDistance`'s `since`.
- `voxels.list` pages: `limit` (1-65,536, the default) and `skip`, ordered by position. It was
  newest first and unbounded; `chunks.voxelList` is its first page.
- `gameApps.nearbyGrids` returns each grid's `permissionKeys` for the caller, so a game can grey
  out a build tool or draw claim borders before an edit is refused. The grid that decides a voxel
  edit is the smallest one covering its chunk (the lower `gridId` on a tie), and the edit needs
  `update_voxel_data` there.
- `voxels.listByDistance` reads the edit log alone, so it returns edits in chunks whose grid was
  never stored.

## 18.27.0: a new account confirms its email before it plays

**What it needs.** Nothing new: the release selects nothing ck-api `v2.64.0` lacks.
`isEmailConfirmationRequiredError` reads a code that ck-api `v2.65.0` (cks-game-api #648)
starts to send.

**What changes for a game.** A password account made since 2026-11-11 gets no gameplay token
until it confirms its email address: `portal.mintAppToken`, `portal.createAuthorizationCode`
and `portal.refresh` answer `EMAIL_CONFIRMATION_REQUIRED`, the player gate's last check.
Accounts made before then, managed players (an organization's own, and Minecraft sign-ins),
staff, and dev or test accounts made with a provisioning token are not asked.

- A browser game needs no change: Studio's hosted `/authorize` tells the player and resends
  the link.
- A native client that signs players up with `auth.register` checks
  `isEmailConfirmationRequiredError(err)` at the mint, tells the player to open the emailed link,
  and offers `client.auth.resendConfirmationEmail(email)` (new; it always resolves `true`). Then
  it mints again.
- `client.auth.confirmEmail(token)` is new too, for a client that serves the link's page itself.

## 18.26.0: a session released for idleness is final

**What it needs.** ck-api `v2.64.0` (cks-game-api #643): `apps.app()` and `apps.update()` select
`idleTimeoutSeconds` and `effectiveIdleTimeoutSeconds`; against an older API those reads fail
GraphQL validation. The release itself is the replication server's (reason 5 on
`COMMAND_SESSION_RELEASED`), and needs nothing from the SDK to happen.

**What changes for a game.** A realtime session that sends no gameplay input (movement, edits,
messages, voice, video; not keep-alives, and not keyframes repeating an unchanged state) for the
app's idle timeout is released, 15 minutes by default. Before 18.26.0 the SDK read the relay's
close as a dropped connection and reconnected, which defeated the rule; now:

- the binary relay's close 4410 (`GAMEPLAY_IDLE_CLOSE_CODE`) and the GraphQL proxy's
  `RealtimeConnectionEvent` `IDLE_TIMEOUT` (`IDLE_TIMEOUT_CODE`, `retryable: false`) set the
  status to the new **`inactive`** and stop the transport from reconnecting;
- `client.realtime.connect()` reopens it; call it on the player's next input.

`RealtimeStatus` gains `'inactive'`: a `switch` that must be exhaustive needs a case for it. An app
that never wants idle players released sets `apps.update(appId, { idleTimeoutSeconds: 0 })`; one
that wants a different period sets 60 to 86400 seconds; `null` returns it to the default.

## 18.25.0: appointed moderators, regions, and the consent refusal's reason

**What it needs.** ck-api `v2.61.0` (cks-game-api #623, #624): `apps.app()` and `apps.update()`
select `hasSafetyModerator`, and `platform.territoryPolicies()` selects `regionCode`; against an
older API those fail as GraphQL validation errors. Dev runs it with players from 13 admitted.

- **One change of type:** `parentalConsentUnavailableOf(err)` returns `{ reason } | null` instead
  of a boolean (`reason`: `not_configured`, `provider_refused` or `provider_unavailable`, or null
  from an API that does not say). `if (parentalConsentUnavailableOf(err))` works as before;
  replace a comparison with `true`.
- **Appointed moderators.** A player under 18 is refused `SAFETY_MODERATOR_REQUIRED`
  (`safetyModeratorRequiredOf`, `SAFETY_MODERATOR_REQUIRED_CODE`) in an app that admits players
  under 18 while its organization has appointed no safety moderator: a member whose own role grants
  `moderate_safety` (an admin alone does not count). `App.hasSafetyModerator` says whether it has
  one, for the organization's members (null for anyone else).
- **Regions.** A country Crowded Kingdoms checks by region (Ukraine today) needs the player's
  ISO 3166-2 region: `region` on the managed-player mint's input (`MintManagedPlayerTokenInput`)
  and on `ManagedPlayerAssertionClaims`. Without it, or in a blocked region, the sign-in is refused
  `TERRITORY_NOT_SUPPORTED`. `territoryPolicies()` rows carry `regionCode`.
- **No refusal names an age** (`AGE_REQUIREMENT_NOT_MET` has no extensions), the same client is
  refused at sign-up and `recordPlayerAge` for 24 hours after one, an account that answers
  `recordPlayerAge` under 13 is deleted, and an org-managed player said to be under 13 is too.
- **A player's own records.** On an app with the safety log a player reads its own sessions with
  `inputLog.sessions(appId)` and `messages`; on an app that admits players under 18,
  `manage_apps` reads nothing more and moderators read the sessions a report covers.

The operator's `childSafetyReports`, `eraseAccount` and `recordParentalConsentWithdrawal` are not
wrapped. The schema is cks-game-api's at `dev/v2.61.0`.

## 18.24.0: the teen safety program

No breaking change: every existing call takes what it took. **What it needs.** ck-api `v2.60.0`
(cks-game-api #613 to #616) for the new calls and for three existing reads that select new
fields: `users.me()` (`ageBracket`, `country`), `apps.app()` and `apps.update()` (the safety log
and age fields). Against an older API those fail as GraphQL validation errors, so deploy the API
first. `auth.recordPlayerConsents({ acceptLegal, attestAgeOfMajority })` and
`auth.playerLegalAcceptance()` send their 18.23 documents and work against any API since
v2.35.0; only the new arguments need v2.60.0.

Crowded Kingdoms admits players from 13 once the platform's safety baseline is live on every
tier (the "flip"). Until then the platform stays 18+, the new inputs are optional, and the
age-of-majority attestation still applies. Build the flows now:

- **The age.** `auth.register` takes `birthDate` (`YYYY-MM-DD`; only the year and month are
  kept), `country` (ISO 3166-1 alpha-2) and `parentalConfirmation` (a player under 18 confirmed
  that a parent or guardian agreed). `auth.recordPlayerAge({ birthDate, country,
  parentalConfirmation })` gives an existing account its age, once (`CONFLICT` after).
  `users.me()` reports `ageBracket` (`unknown`, `under_13`, `13_15`, `16_17`, `18_plus`) and
  `country`. Ask on a neutral screen: the date of birth and the country, no age shown, and the
  parental line only for a player under 18. After the flip a browser sign-up without an age is
  refused `AGE_REQUIRED`.
- **The player gate** at every mint and refresh: `TERRITORY_NOT_SUPPORTED`
  (`territoryNotSupportedOf`, with `country`), `AGE_REQUIRED` (`ageRequiredOf`),
  `AGE_REQUIREMENT_NOT_MET` (`ageRequirementNotMetOf`), then `LEGAL_ACCEPTANCE_REQUIRED`
  (`legalAcceptanceRequiredOf`, with `missingDocuments`), and `SAFETY_LOG_REQUIRED`
  (`safetyLogRequiredOf`) for a player under 18 in an app without its safety log. No refusal
  names an age, and `ageRequirementNotMetOf` is a boolean on purpose: tell the player they
  cannot play this, without a number. `platform.territoryPolicies()` lists the countries (public).
- **Documents.** The platform's player documents are `auth.playerLegalDocuments()`, an app's own
  `auth.appRequiredDocuments(appId)` (its admins set them with `apps.setRequiredDocuments`).
  `auth.recordPlayerConsents` takes `appId` (record the app's documents too) and `method`
  (`CLICKWRAP`, the default, or `IN_GAME`), and the attestation may be left out once the
  platform asks for a birth date. `auth.playerLegalAcceptance({ appId })` counts the app's.
  A developer's documents: `auth.developerLegalDocuments()`, `recordDeveloperConsents`,
  `developerLegalAcceptance`; after the flip creating or administering an organization needs
  them, and an adult.
- **A player's own controls** (`client.safety`, app token): voice and video scopes
  (`commSettings`, `setCommSettings`; under 18 each medium is off until a parent consents
  through `requestParentalConsent`, then at most `CONTACTS`), contacts (`contacts`,
  `contactRequests`, `requestContact`, `acceptContact`, `removeContact`), blocks (`blocks`,
  `block`, `unblock`) and reports (`fileReport`).
- **The safety log's notice.** `apps.recording(appId)` (`{ enabled, voice, video }`, readable
  with an app token): while voice or video is recorded, show a notice before the player first
  speaks or appears on camera, and an indicator while it is. `apps.update` takes
  `replayLoggingRecordsVoice`, `replayLoggingRecordsVideo` and `minPlayerAge`; turning the log
  off in an app that admits players under 18 is refused `SAFETY_LOG_REQUIRED`.
- **Moderators** (`client.moderation`, also `client.admin.moderation`; `moderate_safety`):
  `reports`, `resolveReport`, `escalateReport`, and `inputLog.messages` for the sessions a report
  covers.
- **Org-managed players.** The organization sends `ageYears` and `country` with each sign-in:
  on the mint's input (the type `MintManagedPlayerTokenInput`) or as the assertion's claims
  (`ManagedPlayerAssertionClaims`). Optional until the flip; left out, the player counts as an
  adult. The SDK still has no wrapper for the org-token mint.
- **Crowded Kingdoms' own apps** only: `portal.minecraftChallenge(appId)` and
  `portal.signInWithMinecraft(...)` (refusals `minecraftVerificationFailedOf`,
  `minecraftVerificationUnavailableOf`).

The operator's `setTerritoryPolicy` and `exportPlayerData` are not wrapped. The schema is
cks-game-api's at `dev/v2.60.0` (`npm run schema:sync:paths -- --schema <that schema.gql>`, then
`npm run codegen`).

## 18.23.1: Crowded Kingdoms no longer hosts games

No breaking change. On 2026-10-29 Crowded Kingdoms retired Crowdy Games: the games site, the
shell that framed published games, the Overworld lobby and the content CDN are gone on every
tier. Build your game and serve it from your own origin, on any static host that can set
response headers. In Studio, open the app's **Settings > Sign-in & redirect URIs**, add a
redirect URI on that origin, and set the origin as the app's **Launch URL**.
[Host your game](https://docs.crowdedkingdoms.com/build-a-game/host-your-game) has the
requirements and recipes.

The 17.2.0 hosting surface is **deprecated**, and its code is unchanged: `client.hosting`,
`uploadPublishFiles`, `publishDirectory` and `manifestForDirectory`
(`@crowdedkingdoms/crowdyjs/hosting`), and `EmbeddedHost` (`client.embeddedHost`). The hosting
API answers `CONTENT_HOSTING_DISABLED` on every tier and its reads return null or an empty list,
so a publish step that calls it fails; remove it from your build. Sign-in needs no change: with
no shell to answer it, `EmbeddedHost.hello()` resolves null and `portal.signIn` takes the hosted
sign-in on your own origin, as a self-hosted game always did.

## 18.15.0: sending opcode 140

No breaking change. `client.udp.sendGenericSpatial({ appId, chunk, uuid, payload })` sends an
app-defined spatial message (`GENERIC_SPATIAL_1`, opcode 140), what CrowdyCPP's
`Connection::sendGenericSpatial` sends: the server fans it out to the actors near `chunk`
without reading `payload` (base64, at most `GENERIC_SPATIAL_MAX_PAYLOAD_BYTES`, 1,123 bytes
decoded), and they receive it on `genericSpatial` (18.7.0). `distance` defaults to 8 and
`decayRate` to 0, as CrowdyCPP's `SpatialSend` does.

It needs the binary relay (`realtime: { binaryTransport: true }`) and an active
`udp.subscribe`: the GraphQL API has no mutation for opcode 140, so there is nothing to fall
back to. Off the relay it throws `CrowdyRealtimeError` with `code: 'BINARY_RELAY_UNAVAILABLE'`
and `retryable: false`; with the relay configured but not connected (yet), the same code with
`retryable: true`. Nothing is sent in either case. A payload over the limit throws `RangeError`.
`serializeGenericSpatial` is the serializer, byte for byte CrowdyCPP's (the golden vector in
`test/unit/generic-spatial.test.mjs` is CrowdyCPP's `kGoldenSpatial`).

## 18.14.0: billing descriptions, and `playerWallet.charges()` deprecated

No breaking change. The schema is cks-game-api `dev`'s after #550: the billing descriptions say
what the lossless ledger does (settled about once a minute, per dimension and period, with no
clock-hour close), and the voxel comments say what `getChunk` returns (an edit is in the
chunk's `voxelStates`; only `updateChunk` writes the packed grid).

`playerWallet.charges()` is **deprecated**, like the `playerUsageCharges` field it wraps: that
field reads the cents-era hourly charge rows, which the ledger does not write, so the list ends
where the ledger took over. Read `playerWallet.transactions()`: each `usage_debit` entry is one
usage charge, per app, with the app's markup included. Nothing is removed in 18.x.

## 18.13.0: the economy

Additive. **Needs a compute toolchain whose starter pack has the `player` and `market`
starters** (ckx-sdk 0.12.1; dev's toolchain v1.15.0). The economy lives in hub state and is
not a ledger (the operator's decision HS-52): no double-entry book, no real money, transfers as
steps each hub answers once.

- **The caller's own `player` hub**, keyed by their player id (the kit needs it: `playerId` in
  `client.kit()`'s options, or the identity it can ask): `kit.player` (`watch`, `me`, `rules`,
  `profileOf`, `onEvent`) and its views `kit.inventory` (`items`, `count`, `discard`,
  `takeMail`), `kit.wallet` (`balances`, `balance`), `kit.progression` (`progress`, `profile`,
  `onLevel`), `kit.achievements` (`list`, `onUnlock`), `kit.quests` (`list`, `accept`, `claim`,
  `step` for the counters the game lets a client report), `kit.crafting` (`recipes`, `craft`),
  `kit.loot` (`tables`, `open`) and `kit.production` (`view`, `collect`). The inventory, wallet
  and progress are read by calls only the player may make, and read again when the hub's
  `changed` message names them; the profile is public.
- **Markets** by name: `kit.shops.at(key)` (`vendors`, `buy`, `sell`), `kit.market.at(key)`
  (`book`, `order`, `cancel`, `orders` mirrored) and `kit.trades.at(key)` (`open`, `offer`,
  `accept`, `decline`, `mine` mirrored). An order or an offer holds what it puts up in the
  player's own hub; a fill or an accepted trade moves it hub to hub.
- **`unavailable`** (`KIT_CODES.UNAVAILABLE`): a hub refuses a change it could not finish
  because another hub did not answer. The kit sends a call with an action id again, as it does
  after a platform `Unavailable`; the hub keeps no receipt for it, so the resend finishes what
  the first began.

## 18.12.0: the genre starters

Additive. **Needs a compute toolchain whose starter pack has the genre starters** (ckx-sdk
0.11.0); `kit.topology` lists, builds and deploys them like the others. Against an app that does
not run one, its module's calls are refused with `NotFound` (the app has no such node type).

- **Nine more kit modules**, one per new starter hub: `leaderboards.board(name)` (the top
  mirrored, `top`, `around`, `me`, `season`; hubs submit the scores they decided, a client never
  does), `tables.table(key)` (cards: the table mirrored and the caller's hand as private state),
  `tactics.battle(key)` (grid battles in phases), `encounters.encounter(key)` (waves, towers, a
  boss with phases), `minigames.duel(key)` (hidden throws revealed together), `instances.run(key)`
  (a party's private run: seeded floors, permadeath, expiry), `arenas.arena(key)` (classes and
  abilities in real time), `racing.race(key)` and `racing.ball(key)` (races with laps, splits
  and a ghost; ball games with possession), `territory.map(key)` and `territory.zone(key)`
  (control points; a shrinking circle).
- **The node types they talk to** are the starters' (`leaderboard`, `deck`, `tactics`,
  `director`, `minigame`, `instance`, `arena`, `race`, `ball`, `territory`, `zone`); an app that
  deploys one under another name passes it in `client.kit(appId, { nodes: { ... } })`.
- **Positions a client reports are the hub's to keep**: `arenas`, `racing` and the ball game take
  `move` / `pos` reports and answer with the position the hub's movement warden kept (a move too
  fast is cut short, a jump refused). Each refused report is a `violation` event, and an arena
  removes a player after a run of them (`removed`). Send them a few times a second, without an
  action id.
- **Event bodies never use the header's field names** (`v`, `epoch`, `seq`, `kind`): the race's
  `timing` events carry their `stage`, the warden's `violation` events their `what`.

## 18.11.0: the Game Kit on ck-exec

Additive, apart from one fix in `client.exec` (below). **Needs what 18.10.0 needs from the Game
API.** The kit's hub modules need the app to run the starter pack of a compute toolchain with
ckx-sdk 0.10.0 (the starters that speak the kit protocol); `kit.topology` builds and deploys
it. Against an app that runs nothing, or an older starter, a module's calls are refused as the
hub refuses them.

- **`client.kit(appId)` gains the hub modules**, all on one shared connection (`kit.runtime`):
  `world` (conditions and resource nodes mirrored, `harvest`, liveops `schedule` / `cancel` for
  developers), `matchmaking.queue(name)` (parties matched whole, `place`, `onMatched`),
  `sessions.open(key)` (lobby to result, `state` mirrored), `npcs.area(key)` / `areaAt(x, z)`
  (mobs, NPCs, players' pets), `topology` (compose, check, build and deploy the tree of
  starter hubs), `spectate`, `emotes` and `shards`. `kit.social` is unchanged.
- **Without options, `client.kit(appId)` returns the same kit for an app** (it made a new one
  each call), so its modules share one connection. With options each call makes its own; close
  it with `kit.close()`. `client.close()` closes the shared ones.
- **The kit protocol** (`KIT_PROTOCOL`): hub topics carry snapshot, delta, changed and event
  messages with an instance `epoch` and a per-topic `seq`; `HubState`, `CollectionMirror` and
  `PrivateState` mirror them, taking a fresh snapshot on a new epoch, a gap in a collection's
  deltas, and a reconnect. A change sent with an action id (`{ action: true }` on
  `kit.runtime.call`, which every module change uses) is answered once by the hub when sent
  again. A hub's coded refusal is a `KitError` (`code`, `text`), a `CrowdyExecError` with status
  `AppError`.
- **The realtime registry** (`wire.ts`) gains `EVENT_ENCOUNTER` (99), `EVENT_POSSESSION` (100),
  `EVENT_EMOTE` (101) and `EVENT_APP_FIRST` (1000) with their parsers; its source is now
  `ckx_sdk::kit::wire`. `kitActorCodec`, `withKitActors` and `kitActorLanes` read the actors kit
  hubs show; `kitEventCodecs` and `parseKitServerEvent` their server events.
- **The starters changed with it** (ck-exec, ckx-sdk 0.10.0): each answers
  `snapshot { topic }`, refuses with `kit:<code>:` messages, and takes `action_id`. The
  matchmaker's `queue` topic is now a map of counts (`waiting`, `proposals`, `forming`) where
  it was a 2-tuple, `world-tick` adds a `nodes` topic, and `npc-mobs` adds pets. Code that calls
  the starters with `client.exec` keeps working: their replies are the same.
- **Fix: a call's whole numbers outside 32 bits go out as 64-bit integers.** `ExecConnection.call`
  encoded with `useBigInt64`, under which the MessagePack encoder writes a `number` of 2^32 or
  more as a float, which a hub's integer fields refuse (`invalid type: floating point, expected
  u64`): a timestamp in milliseconds, a player id. They are 64-bit integers now
  (`execWireIntegers`). A hub field that wants a float still reads an integer.
- **`ExecConnection` reconnects with jitter**: each wait is half its backoff plus up to as much
  again at random, so the players of a host that went away do not all dial at once.
- **Crowdy Studio's editor completes ckx-sdk 0.10.0**, `kit` included: the embedded authoring
  index is the compute toolchain's again (it had last been synced at ckx-sdk 0.7.0).

## 18.10.0: bans, the access-ended close, and the block and ban codes

Additive. **Needs the Game API release after v2.43.1** for the ban operations (an older Game
API refuses `banChannelMember` and the other three). The access-ended close needs ck-exec 0.16
on the tier's hosts; against an older host nothing changes. Promote the Game API and ck-exec
first on each tier.

- **Bans.** `client.channels.ban(groupId, userId, reason?)` and `unban(groupId, userId)`, and
  `client.teams.ban` / `unban` alike, take the `manage_members` permission on the group. A banned
  player is removed, and joining, requesting to join or being added refuses with
  `GROUP_MEMBER_BANNED` until a manager unbans them; leaving or being removed does not lift a
  ban. Read the refusal with `groupMemberBannedOf(error)`.
- **A blocked account.** A platform administrator can block an account across every app and
  Crowd Altar; every call it makes then refuses with `ACCOUNT_BLOCKED` (HTTP 403), and sign-in
  refuses after the password check. `accountBlockedOf(error)` answers `{ blockedUntil }` for a
  timed block (null for an indefinite one). Show the player the refusal; retrying will not help
  until the block ends.
- **The access-ended close.** When a player's access to an app ends (suspended, revoked,
  blocked, or an expired grant), ck-exec closes their sessions with `EXEC_CLOSE_ACCESS_ENDED`
  (4403). `ExecConnection` treats it as final: it does not reconnect, pending calls fail
  `Denied`, and `onAccessEnded(listener)` hears the reason the host gave. A token minted before
  the cut is refused for 90 seconds even if the player regains access; mint a new one.

## 18.9.0: the input log says what it lost, and when to retry

Additive. **Needs the Game API release after v2.40.2** (`InputLogSession.missingRecords` is
selected on every sessions read; an older Game API refuses the selection). Promote the Game API
first on each tier.

- **`missingRecords`** on every recorded session: inputs the replication server accepted that
  never reached the log (an overloaded server or a broker outage). 0 when the recording is
  complete as far as it is known: a lost end of the recording cannot be counted (its session
  closes as `unrecorded` instead). Null on one recorded before the count existed. Recording is
  best-effort, and this is how a gap shows.
- **Three end reasons** in `endReason`: `logging_off` (replay logging was turned off during the
  session), `shutdown` (the replication server recording it stopped, a deploy; the client
  reconnects to another server, where the same session continues and its end is replaced), and
  `paused` (recording paused because the app's logging setting could not be confirmed; the
  client sees nothing, and a later record reopens the session). `unrecorded` (no end was
  recorded; closed an hour after its last input) comes with the same Game API release.
- **Reads say when to retry.** `messages` throws `INPUT_LOG_TEMPORARILY_UNAVAILABLE` when the log
  cannot be read right now (it used to answer an empty page, or `INPUT_LOG_UNAVAILABLE`). A server
  runs one read per user, and two per app and per org, at a time: a read over that share waits
  for an earlier one within its own few-second deadline, and `INPUT_LOG_RATE_LIMITED` means the
  wait ran out. Both carry `extensions.retryable`: retry with the same cursor after a short
  back-off, a bounded number of times. A read whose request is closed stops and frees its
  share: pass `signal` in the options of `sessions` / `messages` (new) and abort a read nobody
  will see, say when the user opens another session. An operation may select
  `inputLogMessages` only once.
- **A `signal` keeps the request timeout.** A `signal` passed to a request
  (`client.gql.request(document, variables, { signal })`, and the input log's new option) used
  to replace the client's timeout, so a request with one could wait for ever, and an abort
  rejected as `CrowdyTimeoutError`. It now runs alongside the timeout, and aborting rejects with
  the signal's reason.
- **A cursor belongs to its session.** `BAD_USER_INPUT` for a malformed cursor or one from another
  session (until this Game API, a cursor from another session was not detected and the read just
  returned fewer inputs).
- **`apps.update(appId, { replayLoggingEnabled: true })`** needs a spendable balance that covers
  the projected cost of keeping one retention period of the app's recent traffic; the
  `INPUT_LOG_FUNDS_NEEDED` refusal's `extensions.requiredMicrousd` and `spendableMicrousd` say how
  much. Recordings already kept go on billing after logging is turned off, until they age out.

Paging a session, the loop that does not stop early:

```ts
import { CrowdyGraphQLError, decodeBase64 } from '@crowdedkingdoms/crowdyjs';

const RETRY = new Set(['INPUT_LOG_TEMPORARILY_UNAVAILABLE', 'INPUT_LOG_RATE_LIMITED']);
const MAX_RETRIES = 8; // in a row, about half a minute of back-off; then give up
const reading = new AbortController(); // abort() when the user moves on
let after: string | undefined;
for (let backoffMs = 250, retries = 0; ; ) {
  let page;
  try {
    page = await game.inputLog.messages(appId, gameTokenId, {
      first: 200,
      after,
      signal: reading.signal,
    });
  } catch (err) {
    if (!(err instanceof CrowdyGraphQLError) || !RETRY.has(String(err.code))) throw err;
    if (++retries > MAX_RETRIES) throw err;
    await new Promise((r) => setTimeout(r, backoffMs));
    backoffMs = Math.min(backoffMs * 2, 5_000);
    continue; // the same cursor: nothing is skipped
  }
  backoffMs = 250;
  retries = 0;
  for (const { node } of page.edges) handle(node.messageType, decodeBase64(node.body));
  if (!page.pageInfo.hasNextPage) break;
  after = page.pageInfo.endCursor ?? after;
}
```

Nothing in the SDK changed shape; the regenerated types add `missingRecords` and the refreshed
descriptions.

## 18.8.0: builds report the SDK version they compiled against

Additive, with one new floor: **the build documents select `ExecBuild.sdkVersion`, so 18.8.0
needs ck-api v2.40.2 or later** for `exec.build`, `buildStatus`, `waitForBuild`, `modBuild`,
`modClientBuild`, `modBuildStatus` and `waitForModBuild` (an older API refuses the selection).

- **`sdkVersion`** on every build: the version of `ckx-sdk` the platform compiled the build
  against (`crowdy-client-sdk` for a CLIENT half), from the toolchain of the API instance that
  ran it. The platform points a crate at its own copy of the SDK whatever version the crate
  names, so this, not your manifest, says what your code was checked against. `null` until the
  build starts, and for builds from before the platform recorded it. The build log's first line
  names the same toolchain.

`schema.gql` and the generated types carry cks-game-api `dev`'s SDL at #494.

## 18.7.0: voice helpers, channel audio, opcode 140 on the relay, wide voxels, self-echo, pause and access refusals

Additive, with reads that change for values they used to get wrong (the wide-voxel item) and one
new floor: **the token mutations (`portal.mintAppToken`, `exchangeCode`, `refresh`) select
`runtimeGate` and the `udpNotifications` subscription selects `ChannelAudioNotification`, so
18.7.0 needs the ck-api release after v2.39.0 that carries both** (an older one refuses the
selections). Channel audio and the voxel echo need Buddy v0.37.0.

- **Voice helpers** (`media/voice-frames.ts`, exported from the package entry): an optional
  convention for what an audio payload carries. A 10-byte header, little-endian, goes in front of
  each codec frame: version 1, codec (0 raw, 1 Opus 48 kHz mono, 2 G.711 µ-law 8 kHz), `u16` seq,
  `u32` timestamp in codec samples (milliseconds for raw), the frame's duration in ms, and flags
  (bit 0 the first packet after silence, bit 1 the last before it). `encodeVoiceHeader` /
  `encodeVoicePacket` write it; `decodeVoicePacket` returns `null` for a packet shorter than
  10 bytes or of another version and never throws. `VoicePacketizer` numbers one sender's frames
  across the seq and timestamp wraps and sets the flags (`packetize(frame, { last })`, `skip()`
  for silence). `VoiceJitterBuffer` takes `push(key, packet, nowMs)` per sender key and returns
  the due frames from `pull(key, nowMs)` / `poll(nowMs)`: in seq order, `targetDelayMs` (60) after
  a talk spurt's first packet, a gap (`frame: null`) for each one that never came, late packets
  dropped, at most `maxFrames` (64) a sender, starting over on a talk spurt or `resetAfterMs`
  (200) of silence. A spurt that starts while the one before still has frames waiting drops
  them. CrowdyCPP 0.60.0 has the same helpers and replays `test/unit/fixtures/voice-frames.json`.
  No codec ships: a browser encodes Opus with WebCodecs (the module doc has the settings). A game
  with a voice format of its own keeps it; positioning a voice stays the game's.
- **`genericSpatial`.** Opcode 140 (`GENERIC_SPATIAL_1`), an app-defined spatial payload such as
  CrowdyCPP's `Connection::sendGenericSpatial`, reaches the new `genericSpatial` handler of
  `udp.subscribe` (and `any`) as a `GenericSpatialNotification`: the spatial header fields and a
  base64 `payload`. The World Stores bus has a `genericSpatial` key. **Binary relay only**
  (`realtime: { binaryTransport: true }`): the GraphQL `udpNotifications` union has no member for
  140, so the proxy drops it and a client on the GraphQL transport never sees one. `UdpNotification`
  gains the member, so an exhaustive `switch` over `__typename` needs the new case.
- **`ChunkStore` keeps wide voxel types and other addresses.** Positions and types are the app's
  signed 16-bit values, which the platform does not check. An edit the 16×16×16 one-byte grid
  cannot hold (a type outside 0-255, a position outside 0-15) — a realtime update, a hydrated
  `voxelStates` entry, or a local `setVoxel` — is kept whole in the new `CachedChunk.overlay`
  (`ChunkOverlayVoxel`: `x`, `y`, `z`, `voxelType`, `state`; keyed by `voxelKey(x, y, z)`), and
  `voxelTypeAt` / `voxelStateAt` return it. What changes: a type outside 0-255 is no longer stored
  truncated (300 used to read as 44, -1 as 255); a position outside 0-15 no longer lands on
  another voxel (`(16, 0, 0)` used to overwrite `(0, 1, 0)`), and reading one returns the overlay's
  or nothing; and code that walks `chunk.voxels` itself sees 0 where an in-grid voxel's type is in
  the overlay. The store is a 16×16×16 helper; a game with other addressing reads the raw
  `voxelUpdate` events and `chunks.get`'s `voxelStates`.
- **`createGridHostCalls({ voxelBounds })`** sets the positions and types a CLIENT half's
  `voxel_set` may write, for a world that uses other signed 16-bit values. The default,
  `DEFAULT_GRID_VOXEL_BOUNDS`, is today's: positions 0-15, types 0-255. Bounds that are not
  integer ranges within -32768 to 32767 throw `RangeError` when the host calls are created.
- **Channel audio** (Buddy v0.37.0). `udp.sendChannelAudio({ channelId, uuid, payload,
  sequenceNumber? })` sends opcode 35 (opcode 17's layout and signing) on the binary relay, else
  the `sendChannelAudio` mutation; `payload` is base64, at most 1,024 bytes, and the server
  refuses it with `UNAUTHORIZED` (7) without the channel's `send_voice` and the app's
  `use_voice_chat`. There is no echo to the sender. Other members' frames arrive as opcode 36,
  standalone or bundled, as a `ChannelAudioNotification` (`channelId`, `uuid`, `audioData`
  base64, `sequenceNumber`, `epochMillis`) on the new `channelAudio` handler of `udp.subscribe`
  (and `any`) and the World Stores bus key `channelAudio`, on the binary relay and on the GraphQL
  transport alike (the `udpNotifications` subscription selects the union's
  `ChannelAudioNotification`, so it too needs that ck-api release). `channels.create` /
  `grids.createChannel` take `membersCanSpeak` (default false: the member role gets
  `send_voice`); `GridScope.channels` has `sendAudio(channelId, uuid, audioBase64)`;
  `serializeChannelAudio` is exported. The voice helpers are the payload: see the README.
- **UDP error 33, `APP_PAUSED`**: the replication server refuses a paused app's sends.
  `UDP_ERROR_NAMES[33]` and the generated `UdpErrorCode.AppPaused` name it.
- **Voxel edits are int16 and their state at most 1,024 bytes.** `udp.sendVoxelUpdate` and
  `ChunkStore.setVoxel` throw `RangeError` (nothing sent) for a position or type outside
  -32768..32767 or a state over 1,024 bytes (`assertVoxelEdit`, `VOXEL_STATE_MAX_BYTES`); the
  server answers those with `INVALID_REQUEST` (15). The 0-15 / 0-255 ranges in the docs were
  never enforced and are gone.
- **The echo of your own voxel edit.** Buddy v0.37.0 delivers every accepted edit back to its
  sender as a `VoxelUpdateNotification`. `ChunkStore` records each `setVoxel` (uuid, sequence,
  voxel) for 10 s and does not apply its echo again, so a local edit fires `onChunkChanged` once;
  it applies the echo only when another client's edit of the voxel arrived in between (the server
  ordered yours last) and no newer local edit of it is pending. A game reading `voxelUpdate`
  itself sees its own edits there now: compare the `uuid` and `sequenceNumber` with the send's.
- **Pause and access refusals.** `isAppPaused(gate)` reads `AppTokenResponse.runtimeGate` and
  `GameClientBootstrap.runtimeGate` (`{ status, reason }`; anything but `ACTIVE` is paused; a
  paused app still mints, so check before entering). `appPausedOf(err)` reads `APP_PAUSED`
  (`reason`), `accessRefusalOf(err)` `ACCESS_REVOKED` / `ACCESS_SUSPENDED` (`suspendedUntil`) /
  `ACCESS_NOT_GRANTED`, `actorExistsOf(err)` `ACTOR_EXISTS` (`ownedByCaller`), with their
  `*_CODE` constants.
- **New API wraps**: `users.playerProfile(userId)` and `users.playerProfiles(userIds)` (at most
  `PLAYER_PROFILES_MAX`, 100; `RangeError` above) for public `{ userId, gamertag, disambiguation }`;
  `users.get` documents that another user's private fields come back null.
  `appAccess.suspend(appId, userId, until, idempotencyKey?)`, `unsuspend`,
  `resyncTierGridPermissions` (`manage_access_tiers`); `suspendedUntil` on every access record.
  `exec.restartType(appId, nodeType)` → `{ nodeType, stopped }` (`manage_compute`);
  `exec.status` adds `budgetPauseReason`, `maxInstances`, `maxReservedMb`, `instanceLimit`,
  `instances`, `reservedMb`. `apps.get` / `apps.update` carry `claimOwnerKeys`;
  `chunks.get` / `getByDistance` carry `voxelStatesTruncated`; `gameClientBootstrap` carries
  `runtimeGate` and `wildernessWritesOpen`.

## 18.6.0: the input log

Additive. An app with replay logging on has its client inputs recorded, and `client.inputLog`
reads them back on the app-scoped client:

```ts
const { edges } = await game.inputLog.sessions(appId, { first: 20 });
const gameTokenId = edges[0].node.gameTokenId;
let after: string | undefined;
for (;;) {
  const page = await game.inputLog.messages(appId, gameTokenId, { first: 200, after });
  for (const { node } of page.edges) handle(node.messageType, decodeBase64(node.body));
  if (!page.pageInfo.hasNextPage) break;
  after = page.pageInfo.endCursor ?? after;
}
```

(Corrected in 18.9.0: the first version of this example stopped when `endCursor` came back null
even with `hasNextPage` true, which a v2.39 Game API answers when a read cannot start in time.
18.9.0's section has the loop with retries.)

A player reads only the sessions and inputs they sent; a holder of `manage_apps` on the app reads
every session. Keep paging while `hasNextPage` is true: a messages page can be short, or empty,
when it stopped at the server's time or scan limit. Inputs are kept for the published retention,
so an old session can still be listed after its inputs are gone. Both calls throw
`INPUT_LOG_UNAVAILABLE` on a deployment without input logging, and `messages` throws it, retryable
with the same cursor, when the log cannot be read right now.

`App.replayLoggingEnabled` is selected on every app read and set with `apps.update(appId,
{ replayLoggingEnabled: true })` (`manage_apps`). Turning it on is refused with
`INPUT_LOG_FUNDS_NEEDED` unless the org's wallet has a spendable balance or the org is exempt from
billing, because stored input logs are billed (crowdedkingdoms.com/pricing). It needs ck-api v2.39.0 or later: every app read selects
`replayLoggingEnabled`, which an older Game API refuses.

## 18.5.0: channel messages limited by distance

Additive. `client.udp.sendRangedChannelMessage(input)` publishes to a channel like
`sendChannelMessage`, but only members near an origin chunk receive it: a member gets it when one of
its live actors is in `input.appId` within `input.maxDistance` chunks of `input.chunk`, measured as
the straight-line distance between chunk coordinates, boundary included. `maxDistance` is an integer
from 0 (the origin chunk only) to 2147483647; it is not the 0-8 Chebyshev ring count spatial sends
take. A member with no live actor does not receive it.

```ts
await client.udp.sendRangedChannelMessage({
  channelId,
  uuid: self.uuid,
  payload: encodeBase64(bytes),
  appId,
  chunk: { x: '10', y: '0', z: '-4' },
  maxDistance: 6,
});
```

Members receive the ordinary `channelMessage` notification, so receivers need no change and an older
SDK receives these messages too. The send right is the channel's `send_messages`, as for
`sendChannelMessage`; a refusal arrives as a `genericError` (`UNAUTHORIZED`, or `INVALID_APP_ID` when
`appId` is not the token's app). It needs ck-api with `sendRangedChannelMessage` and Buddy v0.35.0.

## 18.4.1: the generated types come from graphql-codegen 7

No call changes, and the GraphQL documents the SDK sends are byte-for-byte the same. Thirteen types
built from operation results no longer declare an optional `__typename`, because the operations
never select it and it was always `undefined`: `BeginGamePublishResult`, `CompleteGamePublishResult`,
`CrowdyStudioPlayerWallet` (`balance()`), `ExecBuildArtifact`, `ExecModClientArtifact`, `ExecVersion`,
`GridChannel`, `GridToken`, `HostedGame`, `HostedGamePublish`, `HostedGameUpload`,
`UdpNotificationsSubscription` (its outer object; each notification keeps its `__typename`) and
`uploadPublishFiles`'s `uploads` parameter. Code that read `.__typename` on one of them now fails to
compile: delete the read, since it only ever saw `undefined`. The schema types (`Actor`, the inputs,
the enums) are unchanged.

## 18.4.0: the terms and age gate

**What it needs.** ck-api `v2.35.0` (cks-game-api #437, 2026-10-07). Against an older API the
two new calls fail as GraphQL validation errors; nothing else changes.

Since `v2.35.0` no gameplay token is issued until the player has agreed to the current required
legal documents (Game Terms, API Terms, SDK Developer Terms, Free Tier and Billing Basis,
Overworld Privacy Policy) and attested that they are at least 18, or the age of majority where
they live if that is higher. `portal.mintAppToken`, `portal.createAuthorizationCode` and
`portal.refresh` answer `LEGAL_ACCEPTANCE_REQUIRED`; `isLegalAcceptanceRequiredError` reads it.

- **A browser game on its own domain** changes nothing for sign-in: Studio's `/authorize` asks
  for both. A refresh refused this way cannot succeed on retry, so send the player back through
  `portal.signIn`. That also happens when a required document gets a new version.
- **A first-party page or a client outside a browser** shows its own two checkboxes, linking
  each document, then calls `client.auth.recordPlayerConsents({ acceptLegal: true,
  attestAgeOfMajority: true })` before minting. `client.auth.playerLegalAcceptance()` says
  whether that is still needed. Call it only for a player who ticked both boxes: it records
  their agreement.
- `client.auth.register` takes `acceptLegal` and `attestAgeOfMajority`. A browser request must
  send both `true` or it is refused before any account exists. A request with no browser origin
  may omit them and record them later.

The schema is cks-game-api `dev`'s after #437 (`npm run schema:sync:paths`, then
`npm run codegen`).

## 18.3.0: a game answers the page-held host calls

No API change. `createGridHostCalls` takes a `local.page(fn, args)` hook for the calls only the
page can answer: the player's input (`input_axes`, `input_look`, `input_key`), the player's own
body (`pose_get`, `pose_set`, `pose_release`, `teleport_request`), mod-owned actors
(`actor_spawn`, `actor_pose`, `actor_despawn`), the scene (`scene_catalog`, `scene_instances`),
presentation (`avatar_appearance`, `avatar_state_set`, `voice_set`, `video_set`) and the player's
own sends (`send_client_event`, `events_poll`, `send_text`, `send_actor_message`,
`send_channel_message`). Without the hook each is refused as not offered, as before. `clock` is
answered locally. The host catalog lists all of them as client calls the server refuses.

## 18.2.0: `ChunkStore` keeps the voxel edits it hydrated

No API change. Every voxel write but a chunk write-back lands only in the chunk's edit log: a
hub's or mod's `world.set_voxels`, `updateVoxel`, and realtime voxel updates. Since ck-api
`dev/v2.33.0` (cks-game-api #445) `getChunk` returns each recorded edit as a `voxelStates` entry
with its type, over a stored `voxels` that holds none of them. `ChunkStore` applies them when it
hydrates a loaded chunk: set `hydrateVoxelStates: true` unless you configure a
`voxelStateCodec` (the-construct does since construct 0.3.6), or a reload shows none of them.
(OI-2026-10-02-006)

- `ensureAround` no longer applies a chunk it has already loaded when the bulk load returns it
  again: the cube around a new center overlaps the old one, and the stored `voxels` put back
  over the cache wiped the hydrated edits (a hub's block vanished the moment the player crossed
  into a new chunk) and every realtime merge, and the chunk was never hydrated again. To load a
  chunk afresh, `pruneBeyond` it first, or call `hydrate(coord)`.
- `hydrate` puts the entries on a chunk stored with `voxels: null` (a zero grid under them); it
  used to drop their types. An entry without a state clears the state cached at its voxel, as a
  realtime merge without one does.

## 18.1.0: open grids, and where a connect token may go

Additive, except that `client.exec.connect` refuses a gateway it would once have dialed (below).
The two grid calls need a game API with cks-game-api #436 (ck-api `dev/v2.31.0`); nothing else
calls them.

- `client.gameApps.setOpenPermissions({ appId, gridId, permissionKeys })` (also
  `client.admin.grids`) opens a grid to every player with active access to the app: it replaces
  the keys the grid grants each of them, within its limits, and players who gain access later get
  them too. An empty `permissionKeys` closes it; `openPermissions(appId, gridId)` reads them. Both
  need `manage_apps`. Since #436 the most specific grid covering a chunk decides who may build
  there, so a zone nested in the world grid that everyone should build in must grant
  `update_voxel_data` itself. `BAD_REQUEST` refuses the world grid (open already), the four
  player-code keys, a key that is not an active grid key, and a 33rd open grid in one app.
  (OI-2026-09-30-007)
- `client.exec.connect` and `connectAsDeveloper` send the connect token only to a gateway that
  `execGatewayRefusal(gameApiUrl, gatewayUrl)` passes: `ws:` or `wss:`, `wss:` whenever the game
  API is `https:`, no credentials in the URL, and on the estate of the game API or of this
  release's default origin, as `BinaryRelayTransport` holds a reconnect directive to its estate.
  A loopback game API may name a loopback gateway (ck-exec's local cluster). Any other gateway is
  never dialed: the attempt fails `Unavailable` ("refusing the gateway …"), and a reconnect asks
  the game API again. `ExecConnection.open(gatewayUrl, token)` still dials what it is given.
  (OI-2026-09-30-010)
- A gateway's refusal of the connect token is `Denied` again under Node's `ws` package. Since
  ck-exec 0.10.0 a gateway answers the upgrade `HTTP 401` with the reason as its body, which
  `connect` now reads: `Denied: the gateway refused the connection (HTTP 401: <reason>)`.
  `HTTP 429` (a player past 16 sessions to one app through a gateway, or a gateway past its
  total) is `Unavailable` with its reason. A browser, and Node's built-in WebSocket, cannot read a
  refused upgrade, so there both stay `Unavailable`. A gateway before 0.10.0 closed with 4401,
  which is `Denied` everywhere, now for a call in flight when it closes as well.
  (OI-2026-09-29-002)
- `schema.gql` and the generated types are cks-game-api `dev`'s after #436.

## 18.0.4: a refused chunk write-back is dropped, and the wilderness setting

The P3 W5 security review's notes for the SDKs. The game API now refuses `updateChunk` with
`FORBIDDEN` for a player without edit permission on the chunk (someone else's claimed plot, a safe
zone) and while the app's wilderness is closed (cks-game-api #434, ck-api `dev/v2.30.0`).

- `ChunkStore` no longer retries a write-back forever. A write the server refuses (`FORBIDDEN`,
  `SCOPE_MISSING`, `BAD_REQUEST`, `BAD_USER_INPUT`, `NOT_FOUND`, `extensions.retryable: false`, or
  HTTP 400/403/404/413/422) is dropped after one attempt. One that can clear (`PLATFORM_BUSY`, a
  network drop, a timeout, a server error) is tried five times, 0.7 s, 1.4 s, 2.8 s and 5.6 s
  apart, then dropped. A dropped chunk keeps its local voxels and is no longer `dirty`.
- `ChunkStore.onWriteBackFailed(listener)` reports each dropped write-back as a
  `ChunkWriteBackFailure` (`chunk`, `coord`, `error`, `reason: 'refused' | 'exhausted'`,
  `attempts`). The store does not undo the edit: undo it, or prune the chunk and load it again.
- `ChunkStore.flush()` waits out the backoff and resolves with the write-backs it dropped
  (it resolved with nothing before, and looped forever on a refusal).
- `App.wildernessWritesOpen` is selected by `apps.app`, `appBySlug`, `forOrg`, `myApps`, `create`
  and `update`; `apps.update(appId, { wildernessWritesOpen: false })` closes the wilderness
  (`manage_apps`). The marketplace listings do not select it. Selecting it needs a game API with
  #434.

## 18.0.3: a player takes back their consent and their trust

Additive (OI-2026-09-28-001). It needs a game API with cks-game-api #431 (ck-api
`dev/v2.28.0`) for the two new calls; nothing else calls them.

- `client.exec.revokeClientModConsent(appId, modId)` takes back the player's consent to one
  CLIENT half, whatever hash they consented to (true when they had). While they trust its author
  on the grid it is still served to them.
- `client.exec.revokeAuthorTrust(appId, gridId, authorId)` stops trusting an author on a grid and
  takes back the player's consent to each of their CLIENT halves there (true when anything was
  taken back). It works from anywhere, not only inside the grid.
- `ExecClientHalves.revoke(modId)` stops a running CLIENT half and takes back the player's
  agreement to it: the consent, and when it ran through trust, the trust as well, consenting
  instead to the author's other running halves so those keep running. `forgetAuthor(authorId)`
  stops every CLIENT half of the author on the grid and takes the trust back. What was taken back
  is not asked about again on the grid until it changes; a new visit asks again. The runner's
  `exec` needs the two calls for these (`client.exec` has them); a stop for either reason is
  `'revoked'` (`ExecClientHalfStopReason`).

## 18.0.2: a CLIENT half holds to the page's rules

The P3 W5 security review of the clients. A CLIENT half is another player's code in your
player's browser; these close what it could reach that its consent never covered. Nothing else
changes, and no schema change.

- **`grid_permission_check` answers only for the code-permission keys**
  (`GRID_PERMISSION_CHECK_KEYS`: `write_server_code`, `run_server_code`, `write_client_code`,
  `run_client_code`) and refuses any other key as one the page cannot answer. It used to answer
  false, which a half could not tell from "not held": a game knows no other key for a grid.
- **A half's spatial and channel sends go out as an actor uuid the page derives**
  (`clientHalfActorUuid(gridId, name)`, 32 hex characters) from the one it names
  (`uuidHex`) or from `actorUuid`. It used to send as whatever uuid it named, the player's
  avatar or another player's included. The old all-zero default is gone.
- **`voxel_set`** takes a voxel inside its chunk (`voxelX/Y/Z` integers 0-15) and a type 0-255,
  on both the game's `local.setVoxel` and the API path; anything else is refused.
- **The broker refuses a call that names its chunk a second way** (`chunk`, `chunk_x`,
  `chunk_y`, `chunk_z`, and `chunkX/Y/Z` on a read). It checks `x`/`y`/`z` (reads) or
  `chunkX`/`chunkY`/`chunkZ` (`voxel_set`, `emit_spatial`); a game router must use those.
- **The glue bounds what it copies out of a module** before the copy: a host-call request over
  `GLUE_HOST_CALL_REQUEST_MAX_BYTES` is answered `request_too_large` unread, `state_set` refuses
  a blob over `GLUE_STATE_MAX_BYTES` (1 MiB; it returns 1), and a `handle_invoke` reply over
  `GLUE_INVOKE_REPLY_MAX_BYTES` (256 KiB, `PLAYER_CODE_INVOKE_MAX_BYTES`) fails the invoke.
- **`modClientArtifactBytes` refuses a summary whose `hostFunctions` are not all names**, as
  CrowdyCPP does.
- **The agent's draft tests need the player's OK on the page.** On ck-exec a draft test deploys
  the project's mod to the grid like a live deploy (players there who trust you run its CLIENT
  half), so `StudioDshBridge` asks `confirmLiveDeploy` for `studio.draftTest` too, with
  `mode: 'draft'`, and refuses it without the hook. The pane words the question for a draft.
- **Crowdy Studio stops a preview that finished starting after Stop**, a new run or a project
  switch; it used to keep running unseen.

# 17.14.0 ck-exec CLIENT halves

Dev-tier preview (cks-game-api #422, P3 W1). **The release needs a game API that has #422:**
the build and listing documents now select `ExecBuild.kind`, the artifacts' capability fields
and the listings' `client*` fields, which an older API refuses as a validation error. Deploy
the API first.

A mod can carry a **CLIENT half**: browser WASM from one `crowdy-client-sdk` crate, built on
the platform, attached to the mod and served by its grid to visitors who consent to it or
trust its author. It replaces the legacy grid-attached client mods, which keep working until
18.0.

- **`client.exec`**: `modClientBuild(appId, crate)` (a build of `kind` `client`; poll it with
  `modBuildStatus` / `waitForModBuild`), `modClientDeploy(appId, gridId, name, buildId)` →
  `ExecModClient`, `modClientDelete(appId, gridId, name)`, `gridClientMods(appId, gridId)` →
  `ExecGridClientMod[]` (with `capabilitySummary` and `authorCapabilitySummary` parsed beside
  the JSON), `consentClientMod(appId, modId, capabilityHash)`, `trustAuthor(appId, gridId,
  authorId, capabilityHash)`, `modClientArtifact(appId, modId)` and
  `modClientArtifactBytes(appId, modId)`, which decodes the module, recomputes its SHA-256 and
  refuses bytes that differ from `digest` (or a CLIENT ABI other than
  `EXEC_CLIENT_ABI_VERSION`, 0, or a capability summary that does not parse) with a
  `CrowdyProtocolError`. Errors are the API's: a stale
  hash is `CONFLICT`, every artifact refusal `NOT_FOUND`, more than 12 fetches a minute per
  player and mod `RATE_LIMITED`.
- **Types**: `ExecBuild.kind`; `ExecBuildArtifact` (`capabilitySummaryJson`,
  `capabilitySummary`, `capabilityHash`, `tickIntervalMs`, null for a ck-exec module);
  `ExecModListing.clientDigest`, `clientCapabilitySummaryJson`, `clientCapabilitySummary`,
  `clientCapabilityHash`, `clientTickIntervalMs`; `ExecClientCapabilitySummary`,
  `ExecModClient`, `ExecGridClientMod`, `ExecModClientArtifact`, `ExecModClientArtifactBytes`.
- **`ExecClientHalves`**, the exec twin of the-construct's `runConsentedGridMod` and
  `ClientModLifecycle`: tell it the grid (`enterGrid`) and `refresh()` on a cadence. It lists
  the grid's CLIENT halves, stops the ones removed or changed (keyed by `modId`, `digest`,
  `capabilityHash` and tick interval), asks the player once per author (`trustAuthor`) or per
  CLIENT half (`ask: 'mod'`, `consentClientMod`) through your `confirm`, fetches and caches by
  digest, and runs each in a `PlayerCodeBroker` with its fuel budget and tick interval.
  `NOT_FOUND` holds a CLIENT half back 15 s, `RATE_LIMITED` 60 s, refused bytes and a tripped
  circuit 60 s.
- **`PlayerCodeBroker({ engine: 'ck-exec' })`**: the allowlist is `EXEC_CLIENT_HOST_CALLS`,
  exactly what crowdy-client-sdk calls (the client catalog less the Game Model group,
  `sessions_list` and `grid_state_*`); the glue offers exactly `EXEC_CLIENT_ABI_IMPORTS`
  (`ck::{log,now_ms,state_get,state_set,host_call}`, `wasi_snapshot_preview1::random_get`),
  refuses a module without the `ck_fuel` meter, and the broker will not start without
  `artifactHash`, `fuelPerDispatch` and `consentedHostCalls` (the served capability summary's
  `hostFunctions`). A call outside that summary is refused too: the build derives the summary by
  scanning the module for host-call names, so a name assembled at run time would otherwise reach
  calls the player never consented to. The default, `'player-compute'`, is unchanged for legacy
  CLIENT modules. `startGridMod`'s wasm spec takes `engine` and `consentedHostCalls` too.
- **Crowdy Studio's CLIENT target runs on ck-exec** with `serverEngine: 'ck-exec'` (the
  default when `exec` is present). A new CLIENT target starts from a `crowdy-client-sdk` crate
  (`createCrowdyStudioStarterProject({ engine: 'ck-exec' })`); Test draft and Deploy live
  build it with `modClientBuild`, attach it to the project's mod with `modClientDeploy`,
  consent to it as its author and preview the served module with `engine: 'ck-exec'`. A
  CLIENT-only project's CLIENT half rides the mod named for its CLIENT module (which must be a
  mod name now): with no such mod of the player's on the grid, Studio deploys the mod starter's
  server half under it first and says so in the build log, switches it on, and Stop switches
  it off. The preview loads only for a player with `run_client_code` standing in the grid. On
  ck-exec no target reads player compute usage, and the pairing select is disabled.
- **`CrowdyStudioMods` gained `myMods`, `modClientBuild`, `modClientDeploy`,
  `consentClientMod` and `modClientArtifactBytes`.** Pass `client.exec`; a hand-written
  stand-in needs those too.
- **Superseded** (`@deprecated`, removed in 18.0): `marketplace.gridClientMods`,
  `consentGridClientMod`, `trustGridAuthor`, `clientArtifact`, `clientArtifactBytes`, and
  `GridScope.compute.clientMods`.

Existing CLIENT projects keep their files: a CLIENT crate on `crowdy-compute-sdk` is refused on
ck-exec before any build, with what to change (the SDK line becomes
`crowdy-client-sdk = "0.1.0"`, `crowdy_compute_sdk` becomes `crowdy_client_sdk`; the host
calls are the same less the Game Model, sessions and grid state, `grid_state_get` /
`grid_state_set`, which a mod's server half holds now). `serverEngine: 'player-compute'` keeps
both targets on legacy player compute until 18.0.

**Studio's CLIENT target on ck-exec needs ck-api `v2.25.1` or later.** `v2.24.0` and
`v2.25.0` refuse to save a `crowdy-client-sdk` crate in a Studio project
(`CROWDY_STUDIO_MANIFEST_INVALID`, cks-game-api #425), so a CLIENT project cannot start there;
the SDK calls themselves need only `v2.24.0`.

# 17.13.0 ck-exec observability

Additive (dev-tier preview; ck-api `v2.22.0`).

- `client.exec.endpointStats(appId, { nodeType?, sinceMinutes? })` returns `ExecEndpointStat[]`:
  per endpoint (`nodeType`, `method`) the `calls`, `appErrors`, `busy`, `denied`,
  `deadlineExceeded`, `otherErrors` and `timedCalls` in the window, `latencyMsAvg` /
  `latencyMsMax` over the timed calls (null when none), and `firstMinute` / `lastMinute`.
- `client.exec.logs(appId, { flow })` keeps only one flow's lines, and every `ExecLogLine` (also
  from `modLogs`) has `flow`: 32 lowercase hex digits, or null for a line written outside a call.
- `ExecVersion` has `manifestJson` and `manifest` (`ExecManifest`, parsed), null when the
  version's row is gone; a type's spawn seed is its size, `seed_bytes`.
- `CrowdyExecError.rateLimited` and `retryAfterMs`. A call over a player's limit (120 per 10 s
  per app and host) is refused `Busy` with a message starting `rate limited`; wait
  `retryAfterMs` before calling again. The SDK never retries `Busy` itself.
- Now exported: `ExecLogLine`, `ExecLogsOptions`, `ExecInstance`, `ExecVersion`, `ExecManifest`,
  `ExecManifestType`, `ExecAppStatus`, `ExecEndpointStat`, `ExecEndpointStatsOptions`.

# 17.13.0 Crowdy Studio runs SERVER code on ck-exec by default

**A behaviour change for embedders; no signature is removed.** The platform is switching
legacy player compute off (the game API answers `ENGINE_SWITCHED_OFF`, HTTP 503), so
Crowdy Studio's SERVER target moves to ck-exec mods, which 17.12.0 offered behind an option.

- **`createCrowdyStudioEmbed` / `CrowdyStudioEmbed`: `serverEngine` now defaults to
  `'ck-exec'` when `client.exec` is present** (every `CrowdyClient`), and to
  `'player-compute'` only for a client without it. An embed that passed nothing now builds
  and runs SERVER code as the grid's mod. Pass `serverEngine: 'player-compute'` to keep the
  legacy engine until it is removed; `'ck-exec'` without `exec` is refused at mount, as
  before.
- **`CrowdyStudioController` and `mountCrowdyStudio` take `serverEngine` too**, defaulting
  to `'ck-exec'` when `mods` is given and `'player-compute'` otherwise, so a direct caller
  keeps its engine until it passes `mods: client.exec`. `CrowdyStudioState.serverEngine`
  says which one runs.
- **On ck-exec a new project's SERVER target is the mod starter.** `createProject` asks
  `mods.modStarter(appId)` (`execModStarter`) and uses its `ckx-sdk` crate, with the Cargo
  package named for the project, instead of the legacy `crowdy-compute-sdk` crate; the
  server module name fits a mod's (48 characters, starting with a letter) and a full-stack
  project records pairing `NONE`, since a mod has no client pairing. The CLIENT crate is
  unchanged (17.14.0 moved it to ck-exec). `createCrowdyStudioStarterProject` takes the
  starter as `modStarter`.
- **Invoke, Logs, Runs and the budget line follow the engine.** On ck-exec, Invoke calls the
  mod's endpoint (default `state`, JSON arguments sent as MessagePack) over one exec
  connection, and the result is the decoded reply as JSON; Logs are the mod's `ctx.log`
  lines (`modLogs`; `CrowdyStudioRun.level` is set and the text is `errorMessage`); Runs
  stay empty (ck-exec keeps no run records); player compute usage is read only for a
  project with a CLIENT target, whose compiles still spend it.
- **`CrowdyStudioMods` gained `modStarter`, `modLogs` and `connect`.** Pass `client.exec`;
  a hand-written stand-in needs those three as well.
- **The mod build sends only the crate**: `Cargo.toml`, `README.md` and `src/**/*.rs`
  (grid program assets such as `programs/*.js` stay in the project), and a server module
  name that starts with a digit builds as crate `mod-<name>`.

Existing projects keep their files: a project created on the legacy engine has a
`crowdy-compute-sdk` crate, which a mod build refuses. Start a new project, or replace its
SERVER `Cargo.toml` and `src/lib.rs` with the mod starter's.

# CrowdyJS v17.7 — grid-scoped parity (DN-10)

**Additive, plus one coordinated break.** `17.7.0` (2026-09-22), on top of the
ck-api grid-parity release (grid channels, the grid event bus, grid sessions,
grid-scoped tokens). Everything that worked keeps its signature, with one
exception: **the crowdy-dsh bridge protocol is now v4**, so this CrowdyJS
pairs with `@crowdedkingdoms/crowdy-dsh` 0.4 and later (a v3 worker's frames
are dropped, as every version bump does).

- **`client.grid(appId, gridId, box?)`** returns a `GridScope`: one grid,
  bound once. `channels` (list/create/join/leave/send grid channels),
  `sessions` (games hosted inside the grid), `model` (the player-tier Game
  Model), `compute` (deploy/invoke/client mods) and `send` (replication whose
  ORIGIN is in the grid; reach follows `distance`). World helpers check the
  chunk locally and throw `GridScopeError` before any request.
- **`client.grids`**: `mintToken` (a grid-scoped token: an app token narrowed
  to one grid, deny-by-default on the server), `createChannel`, `channels`.
- **New subpath `@crowdedkingdoms/crowdyjs/grid-program`**: run
  player-authored JS with the full SDK inside a grid. The program calls
  `createGridProgramClient(port)` in a network-less sandbox; the page calls
  `hostGridProgram({ port, scope, graphqlUrl, graphqlWsUrl })`, which relays
  HTTP and realtime with a grid token the program never sees.
- **`startGridMod` / `createGridHostCalls`**: one runtime for Rust CLIENT
  mods and JS grid programs. `createGridHostCalls` answers every CLIENT host
  call in the platform catalog through CrowdyJS, confined to the grid, with
  optional game-local fast paths.
- **Player runtime.** The broker allowlist is built from the platform host
  catalog (`GENERATED_HOST_CATALOG`, drift-checked against ck-api's
  `compute-toolchain/host-catalog.json`). New client host calls:
  `emit_channel`, `emit_event` (a page-local grid event bus; `on_event`
  delivery), `container_get_batch`, `edge_add`/`edge_delete`,
  `sessions_list`, `avatar_state_get`. `PlayerCodeGridBounds` takes an
  optional `gridId` (the event bus and self-grid checks need it), and the
  broker takes `moduleName` and `eventBus`.
- **Sessions**: `GmSession.gridId`; `gameModel.sessions({ gridId })`;
  `createSession({ gridId })` (grid owner only).
- **Transport seams**: `createCrowdyClient({ fetch, realtime: { webSocketImpl } })`.
- **crowdy-dsh bridge v4**: `grid.context`, `grid.programRun`,
  `grid.programStatus`, answered through a new optional
  `CrowdyStudioDshHost.grid` capability.

# CrowdyJS v17.5 — bulk containers

**Additive.** `17.5.0` (2026-09-16), on top of ck-api `v2.6.0`. Tracks the cks-game-api bulk-container changes of 2026-09-16
(paging in SQL, seed `bindingKey`, `gameModelContainerStates`, `seedFromApp`,
container-type `scope`). Every existing method keeps its signature.

- **`containers` pages for real, and the page has bounds.** An omitted `limit`
  now returns **200 rows** (it used to return every row of the type) and the
  maximum is **1,000** (`BAD_REQUEST` above). Without `where` the page is read
  in SQL; with `where` the predicates are evaluated after a bounded read
  (10,000 rows of the type; larger is refused). **A caller that relied on an
  unbounded list must page.** `bindingKey` is now forwarded by the SDK's
  document — before this the get-by-key read documented on `containers` was
  silently a full list.
- **New: `containerStates({ appId, containerIds })`** — the bulk twin of
  `containerState`, up to 500 ids, same per-row visibility, missing ids
  omitted, input order kept.
- **`seed`: a container may name its own `bindingKey`** (on a type that is
  `instantiableBy: 'admin'` or carries a `bindPolicyJson`; not beginning with
  `seed:`), so a runtime `gameModelEnsureContainer` later resolves the same
  row; a caller-keyed row that already exists is adopted only if its owner
  matches, so a player who claimed the key first is never written onto; at
  most **1,000 containers per call**, all-or-nothing. A container type
  may declare **`scope: 'app' | 'session'`**.
- **`createSession({ seedFromApp: { typeNames, initialState? } })`** stamps
  the app's keyed template rows of those types into the new session in the
  creation transaction (at most 2,000 rows; refused above). `GmSession` gains
  `seededContainerCount` (create response only; null on later reads); the
  `created` event payload carries `containersSeeded`. Template types must be
  `instantiableBy: 'admin'` or carry a `bindPolicyJson`; a plain member type
  and an `'app'`-scoped type are refused. **Retention is opt-in and touches only the stamped copies:** on a
  tier whose operator sets `GM_SESSION_CONTAINER_RETENTION_DAYS` (default 0,
  off), the copies of a session ended that long ago are dropped; rows a player
  ensured or an admin created in the session are never purged, so a session
  used as a save keeps its hand-made state either way. A tier that runs
  `seedFromApp` with retention off keeps every copy of every match.
- **`kit.matches.create({ seedFromApp })`** forwards the same option.
- **`GmContainerType.scope`** is read back; on an `'app'`-scoped type,
  `createContainer` / `gameModelEnsureContainer` with a `sessionId` are refused
  with `CONTAINER_TYPE_APP_SCOPED`; flipping a type to `'app'` is refused while
  it holds session-scoped rows.

# CrowdyJS v17.4 — the session system

**Additive.** `17.4.0` (2026-09-14), on top of ck-api `v2.3.0`. Tracks cks-game-api
PR #319 (the game-model session system). Every existing session method keeps its signature and every
field it returned; the SDK adds what the server now knows about a session.

- **Roster, admission, capacity, host.** `GmSession` gains `admission`
  (`open | locked | closed`), `maxParticipants`, `participantCount`,
  `hostUserId`, `hostTerm`, `revision`, `endedAt`, `endReason`, `createdAt`.
  `createSession` accepts `maxParticipants`, `admission`, `emptyTimeoutSec`,
  `presence` and `idempotencyKey`; `sessions` filters by `admission` and
  `hostUserId` and takes a `limit`.
- **New methods on `client.gameModel`:** `leaveSession`, `setSessionAdmission`,
  `transferSessionHost`, `endSession` (host or app admin; all accept
  `expectedHostTerm` and `idempotencyKey`), `sessionSnapshot`, `sessionEvents`,
  `sessionInspect` (`manage_apps`), and the `sessionChanged` subscription
  (`{ appId, sessionId, afterRevision? }`; same handler shape as
  `containerChanged`). The contract is the player-count feed's: pull the
  snapshot, apply events above its revision, re-pull on a gap.
- **Reconnection is a rejoin.** `joinSession` on a session you are in returns
  your row with `incarnation + 1`; the join result is now the full roster row
  (`state`, `incarnation`, `actorUuid`, `joinedAt`, `leftAt`, `leftReason`).
  **`leaveSession` requires that `incarnation`** — there is no "leave
  regardless", so a stale client can never remove the one that took over
  (`SESSION_INCARNATION_STALE`).
- **Presence is your actor — a behaviour change every consumer inherits from
  the server, with no SDK call involved.** A joined participant with no fresh
  Buddy actor in the app after the join grace window (60 s by default) is
  marked `left` / `presence_expired`, and a session nobody has been joined to
  for longer than its `emptyTimeoutSec` (5 min by default; `0` disables) is
  ended as `abandoned`. A client that only speaks GraphQL therefore drops out
  of a session it never replicates in. Pass `actorUuid` on join to bind
  presence to one specific actor (your own; 32-hex, the uuid you send on
  `udp.sendActorUpdate` / `session.self.uuid`). Do **not** pass the match kit's
  channel-ping uuid — it never spawns in Buddy.
- **Opting out: `presence: 'none'`.** A session created with
  `createSession({ ..., presence: 'none' })` is never judged by actor presence
  (`GmSession.presence` reports the mode; `sessionInspect` shows its rows as
  `presence: 'none'`). Its roster's only exits are `leaveSession`, `endSession`
  and the empty timeout once everyone has left. Use it for turn-based play that
  talks GraphQL and channel pings and never replicates an actor. The mode is
  fixed at creation. A GraphQL-only session that does **not** opt out empties
  after the grace window and is abandoned after the timeout.
- **The `sessionChanged` push is per datacenter; the events table is the
  record.** A revision committed in one region wakes subscribers on that
  region's API replicas; `sessionEvents(afterRevision)` (and the replay the
  subscription performs on connect) reads the durable rows, so a subscriber
  reconnecting anywhere catches up from the revision it last saw.
- **Error codes added:** `SESSION_FULL`, `SESSION_LOCKED`, `SESSION_CLOSED`,
  `SESSION_ENDED`, `SESSION_NOT_PARTICIPANT` (the caller is not joined),
  `SESSION_TARGET_NOT_PARTICIPANT` (the user named to `transferSessionHost` is
  not joined), `SESSION_INCARNATION_STALE`, `SESSION_HOST_TERM_STALE` — all on
  `CrowdyGraphQLError.code`.
- **`kit.matches` creates its session with `presence: 'none'`, and now leaves
  and ends it.** A kit match is GraphQL plus channel pings; its `actorUuid` is
  only the channel-message sender id and never spawns in Buddy, so under the
  default mode every player would be expired after the grace window. Because
  nothing expires anybody, the kit owns the roster's exits: new
  **`kit.matches.leave(match, incarnation?)`** calls `leaveSession` with the
  incarnation the kit remembered from `create` / `join` on this instance (or
  the one you pass) and leaves the match channel; **`finish()` now ends the
  backing session** (`endSession`, reason `completed`) after a successful
  `end_match`, so the roster is cleared and the session's events become
  eligible for retention; the result's `sessionEnd` says what happened to the
  session (`'ended'`, `'already_ended'` for a replayed finish, `'forbidden'`
  when `end_match` admitted the caller but the session did not -- the creator
  who already left, or the app's elected host who is not the session host -- in
  which case the match is finished, the session is not, and nothing is thrown;
  an app admin can `gameModel.endSession` it). An emptied
  session that was never finished is abandoned by the empty timeout. Otherwise the kit is unchanged: capacity
  still lives in `MatchMeta` and join does not bind an actor. Moving it onto
  session capacity / admission / host is a later, separate change.

No removals.

# CrowdyJS v17.3 — "Create repository on GitHub" (additive)

`17.3.0` (2026-09-14), tracks ck-api `v2.3.0`. Nothing removed. (Written as 17.1 while two other trains — binary-relay bundles 17.1.0 and Crowdy Games hosting 17.2.0 — shipped ahead of it.)

- `CrowdyStudioGitHubStatus.repositorySelection` (`'all' | 'selected' | null`):
  which repositories the installation covers. A repository created on GitHub
  afterwards must be added to a `selected` installation (at `installUrl`)
  before it can be bound.
- `githubNewRepositoryUrl({ owner, name, description, visibility })` and
  `githubRepositorySlug(name)` (from `@crowdedkingdoms/crowdyjs/crowdy-studio`):
  GitHub's `/new` page prefilled for a mod. The App holds installation tokens
  only and cannot create a repository; this makes the modder's own click a
  short one.
- `CrowdyStudioController.createGitHubRepository()` opens that page for the
  open project (connected login as owner, project name slugged, private) and
  sets `state.githubPendingRepo` to `owner/name`; the card's bind input is
  prefilled with it and defaults to PUSH_PROJECT. On a game's app token the
  bind itself still happens in hosted Studio; the message says so.
- ck-api `v2.3.0`: a PUSH_PROJECT bind seeds a `README.md` (project name,
  description, layout) when the branch has none, and treats an empty-tree
  branch as empty rather than missing.

# CrowdyJS v17.2 — publish to Crowdy Games; sign-in under the shell

**Retired on 2026-10-29.** Crowded Kingdoms no longer hosts games, so both additions below,
`client.hosting` (with `@crowdedkingdoms/crowdyjs/hosting`) and `EmbeddedHost`, are deprecated
and dormant: the hosting API answers `CONTENT_HOSTING_DISABLED` on every tier, and no shell
frames a game. See
[18.23.1: Crowded Kingdoms no longer hosts games](#18231-crowded-kingdoms-no-longer-hosts-games).

**Additive.** `17.2.0` (2026-09-14). Tracks ck-api `v2.1.0` (third-party game
hosting). Nothing existing changes shape; two things are new.

- **`client.hosting`** wraps the hosting surface: `claim({ appId, slug? })`,
  `beginPublish({ slug, files })`, `completePublish(slug, publishId)`,
  `abandonPublish`, `setEnabled`, `publishes`, `mine`; public `game(slug)` and
  `listed()`; operator `all()`, `setListing`, `takeDown`. Every mutation needs an
  identity session with `manage_apps` (a game's own app token is refused, so a
  bundle can never publish a replacement for itself). The new subpath
  `@crowdedkingdoms/crowdyjs/hosting` exports `publishDirectory(client, { dir,
  slug })` and `manifestForDirectory(dir)` for Node; the root exports
  `uploadPublishFiles` for a browser tool.
- **`EmbeddedHost`** (`client.embeddedHost`, `CrowdyClientConfig.embeddedHost`):
  when a game published to Crowdy Games runs inside the first-party shell's
  iframe, `portal.signIn` learns the shell's return URL and Studio origin from a
  `crowdyjs:host-hello`, uses the shell's page as `redirect_uri`, and asks the
  shell to navigate (`crowdyjs:navigate`) instead of `location.assign`. The PKCE
  verifier stays in the game origin; `handleSignInCallback` is unchanged because
  the shell relays `?code=&state=` into the iframe's `src`. Detection is a bounded
  hello (1.5 s) and falls back to the ordinary flow, so a self-hosted or
  top-level game behaves exactly as before. `SignInParams.embedded: false` or
  `createCrowdyClient({ embeddedHost: false })` opts out. `portal.embeddedHostInfo()`
  tells a game whether it is under a shell.

No removals. Error codes added: `CONTENT_HOSTING_DISABLED`,
`HOSTED_SLUG_UNAVAILABLE`, `HOSTED_MANIFEST_INVALID`, `HOSTED_PUBLISH_INCOMPLETE`,
`HOSTED_GAME_TAKEN_DOWN`.
# CrowdyJS v17.1 — binary-relay sends are bundled

**Nothing removed.** `17.1.0` (2026-09-13). On the binary relay
(`realtime.binaryTransport: true`) the SDK now packs the messages you send
within a short window into one `MESSAGE_BUNDLE` datagram
(`[2]{[u16 LE len][signed message]}…`) — the framing the server has always
used for its notifications, accepted on the uplink by Buddy v0.27.0+. Every
member is still a complete, individually HMAC-signed message; only the datagram
boundary moved. The GraphQL transport is unchanged: the proxy signs one message
per mutation and cannot bundle.

What changes for you:

- **Nothing in the send API.** `client.udp.sendActorUpdate` and friends resolve
  as before. On the relay a send is now *accepted* rather than *transmitted*
  when it resolves: the frame leaves when `realtime.bundleWindowMs` (default
  `1`) has passed since the bundle opened, when the next message would not fit
  in 1232 bytes or the 32-member cap, on `client.udp.flushSends()` (also
  `client.realtime.flushSends()`), after every `...AndWait` send, and on
  `disconnect()`. A lone message is sent unwrapped, so a client sending one
  message per window puts the same bytes on the wire it always did. A message
  too large to travel inside any bundle (> 1229 bytes) goes alone.
- **Frame-end flush.** A game loop that sends several updates per frame gets
  them in one datagram with no extra latency by calling
  `client.udp.flushSends()` at the end of the frame; otherwise the window
  timer flushes within ~1 ms. In a **hidden tab** (`document.visibilityState
  === 'hidden'`) browsers clamp timers to a second or more, so the transport
  flushes every send immediately there — a background heartbeat leaves as it
  always did.
- **Counters.** `client.realtime.binaryRelayStats()` returns
  `{ messagesSent, framesSent, bundlesSent, bytesSent, messagesDropped }`
  (`framesSent <= messagesSent`; `messagesDropped` counts members that were
  pending when the socket went away inside the window). A local diagnostic,
  not a bill.
- **Server requirement.** The replication server must unpack client bundles
  (Buddy v0.27.0+). Against an older server set `realtime.bundleSends: false`;
  otherwise any two messages sent within a window are dropped together.
- **Opt out.** `realtime: { bundleSends: false }` is exactly the 17.0
  behaviour: one BINARY frame per message, sent synchronously.

Added:

- `RealtimeConfig.bundleSends` (default `true`), `RealtimeConfig.bundleWindowMs`
  (default `1`).
- `client.udp.flushSends()`, `client.realtime.flushSends()`,
  `client.realtime.binaryRelayStats()`.
- `BinaryRelayTransport.flushSends()` / `.stats()`; `BinaryRelayConfig.bundleSends`
  / `.bundleWindowMs`; `BinaryRelaySendStats`.
- Wire helpers: `packMessageBundle`, `bundleSizeOf`, `BUNDLE_HEADER_BYTES`,
  `BUNDLE_LENGTH_PREFIX_BYTES`, `RELAY_MAX_BUNDLE_MEMBERS`,
  `RELAY_MAX_BUNDLE_MEMBER_BYTES`.

CrowdyCPP 0.36.0 ships the same behaviour natively (`Config::bundleSends`,
`Config::bundleWindowMs`, `Connection::flushSends()`, `Stats::bundlesSent`).

# CrowdyJS v17.0 — a bound GitHub repository is the working tree; GitHub stays optional

**Breaking.** `17.0.0` (2026-09-13). Tracks ck-api `v2.0.0`. A project is
`source: 'STUDIO'` until its owner binds a repository and `'GITHUB'` while one
is bound; `createProject` is unchanged and GitHub is never required. While
bound, the project's `files` are the **server's mirror** of the rust under the
repository's layout roots at `github.sha`, read exactly as before — and every
save commits: `client.crowdyStudio.saveProject` sends each changed file as its
own `crowdyStudioGitHubPutFile` (or `DeleteFile`) carrying
`expectedCommitSha`, then metadata as a plain project save with no file
bodies. A stale commit is the same `CrowdyStudioRevisionConflictError` the
editor already recovers from. The controller does not know which path ran.

Removed:

- `CrowdyStudioGitHubTransport.setAutosave`, `CrowdyStudioGitHubStatus.autosave`
  and the "Also push autosaves" toggle: there is nothing to opt into, saves
  commit.
- `CrowdyStudioController.pushToGitHub`, `pullFromGitHub`,
  `setGitHubAutosave`, and the Push / Pull buttons on the card. Bind pushes
  (or takes) once; after that the repository is the tree.
- From `@crowdedkingdoms/crowdyjs/crowdy-studio` (the `github/sync` module):
  `parseCrowdyJson`, `layoutFromTree`, `resolveGitHubLayout`,
  `pullStudioFilesFromGitHub`, `pushStudioFilesToGitHub`,
  `mergeStudioFilesFromGitHub`, `studioFilesMissingOnGitHub`,
  `DEFAULT_FULL_STACK_CROWDY_JSON`, `GitHubLayout`, `GitHubFiles`. The SDK no
  longer parses `crowdy.json`; `client.crowdyStudioGitHub.layout()` is the
  only grammar. `studioFileToRepoPath` / `repoPathToStudioFile` remain, now
  taking the API layout.
- `DeployPlayerComputeInput.sourceFilesJson`, `sdkVersion`, `abiVersion`:
  `client.playerCompute.deploy` takes `projectId` (+ `commitSha` for a GITHUB
  project) and the server resolves the source. No client body is compiled.
- `crowdyStudioGitHubTree` returns `{ commitSha, entries }` rather than a bare
  list.

Added:

- `CrowdyStudioProject.source`, `.github` (`{ owner, repo, branch, sha }`);
  `CrowdyStudioProjectSummary.source`, `.github`, `.githubSha`.
- `CrowdyStudioGitHubTransport.bind({ …, initial })` — `'PUSH_PROJECT'`
  commits the project into the branch (refused with `GITHUB_REPO_HAS_FILES`
  when the branch already has rust under the roots), `'TAKE_REPOSITORY'`
  adopts the branch (refused with `GITHUB_REPO_EMPTY`). `refresh()` brings the
  mirror to the branch head after a push made elsewhere. `layout()`,
  `deleteFile()`. `putFile` / `deleteFile` take `expectedCommitSha`; the blob
  `sha` is optional (the server resolves it from that commit). `getFile` /
  `tree` / `layout` accept `commitSha`.
- `CrowdyStudioController.bindGitHubRepo(slug, initial)`, `refreshFromGitHub()`.
- `createCrowdyStudioEmbed` / `mountCrowdyStudio` `github?:` option for a host
  that holds an identity session (hosted first-party Studio). Games keep the
  default, `client.crowdyStudioGitHub` — the app-token client that plays. The
  API scopes every GitHub field to projects that token's user owns, so a game
  needs no identity session to author against GitHub, and a third-party game
  must never read one.
- `PlayerWasmModuleVersion.projectId`, `.sourceRevision`, `.githubCommitSha`.
- Bridge protocol **v3** (`CROWDY_DSH_PROTOCOL_VERSION = 3`): `DshProjectSummary`
  carries `source` / `githubSha`; `page.hello`, `page.project` and
  `page.saved` carry `source` / `githubSha`, and `page.project` fires whenever
  a bound project's commit moves (bind, refresh, save) so the worker's next
  write carries the current `expectedCommitSha`. `crowdy-dsh` `0.3.x` speaks
  v3; a v2 worker is refused by the frame guard.

Behaviour worth knowing:

- **17.0.1:** a bound save whose `expectedRevisionId` is older than the project
  the provider last returned is refused as `CrowdyStudioRevisionConflictError`
  before any commit. 17.0.0 rode the provider's own commit onto the branch in
  that case (found by the local end-to-end proof, not by a user).
- Bind, unbind and refresh refuse over unsaved edits and re-read the project
  afterwards (`reloadProject`), because `TAKE_REPOSITORY` and `refresh`
  replace its files and every path gives it a new `github.sha`.
- A multi-file save on a bound project is one commit per file. A stale race
  part-way through leaves the earlier commits on the branch and the project
  describing them; the conflict recovery re-reads and "keep my version"
  re-applies the remaining diffs against the new commit.
- `client.crowdyStudioGitHub` is `DATACENTER_ONLY` on the API: it must be the
  client that adopted the app's datacenter endpoint (the one that plays), not
  one pointed at the shared origin.

# CrowdyJS v16.0 — the Crowdy Agent dock is replaced by the in-browser DeepSeek Harness

**Breaking.** `16.0.0` (2026-09-11). Tracks the ck-api release that carries
the metered model endpoint (first dev release after `v1.98.0`): the 21
`crowdyStudioAgent*` session/run/lease/tool root fields this SDK used are gone
from that API, so a 15.x client loses its agent dock the moment it deploys,
whether or not the client upgrades.

Removed:

- `client.crowdyStudioAgent` (`CrowdyAgentGraphQLTransport`) and everything
  under `@crowdedkingdoms/crowdyjs/crowdy-agent`: `CrowdyStudioAgentController`,
  `CrowdyAgentToolRegistry`, `CrowdyAgentBrowserToolDispatcher`,
  `createCrowdyStudioAgentTools`, `CROWDY_AGENT_TOOL_REGISTRY_V1`, session
  resume, the `CrowdyStudioAgent.graphql` operations.
- The `agent` option of `mountCrowdyStudio` / `createCrowdyStudioEmbed`
  (`MountCrowdyStudioAgentOptions`) and the agent dock (`agent-dom-shell`).
- From `@crowdedkingdoms/crowdyjs/player-host`: `AgentControlLeaseManager`,
  `PlayerControlGate`, `AgentControlBanner`, `createPlayerHostAgentTools`.
  `PlayerHostAdapterV1`, its schemas, `CrowdyAgentError` and the preemption
  reason vocabulary stay (moved to `player-host/agent-errors.js` and
  `player-host/agent-types.js`).

Added:

- The `dsh` option of `mountCrowdyStudio` / `createCrowdyStudioEmbed`
  (`MountCrowdyStudioDshOptions`): `graphql`, `webBase`, `graphqlUrl`,
  `apiOrigin`, `getToken`, `persistScope`, `studioOrigin?`. `toggle` accepts
  `playerHost` (observe only) and `dshHost` (`captureFrame`, `describeView`,
  `clientLogs`).
- `@crowdedkingdoms/crowdyjs/crowdy-dsh`: `CrowdyStudioDshPane`,
  `StudioDshBridge`, `CrowdyStudioDshTransport` (`models`, `consent`,
  `setConsent`, `usage`; `modelBaseUrl` for `/v1/model`), the bridge protocol
  (`CROWDY_DSH_PROTOCOL_VERSION = 2`).
- `client.graphqlEndpoint`.
- `CrowdyStudioController.reloadProject()`; `dom-shell` takes a generic `dock`
  factory and an `onFixWithAi` hook.

Behaviour worth knowing:

- The harness runs in the player's browser and talks to the model through the
  tier's metered endpoint with the player's app token; usage is billed to the
  player's wallet by default, or the app's org wallet when its billing admin
  elected that. The token travels over the page/worker channel only and is
  never written to a seed file, the worker's filesystem or OPFS.
- A live deploy requested by the agent waits for the player to confirm in the
  pane (`confirmLiveDeploy` on `StudioDshBridgeOptions`); without that hook the
  request is refused.
- The agent iframe is same-origin (`BroadcastChannel`, OPFS) and carries
  `sandbox="allow-scripts allow-same-origin"`, which does not isolate it; the
  host's CSP on `/dsh/*` is the control. Serving the harness from its own
  origin over a `MessageChannel` relay is a tracked follow-up.
- Games ship the harness from the published `@crowdedkingdoms/crowdy-dsh`
  package (`dist/dsh-web/`), copied under a same-origin path at build time.

# CrowdyJS v15.11 — GitHub repositories for Crowdy Studio projects

**Nothing removed.** `15.11.0` (2026-09-09). Tracks ck-api `v1.96.0`.

- `client.crowdyStudioGitHub` (`CrowdyStudioGitHubTransport`): `status({appId, projectId})`,
  `connectUrl()`, `repos()`, `bind({appId, projectId, owner, repo, branch?})`,
  `unbind`, `setAutosave({..., autosave})`, `tree`, `getFile({..., path})`,
  `putFile({..., path, content, message, sha?})`. Reads and writes never name a
  repository; the game API resolves it from the project's bind and refuses a
  stale `sha` with `GITHUB_STALE_SHA`.
- `mountCrowdyStudio` / `CrowdyStudioController` accept `github` (the transport;
  `CrowdyStudioEmbed` passes `client.crowdyStudioGitHub` automatically). State
  gains `github`, `githubMessage`, `githubBusy`; methods `refreshGitHubStatus`,
  `connectGitHub`, `bindGitHubRepo`, `unbindGitHub`, `setGitHubAutosave`,
  `pushToGitHub`, `pullFromGitHub`.
- Autosave push is **opt-in per project** and off by default. Pull is explicit.
- `crowdy-studio/github/sync.js` exports the layout mapping helpers.

# CrowdyJS v15.10 — portal GitHub guard, Agent session resume

**Nothing removed.** `15.10.0` (2026-09-09). No ck-api version dependency.

- `portal.completeEntry(search?)` returns `null` without calling the API when
  the query has `github`, `installation_id`, or `setup_action`. A GitHub App
  install callback that lands on a game origin no longer overwrites the play
  token. Plain `?code=&state=` from hosted sign-in is unchanged.
- `CrowdyStudioAgentController.initialize()` lists sessions and reopens the
  remembered / most recent resumable session for the same app + project before
  calling `createSession`. Pass `sessionMemory` to control where the last
  session id is kept (defaults to `localStorage`). Closed or revoked sessions
  are never resumed. New exports: `pickResumableAgentSession`,
  `agentSessionMemoryKey`, `StudioSessionMemory`.
- Internal: agent error redaction and two path/slug helpers are linear scans
  with identical matches.

# CrowdyJS v15.9 — nearbyGrids, player_joined, bindPolicyJson

**Nothing removed.** `15.9.0` (2026-09-10). Tracks ck-api `v1.93.0`.

- `gameApps.nearbyGrids` lists overlapping grids (id + bounds). No permission
  keys and no impersonation `userId`. `nearbyPermissions` is unchanged.
- Codegen picks up `player_joined` (automations / compute `onEvent`) and
  `gameModelSeed` container upsert (`seed:<tempId>`).
- Studio ops return `bindPolicyJson` on container types. Authoring surface
  only — do not write live Titan Assault policies from the SDK.

# CrowdyJS v15.8 — Construct papercuts

**Nothing removed.** `15.8.0` (2026-09-09).

- `ChunkStore.setVoxel` without `state` **omits** `voxelState` instead of
  sending `''` (which the live `String!` schema refused). Pass `state` when
  you have one; ck-api is being changed to accept a missing/empty field.
- Studio starter `Cargo.toml` now lists `serde_json = "1"` next to
  `crowdy-compute-sdk` so `host_call` compiles.
- `PlayerCodeBroker` still ticks only when `tickIntervalMs` is set. The
  README minimal CLIENT example now sets it; the Studio embed already
  defaults `clientTickIntervalMs` to `1000`.
- `refreshGameplayToken` waits for in-flight `udp.sendActorUpdate` before
  disconnecting the old proxy. New UDP sends wait for an in-flight
  rotation and then use the fresh token. Use
  `client.waitForGameplayTokenRefresh()` if you send outside `UdpAPI`.

# CrowdyJS v15.7 — invoke policies apply to app admins

**Nothing removed, one input flag and one result field added.** ck-api `v1.89.0`
(2026-09-08).

Until now a caller holding `manage_apps` on the app skipped every Game Model
invoke policy implicitly, with nothing on the result to say so. A developer
testing their own game with their own account therefore saw `self.hp > 0` pass
at `hp = 0` and `owner_of_self` pass on another player's row. From ck-api
v1.89.0 an admin's `gameModel.invoke` is judged exactly like a player's.

- `InvokeFunctionInput.bypassPolicy?: boolean` (default `false`) skips the policy
  for one call. Honoured only with `manage_apps` — anyone else gets a thrown
  `CrowdyGraphQLError` with code `NOT_ALLOWED` and nothing runs.
- `GmInvokeResult.policyBypassed` is `true` on a result that skipped the policy,
  so a client can tell the two kinds of success apart. The server audit-logs the
  call.
- A policy refusal is still a resolved result: `success: false`,
  `fault.code === 'NOT_ALLOWED'`.

**Action:** if your GM console, seed script or admin tool relied on the old skip,
add `bypassPolicy: true` to those calls. Player code needs no change.

# CrowdyJS v15.6 — a browser game signs in through Studio, not through `auth.*`

**Nothing removed, two methods added, and a platform rule that decides which
of the two sign-in paths your code may take.** ck-api `v1.88.0` (2026-09-08).

## Direct sign-in is first-party only

`auth.login`, `auth.register`, `auth.requestLoginLink` / `completeLoginLink`,
`auth.socialLoginStart` / `socialLoginComplete`, `auth.checkAuthMethod`,
`auth.requestPasswordReset` / `resetPassword` are now served only to:

- **first-party browser origins** — Studio, and the crowdy.games host until 2026-09-14
  (that site was retired on 2026-10-29); and
- **non-browser callers** — anything that sends no `Origin` header (Node, a
  CLI, CrowdyCPP, tests).

From a browser page on **any other origin** (every customer's game) the API
refuses with `extensions.code` **`HOSTED_SIGN_IN_REQUIRED`** (403).
`isHostedSignInRequiredError(e)` recognises it. The reason is the player's
password: a form on a customer's domain that collects it is indistinguishable,
to the platform and to the player, from a phishing page.

## What to call instead: `portal.signIn` and `portal.handleSignInCallback`

```ts
// boot: finish a sign-in we are returning from (no-op without ?code=)
const entered = await client.portal.handleSignInCallback();

// "Sign in with Crowded Kingdoms" button
await client.portal.signIn({ appId, redirectUri: `${location.origin}/auth/callback` });
```

`signIn` sends the player to Studio's hosted `/authorize` with a PKCE
challenge; the player signs in there (and consents, if your app is not
trusted); Studio redirects back to your `redirectUri` with a one-time code;
`handleSignInCallback` exchanges it for an **app-scoped token** and stores it
on the client. You never held a session token, and you never needed one.

- The hosted page is derived from the API host you configured
  (`ck.<tier>.crowdedkingdoms.com` -> `studio.<tier>.crowdedkingdoms.com/authorize`,
  `localhost:3000` -> `localhost:3001`). Pass `authorizeUrl` to override;
  `defaultHostedSignInUrl(endpoint)` is the derivation.
- Your `redirectUri`'s **origin** must be one of the app's registered redirect
  URIs (Studio > Apps > client settings). That same entry is what puts your
  origin on the API's CORS allow-list, live, without a restart.
- `beginEntry` / `completeEntry` are the same two steps without the defaults
  and are unchanged. `handleAuthorizeRequest` is what Studio's page calls.

## If you are first-party or not in a browser, nothing changes

Studio, CrowdyCPP, load tools and scripts keep calling
`auth.login` / `register` and then `portal.mintAppToken(appId)`. The Overworld lobby did
too, until it stopped signing players in on 2026-09-14.

## Also in this release (server side, no SDK change)

- `resetPassword` now revokes **every** session of the account; `changePassword`
  every session but the calling one. A client that kept a second tab signed in
  will find it signed out after either.
- Ten failed `login` attempts for one address in fifteen minutes answer
  `RATE_LIMITED`; `register`, `checkAuthMethod`, the reset and resend mutations
  and `requestLoginLink` are rate-limited per address and per client too.
- GraphQL introspection is off on every tier; the SDL is published at
  docs.crowdedkingdoms.com and shipped in this package.

---

# CrowdyJS v15.4 — nothing runs for an app with no player in it

**One removal, one addition, and a change in what the platform does that no SDK
version can shield you from.** Read the third part even if you change no code.

## `alwaysOn` is gone

`compute.upsertModule({ alwaysOn: true })` is now **refused** by the platform with
`BAD_REQUEST`. The field is deprecated server-side, always reads `false`, and has
been dropped from the module fragment this SDK selects, so `modules()` and
`upsertModule()` no longer return it.

If you passed it, delete the argument. If you read it, delete the read — it told
you nothing after 2026-09-01 and told you something false before you upgraded.

## Modules and scheduled work now require a player

This is the part that is not about the SDK. A compute module ticks **only while
its app has at least one player connected**, anywhere in the fleet, and stops
when the last one leaves. Scheduled automations (`schedule` triggers, cron and
interval alike) and `gm_timers` behave the same way:

- **Automations** that come due while the app is empty are **skipped silently**
  and rescheduled from the moment a player returns. Missed runs are never made
  up.
- **Timers** whose deadline passes while the app is empty **wait** and fire on
  return. They are late, not lost.
- **`event` and `manual` triggers are unaffected** — something already asked.
- **Synchronous `compute.invoke` is unaffected** — it is a request, not a tick.

**What to change in your game.** Make scheduled work idempotent in *elapsed
time* rather than assuming a cadence:

```ts
// Fragile: stalls while nobody is playing, and resumes as if no time passed.
crop.growth += 1;

// Correct: right whenever anybody next looks at it.
const elapsedMs = now - crop.lastTick;
crop.growth += elapsedMs / MS_PER_GROWTH_STEP;
crop.lastTick = now;
```

Store expiries as **timestamps**, not as remaining-tick counters, so a status
effect that should have lapsed while the world was empty is treated as lapsed
instead of resuming with time left on it. The `worldsim` and `combat` blueprints'
docs previously said their automations "run with no client online"; that was true
and is not, and both have been corrected.

A world that genuinely must advance while empty should compute the elapsed time
on its first tick after a player returns. That is cheaper than ticking an empty
world and gives the same answer.

## Reservations split, and mean something different

`sharedEnvironment.setReservedThroughput()` is **new** — the mutation existed all
along and this SDK never wrapped it.

`App.reservedEgressBytesPerSec` is deprecated in favour of
`app.reservedUdpBytesPerSec`, joined by a second dimension,
`app.reservedGraphqlOpsPerSec`. Reserving one does not reserve the other. Both
are now selected by the `App` query.

Three things a reservation is **not**, all of which it either was or appeared to
be before:

1. **Not a ceiling.** It obliges the platform to keep that much capacity
   provisioned for you and does not cap what you may send. Traffic above the
   reserved rate is metered, not refused.
2. **Not a data allowance.** The monthly fee buys capacity, not volume, and is
   charged *in addition to* metered usage. Reserving 5 MB/s does not make the
   first 5 MB/s free.
3. **Not the way to lift the free-tier cap.** When this release shipped,
   unfunded free apps were shaped at roughly 1 MB/s; funding the org wallet or
   enabling auto-billing lifted that, and reserving did not. Until 2026-09-01 a
   reservation did double duty as a rate-limit bypass, which is why the old
   schema descriptions said so. Since 2026-11-09 CK shapes no app. Instead, it
   denies an unfunded app that uses more of a meter than its organization's free
   allowance has left (`insufficient_funds`), within about a minute; see
   [What "access denied" means](https://docs.crowdedkingdoms.com/management-api/shared-environment#what-access-denied-means).

## Also

The schema is resynced against the platform, which corrects a stale worked
example in the rate-card field docs: the illustrative price now reads 19c per
GiB, matching the shipped card rather than the pre-reprice figure.

---

# CrowdyJS v15.1 — password management (additive)

**Nothing breaks.** Four mutations the API has served all along are now wrapped,
so a game shipping this SDK has a first-class way to let a player set or change
a password:

| Method | Requires | For |
|---|---|---|
| `auth.requestPasswordReset(email)` | nothing | "I forgot my password" |
| `auth.resetPassword({ token, newPassword })` | the emailed token | completing that |
| `auth.changePassword({ currentPassword, newPassword })` | a session **and** the current password | an ordinary change |
| `auth.setInitialPassword(newPassword)` | a session, and the account must have **no** password | adding a first password |

**Why four and not one.** Each is defined by what the caller has already
*proven* — an emailed token, the current password, or the session — and
collapsing any pair deletes the proof. In particular `setInitialPassword` is not
`changePassword` with the check removed: it **refuses** when a password already
exists, and that refusal is what stops a stolen session from replacing a
credential the owner still knows. Route on the refusal instead of retrying.

**`setInitialPassword` emails a security notification to the account address**
on success, and that is deliberately the mitigation rather than a refusal: a
stolen session can already attach durable attacker-controlled access through
`linkIdentity`, so refusing here would close nothing and would leave the
legitimate user of a magic-link or social-only account with no door at all. If
you build UI for this, tell the user the email is coming.

**Three new error predicates**, because the three refusals need different
handling and a caller should not have to work out which is which:

- `isPasswordAlreadySetError(e)` — `setInitialPassword` refused; use
  `changePassword`.
- `isNoPasswordSetError(e)` — `changePassword` refused because there is none;
  use `setInitialPassword`.
- `isInvalidCurrentPasswordError(e)` — the current password is wrong; ask again.

**Use these rather than reading `extensions.code` yourself, and the reason is
worth knowing.** Each refusal has its own code — `PASSWORD_ALREADY_SET`,
`PASSWORD_NOT_SET`, `INVALID_CURRENT_PASSWORD` — only from **ck-api v1.60.0**.
Before that release the first two shared `UNAUTHENTICATED` with a genuinely
expired session and the third arrived as `INTERNAL_SERVER_ERROR`, so a caller
keying on the code signed the user out over a typo. Each predicate accepts the
new code **and** the older wording, so one pinned build works against a tier on
either side of that line. `isAlreadyRegisteredError` gained the same treatment
(`EMAIL_ALREADY_REGISTERED`).

None of the three means the session is gone. Sign a user out on
`UNAUTHENTICATED`, which from v1.60.0 says only that.

```ts
try {
  await client.auth.setInitialPassword(pw);
} catch (e) {
  if (isPasswordAlreadySetError(e)) {
    // They have one already — ask for it rather than replacing it blind.
    await client.auth.changePassword({ currentPassword: current, newPassword: pw });
  } else throw e;
}
```

`resetPassword` and `changePassword` do **not** revoke existing sessions. Follow
either with `auth.logoutAllDevices()` if that is the intent.

---

# CrowdyJS v15 — the dev auth bypass is gone (breaking)

`client.auth.devLogin()` is **removed**, and so is the `devToken` field on
`requestLoginLink`. Neither is deprecated or disabled — the server-side feature
they called is deleted from every tier, so a wrapper for it could only produce a
GraphQL validation error.

**Why it went.** `devLogin` returned an identity session for any email address
with no proof of ownership whatsoever. It was gated on a server flag the control
plane derived as `tier !== 'prod'`, so it was live on dev and test, and if the
address happened to belong to a super admin then so did the session. `devToken`
was the same hole in a smaller shape: it put the emailed one-time magic-link
token in the response body, readable by any unauthenticated caller who knew an
address.

**What replaces them: `login` and `register`, which are new here and are not new
to the server.** Email + password has been first-class in the API throughout;
only this SDK claimed the product was passwordless, and that gap is what pushed
automated clients onto the bypass in the first place.

```diff
-await client.auth.devLogin('player@example.com');
+await client.auth.login({ email: 'player@example.com', password });
+// or, for an address that has never been seen:
+await client.auth.register({ email: 'player@example.com', password });
```

```diff
 const link = await client.auth.requestLoginLink({ email });
-if (link.devToken) await client.auth.completeLoginLink(link.devToken);
+// The token arrives only by email now. An automated caller should register an
+// account it holds the password to instead of reading one out of the response.
```

**Also new:** `client.auth.checkAuthMethod(email)` for email-first adaptive
login, and two error predicates, because these two conditions are **not**
distinguishable by GraphQL error code:

- `isAlreadyRegisteredError(e)` — `register` refused because the address already
  has an account. It carries `EMAIL_ALREADY_REGISTERED` from ck-api v1.60.0;
  before that it arrived as `INTERNAL_SERVER_ERROR`, so a caller keying on
  `CONFLICT` matched nothing. The predicate accepts both.
- `isPasswordUnconfirmedError(e)` — `login` refused because the password is real
  but unconfirmed on an account with another verified sign-in method. The remedy
  is the emailed link, not a different password.

**One behaviour worth knowing before you write a retry loop:** `register` returns
a session only for an address it is **creating**. An address that already has an
account gets the password attached *pending email confirmation* and no token.
Registering and signing in are therefore not interchangeable.

---

# CrowdyJS v14 — one endpoint (breaking)

v13 made the two GraphQL origins optional-but-supported. v14 removes the second
one entirely, because `cks-management-api` has been retired: the management
surface is served by the unified API, and there is nothing else to point at.

**What changed**

- **`managementUrl` and `managementGraphqlEndpoint` removed** from
  `CrowdyClientConfig`. Passing either now **throws** rather than being ignored —
  a JavaScript caller that kept the old option would otherwise have its identity
  calls silently redirected to `httpUrl`, or nowhere at all if `managementUrl`
  was the only URL it set.
- **`client.management` removed.** Use `client.graphql`; it reaches every
  surface. `MarketplaceAPI` also collapsed from two transports to one.

**What did not change:** the two-**token** model. An identity session token is
still rejected for gameplay, and you still mint a short-lived app-scoped token
per app. Keep using two clients — one per token — they just no longer need a
shared management URL.

**Upgrading**

```diff
 const client = createCrowdyClient({
-  httpUrl: 'https://game.example.com',
-  wsUrl: 'wss://game.example.com',
-  managementUrl: 'https://management.example.com',
+  httpUrl: 'https://api.example.com/graphql',
+  wsUrl: 'wss://api.example.com/graphql',
 });

-await client.management.request(SomeDocument);
+await client.graphql.request(SomeDocument);
```

If you configured both to the same origin under v13, delete the `managementUrl`
line and you are done.

**One thing worth getting right:** the per-game client should use the
`gameApiUrl` / `gameApiWsUrl` that `mintAppToken` returns, not a hardcoded host.
An app lives in a single datacenter, and those fields name it. The identity
client can stay on the shared origin.

# CrowdyJS v13 — unified API (breaking)

The platform merged the Management API and Game API into ONE server. v13
landed on the galaxy database; **gameplay has since moved to PostgreSQL +
Citus** via `cks-game-api` (galaxy is not the game DB). v13 resyncs the
committed schema from the unified SDL and removes the surfaces the platform
retired:

- **`client.environments` (and `client.admin.environments`) removed.**
  Dedicated customer environments no longer exist; every app runs on the
  shared platform. `mintAppToken` still returns `gameApiUrl`/`gameApiWsUrl`
  (they resolve to the shared host), so portal routing code keeps working.
- **`client.operator` reduced to platform compute ceilings**
  (`computePlatformCeilings` / `setComputePlatformCeilings`). Infrastructure
  operations (environments, change orders, secrets, releases, audit) moved to
  the separate infra-control-plane service, which has its own auth, GraphQL
  API, and operator console — not this SDK.
- **`client.usage`**: the per-environment rollups (`environmentSummary`,
  `orgByEnvironment`, `environmentByApp`) are gone; org/app-scoped reporting
  (`appSummary`, `appGraphqlOperations`, `playerPulse`) stays.
- **`client.billing`**: the per-environment capacity tier catalogs
  (`buddyTiers`, `graphqlTiers`, `postgresTiers`) are gone; wallets, budgets
  and transactions stay.
- **Endpoints**: `managementUrl` and `httpUrl` may now be the SAME origin
  (e.g. `https://ck.test.crowdedkingdoms.com`); configuring both remains supported
  and the two-token model (session vs app-scoped) is unchanged.

Everything game-client (auth, users, world/UDP, stores, kit, game model,
compute, player compute/model, marketplace, Crowdy Studio + agent) is
unchanged — the merged schema is a superset for those surfaces.

# CrowdyJS v12.1 — Crowdy Studio embed kit (additive)

Version 12.1 ships the reusable game-embed chrome that previously lived only
in Blocks with Friends. Nothing breaks; games that already hand-roll a shell
can adopt incrementally.

New from `@crowdedkingdoms/crowdyjs/crowdy-studio`:

- `createCrowdyStudioEmbed(options)` / `CrowdyStudioEmbed` — responsive
  dock/fullscreen panel with focus trap, Escape/close-key semantics, compact
  header, on-demand Context drawer (grid bounds, permission cards, optional
  HUD preview), loading/error/retry chrome, and assembly of the full
  `mountCrowdyStudio` call (agent block included when the client exposes
  `crowdyStudioAgent` and the game passes `playerHost`).
- `CrowdyStudioEmbedDock` — accessible game/studio splitter with persisted
  width under `ck:crowdy-studio:embed:dock-width:v1`.
- `CrowdyStudioTextHud` — text-only presentation sink for CLIENT-mod
  `hud_set` payloads plus the drawer preview mount.
- `CROWDY_STUDIO_EMBED_STYLES` / `ensureCrowdyStudioEmbedStyles()` — injected
  `ck-crowdy-studio-embed-*` styling; the docked panel sets
  `--ck-game-right-inset` on `document.body` for game HUD insets.

New from `@crowdedkingdoms/crowdyjs/player-host`:

- `PlayerControlGate` — the synchronous human-takeover seam (capture-phase
  keyboard/pointer preemption, offline Stop, page-hide/visibility handling),
  parameterized on a `clearAgentIntent` hook.
- `AgentControlBanner` — the always-visible-on-control Pause/Stop safety
  region with self-injected `ck-agent-control-*` styles.

New package subpath:

- `@crowdedkingdoms/crowdyjs/player-glue-worker` — the self-starting tokenless
  CLIENT-mod glue worker entry. Bundle it as a same-origin module worker (for
  example Vite's `?worker&url`) instead of copying a worker wrapper into the
  game.

Migrating from the Blocks with Friends copies: `CrowdyStudioPanel` →
`CrowdyStudioEmbed`, `CrowdyStudioDock` → `CrowdyStudioEmbedDock`,
`ModHudLayer` → `CrowdyStudioTextHud`, `bwf-crowdy-studio-*` CSS →
`ck-crowdy-studio-embed-*`, `bwf-agent-control-*` → `ck-agent-control-*`,
`--bwf-game-right-inset` → `--ck-game-right-inset`. The persisted dock width
key changes from `bwf:crowdy-studio:dock-width:v1` to the `ck:` key above
(previous widths reset once).

# CrowdyJS v12 — Agentic Crowdy Studio contract (BREAKING)

Version 12 establishes the greenfield public contracts
`crowdy.studio-agent/1`, `crowdy.agent-tools/1`, and
`crowdy.player-host/1`. The major bump reserves their authority, event,
descriptor, and browser-control semantics before rollout; changing those
semantics later requires another major contract version.

New package subpaths:

- `@crowdedkingdoms/crowdyjs/agent` — immutable descriptor registry, bounded
  JSON-schema validator, stable errors, injectable durable transport,
  ordered/reconnecting session controller, exact approvals, and execute-once
  browser dispatch.
- `@crowdedkingdoms/crowdyjs/player-host` — generic host capability,
  observation, command, and result contracts plus the revocable Play lease
  manager/gate.
- `@crowdedkingdoms/crowdyjs/crowdy-studio` re-exports both surfaces and adds
  the integrated Ask/Build/Play dock.

The reconciled Game API SDL and generated agent operations are now committed.
`client.crowdyStudioAgent` is a production `CrowdyAgentGraphQLTransport`
implementing every `CrowdyStudioAgentTransportV1` query, Relay connection,
mutation, heartbeat, and typed event subscription. Tests and non-GraphQL hosts
may still inject the interface; do not add a generic raw-GraphQL callback.

Creation now carries optional `providerDataConsent`; attach carries a stable
`clientInstanceId` and consumes `replayAfterSeq`; the public transport
`message` maps to Game API `content`; cancellation requires the exact run id;
and nested browser results map to `AgentToolResultEnvelopeInput`. PLAY sends a
two-second heartbeat only while attached, active, and visible, stopping and
clearing local authority on pause, disconnect, stale epoch, kill, or destroy.
Descriptor builds verify the full registry and canonical 28-tool Game API
follow-up subset (14 mandatory game plus 14 Studio/diagnostic/runtime tools)
against the copied digest fixture.

Mode changes now consume the server-repinned registry/policy/context fields.
BUILD mounts derive `projectId` from the selected saved Studio project after
initialization; callers should no longer guess it. An existing session for a
different project fails closed, and project switches require a new session
until Game API adds an explicit set-project mutation.

BUILD workspace leases renew every ten seconds through agent heartbeat and
stop on human edit, project/context change, revocation, disconnect, or destroy.
Backend-advertised draft/live/stop/invoke tools execute through the headless
Studio controller, with exact approval for live work. Run events now preserve
typed code/error details, aborted handlers clear local intent, and inner
`OUTCOME_UNKNOWN` can no longer be wrapped as outer success.

Runtime draft/live calls now require an exact full-project target plan. Live
execution also binds the post-autosave revision, content/module hash, and
pairing preference; mismatches fail before any compile/deploy. Invoke verifies
the running DRAFT/LIVE environment and export, while stop remains an
all-project safety action.

Existing manual mounts continue to work:

```ts
await mountCrowdyStudio(host, existingOptions);
```

To enable the agent dock, inject the transport and either an existing session
or create-session input:

```ts
await mountCrowdyStudio(host, {
  ...existingOptions,
  agent: {
    transport: game.crowdyStudioAgent,
    sessionId,
    playerHost, // optional; required for generic Play tools
  },
});
```

`CrowdyStudioHandle` now exposes `agent` and `controlLeaseManager` (both `null`
when agent mode is not configured). `CrowdyStudioController.testDraft()` and
`deployLive()` now resolve typed `CrowdyStudioDeployResult` values; code that
ignored their previous `void` result remains valid.

Headless integrations should adopt:

- `prepareForAgentWork()` before sending a turn;
- `applyAtomicPatch()` / `synchronizeProject()` for complete revision-fenced
  project updates;
- `CrowdyStudioSynchronizationProvider` for durable checkpoint list, atomic
  patch, and approved restore hooks;
- `state.runtimeSync` instead of inferring saved-versus-running status from the
  display phase.

Game integrations implement `PlayerHostAdapterV1`, route commands through the
same intent services as human input, and call
`AgentControlLeaseManager.preempt(reason)` synchronously on human input,
Escape, Stop, death, disconnect, or context/target changes. Do not adapt the
agent through DOM events, raw UDP/GraphQL/CrowdyJS methods,
`PlayerCodeBroker`, or client-mod `host_call`.

The current Game API pilot advertises its canonical 28-tool follow-up subset,
including all 14 mandatory game tools. CrowdyJS dispatches the game tools
through `PlayerHostAdapterV1`;
BWF Play still requires the concrete BWF adapter/shared-intent integration and
matching host/app policy.

The browser package contains no provider client or key. Provider routing,
policy, budgets, durable approvals, and server tools remain Game API
responsibilities.

# CrowdyJS v11.1 — responsive Crowdy Studio embedding

Crowdy Studio now sizes to its host instead of imposing a 680-pixel minimum
height. The mount observes host element resizes and relayouts Monaco, while its
explorer and settings panes respond to the host's container width rather than
the browser viewport.

Embedding hosts should provide an explicit width and height for the mount
element. No project, autosave, deploy, pairing, worker-security, or GraphQL
behavior changed.

# CrowdyJS v11 — Crowdy Studio rename (BREAKING)

Version 11 removes the previous Mod Studio names completely. There are no
compatibility exports, client properties, package subpaths, GraphQL operations,
schema types, or CSS aliases.

Rename imports and API access:

- `@crowdedkingdoms/crowdyjs/mod-studio` →
  `@crowdedkingdoms/crowdyjs/crowdy-studio`
- `mountModStudio` → `mountCrowdyStudio`
- `ModStudioController` → `CrowdyStudioController`
- `MountModStudioOptions` → `MountCrowdyStudioOptions`
- `ModStudioHandle` → `CrowdyStudioHandle`
- every other public `ModStudio*` model, error, diagnostic, and editor type →
  its `CrowdyStudio*` equivalent
- `modStudioFileKey`, `modStudioFileUri`, and `normalizeModStudioPath` →
  `crowdyStudioFileKey`, `crowdyStudioFileUri`, and
  `normalizeCrowdyStudioPath`
- `client.playerCodeProjects` → `client.crowdyStudio`
- `PlayerCodeProjectsAPI` → `CrowdyStudioAPI`
- CSS classes under `ck-mod-studio*` → `ck-crowdy-studio*`

The matching Game API schema is required. Its project roots changed from
`playerCodeProjects`, `playerCodeProject`, `playerCodeProjectCreate`,
`playerCodeProjectSave`, `playerCodeLibraryFiles`, `playerCodeLibrarySave`,
`playerCodeCommonFiles`, and `playerCodeProjectImportFile` to the corresponding
`crowdyStudio*` roots. Project, library, common-file, input, and enum schema
types likewise use `CrowdyStudio` in place of `PlayerCode`.

```ts
import { mountCrowdyStudio } from '@crowdedkingdoms/crowdyjs/crowdy-studio';

const studio = await mountCrowdyStudio(host, {
  projectProvider: game.crowdyStudio,
  playerCompute: game.playerCompute,
  playerWallet: identity.playerWallet,
  appId,
  gridId,
  grid,
  workerUrl: playerCodeGlueWorkerUrl,
  onHostCall,
});
```

Provider behavior, optimistic saves, target permissions, the credential-free
worker, full-stack deploy ordering, and stop semantics are unchanged.

# CrowdyJS v10 — project-first authoring (historical)

Version 10 replaced the session-only live-coding API with cloud projects. It
removed `mountLiveCodingIDE`, `mountLiveCoding`, `LiveCodingController`,
`MountLiveCodingOptions`, `PLAYER_CODE_TEMPLATES`, `templateById`, the
`moduleName` and `draftByDefault` mount options, and the
`@crowdedkingdoms/crowdyjs/live-coding` package subpath.

Projects introduced one shared optimistic revision for SERVER and CLIENT files,
project metadata and module names, personal-library/common-file imports, atomic
autosave, and explicit **Test draft**, **Deploy live**, and **Stop project**
actions. Full-stack deployment was ordered CLIENT compile → SERVER compile →
`setRequires` → SERVER enable → exact-version CLIENT artifact hot-swap.

The browser Rust worker remained credential-free and server-free. Monaco used
target-prefixed URIs for cross-file language features and retained the
target/file-aware textarea fallback.

# CrowdyJS v8.10 Notes

## Added

- `inventoryBlueprint({ recipes, barters })` generates atomic Model
  transactions; `kit.inventory.craft(...)` and `.barter(...)` invoke them.
- Competitive inventory posture:
  `stackInstantiableBy: 'admin'`, `grantAuthority: 'server'`, plus matching
  runtime `ownerIdKind` for legacy string-owner worlds.
- Compute SDK default `0.1.3`, including transactional `model_invoke` and
  explicitly owned module-created containers.

This release is additive. The default inventory posture remains
member-created/owner-grant for compatibility; competitive games should opt
into the hardened posture and provide a trusted stack bootstrap.

# CrowdyJS v8.9 Notes

## Added

**Realtime + live-ops surfaces** — the Wave 3 close-out of the game-kit
catalog. Additive; capability-detected; model-only deployments unchanged.

- **`kit.abilities`** (new) — `defineAbility` (admin), `cast(abilityId,
  targetX, targetZ)` (your position is your live pose — unspoofable),
  `loadout`, `book` (resource + cooldowns), type-94 cast/impact parsing.
- **`kit.movement`** (new) — the movement-warden (observe/flag):
  `violations`, `config`, `defineConfig` (admin), type-95 parsing. The
  warden never corrects; client prediction stays yours.
- **`kit.territory`** (new) — `points` (live capture state), `factions`,
  admin map CRUD (`defineFaction`/`enroll`/`definePoint`), type-96 parsing.
- **`kit.racing`** (new) — `defineCourse` (admin), `enter`, `raceStatus`,
  `best`, `ghostPlay` (record replay on the actor lane), type-97 parsing;
  plus the possession ball: `joinMatch`/`claim`/`pass`/`shoot`/`matchState`.
- **`kit.liveops`** (new) + `liveopsBlueprint` — event windows (scheduler-
  aware `activeWindows`), seasons with battle-pass composition
  (`pass_track` + `pass_features`), type-98 zone-change parsing.
- **`kit.moderation`** (new) + `moderationBlueprint` — reports, the admin
  escalation queue, resolve dispositions, personal mutes.
- **`kit.telemetry`** (new) + `telemetryBlueprint` — `track(name, props)`
  fire-and-forget over sampled counters.
- **`kit.loot` engine path** — `engineAvailable`/`enginePull`/`enginePity`/
  `engineAudit` route big-table pity rolls through a loot module; the
  blueprint's weighted model rolls stay for small tables.
- **`client.compute.templates()` / `deployTemplate()`** — the platform's
  server-side engine-template registry (`computeDeployTemplate`): deploy a
  canonical engine by name, no client-held Rust.
- **`kit.deploy({ engines: [...] })`** — blueprints + engine templates in
  one call (`'template'` or `'template:moduleName'` entries).
- **`kit/wire`** — reserved event types 94 (ability), 95 (movement
  violation), 96 (control point), 97 (race timing), 98 (zone change) with
  parsers.

## Server compatibility

The new surfaces need a `cks-game-api` from the Wave 3 dev line (engine
event types 94–98, `computeDeployTemplate`). Without the engines deployed,
`engineAvailable()` is false everywhere and 8.8 behavior is unchanged.

# CrowdyJS v8.8 Notes

## Added

**Session-genre engine surfaces** — client counterparts of the Wave 2
`crowdy-game-kit` engines. Additive; no breaking changes; everything is
capability-detected and degrades to the blueprint behavior.

- **`kit.matches`** — `engineReady` / `engineSubmitMove` / `engineForfeit` /
  `engineStatus` (server-driven turn order, timeouts, authoritative
  scoring) + `findByProposal` (the matchmaking handoff).
- **`kit.decks`** — `engineNewTable` / `engineHand` (caller-scoped: hidden
  hands never replicate) / `engineDraw` / `enginePlay` / `engineTakeZone` /
  `engineTable`.
- **`kit.instances`** (new) — open/join/complete/state over the
  instance-engine (per-run seeds, disjoint chunk volumes).
- **`kit.director`** (new) — `defineEncounter` (admin), `startRun`,
  `reportKill`, `reportBossHp`, `skipWave`, `runState`.
- **`kit.matchmaking`** (new) — `queueJoin` (party blocks, optional
  explicit rating), `queueLeave`, `queueStatus`, `accept`, `reportResult`
  (Elo-lite).
- **`kit.economy.orderBook`** (new) — escrowed order-book market:
  `depositCoins`/`depositItems`, `bid`/`ask` (maker-price fills), `cancel`,
  `book`, `account`, `withdraw`.
- **`kit.leaderboards`** — `engineTop` (server-ranked pages with tie-aware
  ranks + percentiles), `engineRankOf`, `engineSubmitSelf`,
  `engineSeasons`.
- **`kit.minigames`** (new) — thin invoke wrapper for invoke-loop games
  (the `minigame` scaffold pattern); denials resolve, never throw.
- **`kit.quests`** — FTUE tutorial sequencing: `defineTutorial` (admin),
  `tutorial(owner)` (ordered steps as locked/active/complete),
  `acceptNextTutorialStep`.
- **`kit/wire`** — reserved engine event types 91 (turn), 92 (score),
  93 (proposal) + `parseTurnEvent` / `parseScoreEvent` /
  `parseProposalEvent`.

## Server compatibility

Engine surfaces need the Wave 2 engines deployed on a `cks-game-api` from
the compute dev line; without them `engineAvailable()` is false and the
blueprint paths behave exactly as in 8.7.

# CrowdyJS v8.7 Notes

## Added

**Engine kit surfaces** — client counterparts of the `crowdy-game-kit`
compute-module engines (Wave 1). Additive; no breaking changes.

- **`kit/wire`** (exported from the package root): the engine actor wire
  registry mirroring the server's `kit-core::wire` — `POSE_BYTES`, the
  `FLAG_GROUNDED`/`FLAG_MOB`/`FLAG_NPC` flag bits, `encodeEnginePose` /
  `decodeEnginePose` (+ container-id `suffix` extraction), `enginePoseCodec`
  (a `StateCodec` for World Stores), `engineLanes()` (ready-made
  players/mobs/npcs lane predicates for `createWorldSession`), and the
  server-event parsers `parseContactDamage` (type 77) / `parseWeatherEvent`
  (type 90).
- **`kit.mobs`** — mob-engine helpers: `attack(containerId, amount)` through
  the server referee (`{success, health, killed, reason}`), `defs()` /
  `slots()` durable reads, `status()`, `parseContactDamage`.
- **`kit.pets`** — npc-engine pets: `adopt`, `list`, `summon` / `dismiss` /
  `rename` (owner-validated engine-side).
- **`kit.combat.attackRouted`** — one attack call for both deployments:
  routes through the compute referee when the engine is present
  (capability-detected), else today's model attack function.
- **`kit.worldsim`** — `engineAvailable()`, `forecast()` (current front +
  day phase from a world engine), `parseWeather`.
- **`kit.npcs`** — `engineAvailable()` + `overlayLivePoses(npcs, lane)` (the
  live-pose overlay pattern for engine-driven NPCs).
- **`kit.engines`** — the shared `EngineDetector` (per-session cached module
  probes + the `{success, reason}` invoke envelope).

Capability detection degrades gracefully: on model-only deployments every
engine-aware helper reports `engineAvailable() === false` and the model paths
behave exactly as in 8.6.

## Server compatibility

Engine helpers need engines deployed on a `cks-game-api` from the Wave 0/1
compute dev line; without them the helpers fall back as described above.

# CrowdyJS v8.6 Notes

## Added

**`client.compute` — Compute Modules** (server-side Rust/WebAssembly logic on
the Game API). Additive; no breaking changes.

- Authoring: `upsertModule`, `deployVersion({ appId, moduleName, sourceFiles })`
  (stringifies the source map and defaults the SDK/ABI pins), `waitForCompile`
  (polls the newest version until the compile settles), `setModuleEnabled`,
  `deleteModule`, `upsertTrigger` (tick / event / invoke), `deleteTrigger`,
  `setPolicy`.
- Invoke: `invoke({ appId, moduleName, exportName, paramsJson })` — synchronous
  RPC to a module's client-callable export.
- Monitoring: `modules`, `module`, `moduleVersions`, `moduleTriggers`,
  `modulePolicy`, `moduleRuns`, `moduleStats`, `moduleLogs`, `appDiagnostics`.
- Exports: `ComputeAPI`, `COMPUTE_SDK_VERSION`, `COMPUTE_ABI_VERSION`.

Modules execute **server-only**; the SDK manages, invokes, and observes them.
Guide: https://docs.crowdedkingdoms.com/game-api/compute-modules

## Server compatibility

Requires a `cks-game-api` build that serves the `compute*` root fields
(v0.13.13+ dev line). Older servers reject compute operations with a GraphQL
validation error; every other sub-client is unaffected.

# CrowdyJS v8 — Passwordless & federated sign-in (BREAKING)

> **SUPERSEDED BY 15.0.0 — do not follow this section as current product.**
> Email + password sign-in came BACK in 15.0.0: `auth.login` and
> `auth.register` exist, and the `devLogin` bypass was removed from every tier
> on 2026-08-20. What is still true from v8 is that magic link and social
> sign-in are supported; what is false is that they are the ONLY options.
> This section is kept as the record of the v8 break. See the 15.0.0 notes at
> the top of this file.

**At v8, Crowded Kingdoms was passwordless.** Email + password login was removed
in that version. The v8 migration was to one of:

- **Magic link (email):**
  ```ts
  await client.auth.requestLoginLink({ email, redirectUri }); // emails a one-time link
  // on the landing page (token from the URL):
  const { user } = await client.auth.completeLoginLink(tokenFromUrl);
  ```
- **Social (federated / OIDC):**
  ```ts
  const providers = await client.auth.availableLoginProviders(); // e.g. ['google']
  const { authorizeUrl, state } = await client.auth.socialLoginStart('google', callbackUrl);
  location.assign(authorizeUrl);
  // on the callback page:
  await client.auth.socialLoginComplete({ provider: 'google', code, state });
  ```
- **Dev bypass (development only):** `await client.auth.devLogin(email)` — works only
  when the server has `DEV_AUTH_BYPASS` enabled. **Removed in 15.0.0 — see below.**

**Removed:** `client.auth.login`, `register`, `confirmEmail`, `requestPasswordReset`,
`resetPassword`, `resendConfirmationEmail`, `changePassword` (and the
`LoginUserInput` / `RegisterUserInput` / `ResetPasswordInput` types).
**`login` and `register` came back in 15.0.0**; the rest did not.

**New:** `requestLoginLink`, `completeLoginLink`, `socialLoginStart`,
`socialLoginComplete`, `devLogin`, `availableLoginProviders`, `myIdentities`,
`linkIdentity`, `unlinkIdentity`. Each sign-in still returns an identity session
token, stored on the shared session automatically (account is created on first
sign-in).

**Portal consent + connected apps (new on `client.portal`):** `getConsent(appId)`,
`authorizeApp(appId)`, `revokeAppAuthorization(appId)`, `myAuthorizedApps()`,
`setAppClientSettings({ appId, redirectUris, clientType, launchUrl })`.
`handleAuthorizeRequest` now enforces consent: untrusted apps throw
`PortalConsentRequiredError` unless you pass `{ grantConsent: true }` (call after
the user approves on the consent screen). Trusted/first-party apps (the Overworld,
app 1) skip consent. Browser portal entry now requires the destination app's
`redirect_uris` to be registered (`setAppClientSettings`).

Everything else from v7 (the two-client pattern, `client.portal` minting/PKCE,
app-scoped tokens) is unchanged.

---

# CrowdyJS v7 — Overworld portals & app-scoped tokens (BREAKING)

v7 splits the single app-agnostic game token into two credentials and makes
gameplay require an **app-scoped token**. This is a breaking change requiring
servers on the matching release (management-api + game-api + Buddy with the
app-scoped-token feature).

**The two credential kinds**

- **Identity SESSION token** — returned by `client.auth.login()` / `register()`.
  It talks to the **Management API only** (account, studio admin, and minting
  app tokens). It is **no longer valid for gameplay**: the Game API and Buddy
  reject it. Never hand it to a game stack.
- **App-scoped GAMEPLAY token** — short-lived (default ~30 min), confined to one
  app. Minted from a session token via the portal flow; used against that app's
  Game API + realtime surface.

**What breaks**

- Driving `client.udp`, `client.world(appId)`, `serverWithLeastClients`,
  `connectUdpProxy`, world reads/writes, etc. with a plain login token now fails
  (`APP_TOKEN_REQUIRED` on `udpNotifications`; `FORBIDDEN`/`SCOPE_MISSING` on
  HTTP). You must obtain an app token first.
- A single client can no longer be both your identity client and your game
  client. Use the two-client pattern: an Overworld/identity client (holds the
  session token) and a per-game client (holds that game's app token).

**New: `client.portal`**

```ts
// Native / same-origin: mint directly with the session token.
const appToken = await overworld.portal.mintAppToken(appId);
const game = createCrowdyClient({ httpUrl: appToken.gameApiUrl!, wsUrl: appToken.gameApiWsUrl!,
  managementUrl, tokenStore: new BrowserLocalStorageTokenStore('crowdyjs:token:' + appId) });
game.setToken(appToken.token);

// Browser cross-origin handoff (OAuth2 Authorization Code + PKCE):
//   game origin, on "enter":
const url = await game.portal.beginEntry({ appId, authorizeUrl: 'https://overworld.example.com/authorize',
  redirectUri: location.origin + location.pathname });
location.assign(url);
//   Overworld /authorize page (holds the session token):
location.assign(await overworld.portal.handleAuthorizeRequest());
//   game origin, on callback boot:
const token = await game.portal.completeEntry(); // exchanges code+verifier, stores app token
//   keep playing past expiry without re-portaling:
await game.portal.refresh();
```

The session token never reaches the game origin — only the app token does. New
realtime `RealtimeConnectionEvent` codes: `APP_TOKEN_REQUIRED`,
`APP_SCOPE_MISMATCH`. New `UdpErrorCode`: `TOKEN_EXPIRED`.

---

# CrowdyJS — npm org rename (v6 version line kept)

The package moved to the **`@crowdedkingdoms`** npm organization. The version line
is **unchanged** — it continues the v6 series:

- **Old:** `@crowdedkingdomstudios/crowdyjs@6.1.0`
- **New:** `@crowdedkingdoms/crowdyjs@6.1.1` — **identical code**, new package name.

> During the org move the version was briefly reset to `1.0.0` / `1.0.1`. That was a
> versioning mistake: the docs and the rest of the platform track the v6 line, so the
> published SDK was restored to it. `6.1.1` (which is `latest`) supersedes the `1.0.x`
> publishes — those remain installable but are the *same code* as `6.1.1`.

To upgrade, change your install and imports:

```bash
npm uninstall @crowdedkingdomstudios/crowdyjs
npm install @crowdedkingdoms/crowdyjs
```

```ts
// before: import { createCrowdyClient } from '@crowdedkingdomstudios/crowdyjs';
import { createCrowdyClient } from '@crowdedkingdoms/crowdyjs';
// generated docs export likewise: '@crowdedkingdoms/crowdyjs/generated'
```

No API, behavior, or type changes vs `@crowdedkingdomstudios/crowdyjs@6.1.0`. The
old package is deprecated and points here. The notes below (kept for history)
describe the feature set as of the 6.x line, which `6.1.1` ships as-is.

# CrowdyJS v6.1 Notes

v6.1 is **additive** — new methods and fields only, no breaking changes. It
completes the "full-surface" goal so every non-deprecated public root field on
both APIs now has a typed SDK method, and adds Relay cursor-pagination variants
alongside the existing offset list methods.

## Added

- **Grids**: `client.gameApps.deleteGrid(input)` (also `client.admin.grids.deleteGrid`)
  — delete a studio-created peer grid (game-api `deleteGrid`, requires
  `cks-game-api >= v0.12.3`).
- **Game model (studio reads + revoke)**: `client.gameModel.containerTypes`,
  `propertyDefs`, `getFunction`, `functions`, `features`, `tierFeatures`,
  `policy`, and `revokeTierFeature`.
- **Management admin reads/mutations**: `client.users.{get, paginated, setOperator,
  setSuperAdmin, setEarlyAccessOverride, updateType, forceLogout, updateState,
  freePlayWindow}`; `client.organizations.memberRoles`;
  `client.appAccess.{runtimePermissions, grantMemberCandidates, claimFree, grantMine}`;
  `client.apps.marketplace`; `client.billing.{buddyTiers, graphqlTiers,
  postgresTiers}`; `client.environments.updateBillingTiers`;
  `client.payments.{capturePaypal, events}`; `client.usage.playerPulse`.
- **Relay `*Connection` variants** (preferred over the deprecated offset lists):
  `client.actors.listConnection`, `client.voxels.historyConnection`,
  `client.gameModel.eventsConnection`, `client.users.listConnection`,
  `client.apps.marketplaceConnection`, `client.appAccess.usersByAppConnection`,
  `client.billing.walletTransactionsConnection`,
  `client.payments.{mineConnection, allConnection, eventsConnection}`.
- **New fields on existing operations**: `environmentQuote` /
  `orgEnvironment(s)` now return `environmentClass` + `singleBoxFlavor`;
  `appUsageSummary` now returns `automationRuns` / `automationInvocations` /
  `automationComputeUnits`.

## Server compatibility

`deleteGrid` requires a server on release **v0.1.33+** (`cks-game-api >= v0.12.3`).
The new management fields require `cks-management-api` recent enough to expose them.
All additions are backward compatible at the SDK API level.

# CrowdyJS v6 Notes

v6 is **additive** at the SDK API level (new sub-clients only) but is a **scope
change**: CrowdyJS now wraps the **full** public management-api + game-api surface
instead of just the game-client subset. Existing sub-clients (`auth`, `users`,
`udp`, `world`, `chunks`/`voxels`/`actors`/`avatars`/`state`/`teleport`/`channels`/
`teams`/`gameModel`) are unchanged — no migration needed for existing code.

## Added

- **Studio-admin sub-clients** (target `managementUrl`): `client.organizations`,
  `client.appAccess`, `client.billing`, `client.payments`, `client.quotas`,
  `client.environments`, `client.usage`, `client.sharedEnvironment`, and
  `client.gameApps` (grid admin, game-api). All are also grouped under a
  `client.admin` facade for discoverability (`client.admin.organizations`, …,
  `client.admin.grids`).
- **Operator surface**: `client.operator` (control plane — environments, change
  orders, secrets, release management, audit). Requires `users.is_operator`.
- **Game-side**: `client.avatars` (durable avatars + per-app avatar state — the
  README previously referenced this before it existed) and `client.host`
  (game-host election + actor `heartbeat`).

## Security note

These admin/operator operations are **privileged**. The SDK only provides typed
wrappers; the server still enforces the org/app permission (or `is_operator`) on
every call. Drive `client.admin.*` from a studio backend with an org-scoped/admin
token and `client.operator` from internal tooling — **not** from an untrusted
browser. The game-client surface remains browser-safe with an end-user token.

---

# CrowdyJS v5.2.1 Notes

v5.2.1 is **documentation-only** — no API, type, or behavior changes.

## Changed

- Comprehensive TSDoc across the entire public surface (every sub-client class
  and method, the error classes, the realtime types, the token store, and the
  config). Descriptions mirror the GraphQL schema's field semantics and add
  SDK-specific notes — auth/permission requirements, the stable
  `extensions.code`s each call can throw, encoding/units conventions (`BigInt`
  as decimal strings, base64 blobs, 32-char actor ids, chunk-unit distances),
  idempotency-key replay/`IDEMPOTENCY_CONFLICT` behavior, and realtime
  `...AndWait` echo/timeout semantics. These now show up on hover in your IDE
  and in the published `.d.ts`.
- Two doc-accuracy fixes: `...AndWait` echo timeouts reject with
  `CrowdyRealtimeError` (`code === 'UDP_SEQUENCE_TIMEOUT'`), not
  `CrowdyTimeoutError`; and only actor/voxel sends echo to the sender, so the
  audio/text/event `...AndWait` variants are documented as fire-and-forget-with-error-wait.

---

# CrowdyJS v5.2 Notes

v5.2 is additive at the SDK API level (new optional parameters only) and
refreshes the bundled schema, but it **raises the minimum server version**.

## Added

- **Idempotency keys on destructive mutations.** The four destructive
  game-client mutations now accept an optional idempotency key. Replaying the
  same call with the same key returns the first result instead of re-applying
  the side effect; the same key with different arguments returns an
  `IDEMPOTENCY_CONFLICT` error. Keys expire server-side after 24h.

  ```ts
  const key = crypto.randomUUID();
  await client.actors.delete(uuid, key);   // first call deletes
  await client.actors.delete(uuid, key);   // retry replays the first result
  await client.teams.remove(groupId, key);
  await client.teams.leave(groupId, key);
  await client.voxels.rollback({ ...input, idempotencyKey: key }); // input field
  ```

  All four parameters are optional and trailing, so existing call sites are
  unchanged.

- **Refreshed bundled schema.** Re-synced against `cks-management-api` and
  `cks-game-api` so generated types now include the new Relay-style `*Connection`
  queries (offset `limit`/`offset` args are now marked `@deprecated`), the
  machine-readable `@requiresPermission` directive metadata, and the enumerated
  error codes. `CrowdyGraphQLError` already surfaces these via `extensions.code`,
  `extensions.remediation`, and `extensions.requiredPermission` — no new error
  class is needed.

## Requires

- `cks-game-api >= v0.10.3` and `cks-management-api >= v0.1.70`. The destructive
  mutation documents now send the `idempotencyKey` argument, so those four
  operations require a server that defines it. Point the SDK at an environment
  running release **v0.1.19** or later.

---

# CrowdyJS v5.1 Notes

v5.1 is additive and non-breaking.

## Added

- **`client.teams`** — the Teams API is now a first-class sub-client, mirroring
  `client.channels`. Create / update / delete teams, manage membership and
  roles, set the per-app team policy, and read `mine` (`myTeams`), `list`
  (`teams`), `get`, `members`, `roles`, and `policy`. Teams are app-scoped
  player groups with roles and delegated management (no realtime messaging
  path — that is Channels).

  ```ts
  const team = await client.teams.create({ appId: '1', name: 'Red Squad' });
  await client.teams.join(team.groupId);
  const mine = await client.teams.mine('1');
  ```

## Removed

- The `gameModelEventStream` GraphQL subscription has been removed from the Game
  API and the bundled schema. It was never wrapped by a CrowdyJS method, so no
  SDK call sites change. To react to game-model changes, have the mutating
  client send a lightweight notification over the realtime UDP path — a channel
  message (`client.udp.sendChannelMessage`, recommended) or a spatial client
  event (`client.udp.sendClientEvent`) — and have peers re-pull authoritative
  state via `client.gameModel.containerState(...)` / `client.gameModel.events(...)`.

---

# CrowdyJS v5 Migration Notes

CrowdyJS v5 makes the realtime subscription **app-scoped** to fix a cross-app
notification leak: a single game token is app-agnostic and one UDP proxy
session is shared by every subscription on that token, so a token reused across
apps (e.g. a player in multiple tabs/apps) used to receive other apps' spatial
fan-out.

## Breaking change

- `client.udp.subscribe(handlers, appId)` — **`appId` is now required**. The
  game-api fences `udpNotifications` by app and **rejects app-agnostic
  subscriptions** with a `RealtimeConnectionEvent` `code = 'APP_ID_REQUIRED'`.

  ```ts
  // Before (v4):
  client.udp.subscribe({ actorUpdate });
  // After (v5):
  client.udp.subscribe({ actorUpdate }, '1');
  // Or use the world helper, which passes its appId automatically:
  client.world('1').subscribe({ actorUpdate });
  ```

  Run one client per app (sharing the same `tokenStore`) when a player is in
  multiple apps at once.

- Requires a game-api that enforces the app fence (`cks-game-api >= v0.9.0`).

---

# CrowdyJS v3 Migration Notes

CrowdyJS v3 is a breaking rewrite focused on browser game clients.

## Main Changes

- Use `createCrowdyClient()` or `new CrowdyClient()` with `httpUrl` and `wsUrl`.
- Use `client.auth.login({ email, password })` instead of `client.login(email, password)`.
- Use `client.udp.subscribe({ actorUpdate })` instead of `client.onActorUpdate(...)`.
- Use `client.udp.sendActorUpdate(...)` or `client.udp.sendActorUpdateAndWait(...)` instead of root-level send methods.
- Use `client.udp.disconnect()` instead of `client.disconnectUdpProxy()`.
- Use `client.session` for token restore, manual token injection, and token persistence.
- Use `client.realtime.onStatus()` for connection state and reconnect visibility.
- Import generated operation documents from `@crowdedkingdoms/crowdyjs/generated`.

## API Field Renames

- `CreateGridInput.app_id` is now `CreateGridInput.appId`.
- `TeleportRequestInput.UUID` is now `TeleportRequestInput.uuid`.
- `connectUdpProxy` takes no input.

## Error Handling

GraphQL failures now throw `CrowdyGraphQLError`, preserving every GraphQL error
including `path` and `extensions.code`. Realtime failures use
`CrowdyRealtimeError` and subscription-level `RealtimeConnectionEvent` payloads.
