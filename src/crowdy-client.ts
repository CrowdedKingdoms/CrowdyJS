/**
 * Public surface of the SDK. Construct one `CrowdyClient` per session and
 * access everything via the typed sub-clients (`client.auth`, `client.udp`,
 * `client.chunks`, ...).
 *
 * All sub-clients share ONE GraphQL endpoint: `httpUrl` / `graphqlEndpoint`, with
 * `wsUrl` / `wsEndpoint` for subscriptions. Identity (`auth`, `users`, `portal`) and
 * world/replication (`chunks`, `voxels`, `actors`, `udp`, ...) are surfaces of the
 * same API, not separate services.
 *
 * BREAKING in v14: `managementUrl` and `managementGraphqlEndpoint` were removed,
 * along with the `client.management` escape hatch, when `cks-management-api` was
 * retired and its surface absorbed into the unified API. Set `httpUrl` and use
 * `client.graphql`.
 *
 * One `AuthState` backs the whole client, so once `client.auth` has a token every
 * subsequent call carries it. Note that this is per-client by design: drive identity
 * from a client holding the session token and gameplay from a per-app client holding
 * that app's app-scoped token, because a session token is rejected for gameplay.
 * Those two clients may point at different origins — an app lives in one datacenter,
 * and `mintAppToken` returns its `gameApiUrl` / `gameApiWsUrl`.
 */

import { AuthState } from './auth-state.js';
import { GraphQLClient } from './client.js';
import {
  CROWDY_DEFAULT_HTTP_ORIGIN,
  CROWDY_DEFAULT_WS_ORIGIN,
} from './default-origin.js';
import { LbCookieStore } from './lb-cookie-store.js';
import { createBootstrapRediscover, REDISCOVER_PROBE_TIMEOUT_MS } from './bootstrap-rediscover.js';
import { whyNotFollow } from './estate.js';
import { UnreachableAddresses, addressKey } from './unreachable-addresses.js';
import { RealtimeMetrics } from './metrics.js';
import { SubscriptionManager } from './subscriptions.js';
import type { CrowdyLogger } from './logger.js';
import { silentLogger } from './logger.js';
import type { TokenStore } from './session.js';
import { CrowdyProtocolError } from './errors.js';
import { WorldClient } from './world.js';
import { GameKitClient, type GameKitOptions } from './kit/index.js';

import { AuthAPI } from './domains/auth.js';
import { UsersAPI } from './domains/users.js';
import { AppsAPI } from './domains/apps.js';
import { EmbeddedHost } from './domains/embedded-host.js';
import { HostingAPI } from './domains/hosting.js';
import {
  PortalAPI,
  type AppTokenResponse,
  type PkceStore,
} from './domains/portal.js';
import { PlatformAPI } from './domains/platform.js';
import { OrganizationsAPI } from './domains/organizations.js';
import { ManagedPlayersAPI } from './domains/managedPlayers.js';
import { AgentsAPI } from './domains/agents.js';
import { FleetSessionsAPI } from './domains/fleetSessions.js';
import { AppAccessAPI } from './domains/appAccess.js';
import { BillingAPI } from './domains/billing.js';
import { PaymentsAPI } from './domains/payments.js';
import { QuotasAPI } from './domains/quotas.js';
import { UsageAPI } from './domains/usage.js';
import { SharedEnvironmentAPI } from './domains/sharedEnvironment.js';
import { AdminAPI } from './domains/admin.js';
import { ChunksAPI } from './domains/chunks.js';
import { AvatarsAPI } from './domains/avatars.js';
import { HostAPI } from './domains/host.js';
import { GameAppsAPI } from './domains/gameApps.js';
import { VoxelsAPI } from './domains/voxels.js';
import { ActorsAPI } from './domains/actors.js';
import { TeleportAPI } from './domains/teleport.js';
import { InputLogAPI } from './domains/inputLog.js';
import { SafetyAPI } from './domains/safety.js';
import { ModerationAPI } from './domains/moderation.js';
import { StateAPI } from './domains/state.js';
import { ServerStatusAPI } from './domains/serverStatus.js';
import { ChannelsAPI } from './domains/channels.js';
import { GridsAPI } from './domains/grids.js';
import { GridScope, type GridBox } from './grid-scope.js';
import { TeamsAPI } from './domains/teams.js';
import { UdpAPI } from './domains/udp.js';
import { ExecAPI } from './domains/exec.js';
import { CrowdyStudioAPI } from './domains/crowdyStudio.js';
import { CrowdyStudioGitHubTransport } from './crowdy-studio/github/transport.js';
import { PlayerWalletAPI } from './domains/playerWallet.js';
import { MarketplaceAPI } from './domains/marketplace.js';
import { DiscoveryDomain } from './domains/discovery.js';

/**
 * What {@link CrowdyClient.rediscoverEndpoint} did.
 */
export interface RediscoverResult {
  /** The client moved: its requests and its realtime connection go to `endpoint`. */
  moved: boolean;
  /** The GraphQL endpoint in use when the call returned, moved or not. */
  endpoint: string;
  /**
   * `endpoint` is on the shared origin (`realtime.discoveryUrl`) and on no instance's own
   * address. True after a move to it, and for a client that was there all along.
   */
  onSharedOrigin: boolean;
  /**
   * The client asked and had nowhere else to go: re-discovery is not configured, the client
   * knows no app to ask about, the shared origin gave no answer, the answer named the
   * address in use, or it named only addresses the client could not reach and the shared
   * origin was no way out (not configured, outside the estate, unreachable itself, or where
   * the client already is).
   */
  nowhereElse: boolean;
}

export interface CrowdyClientConfig {
  // ----- API endpoint (identity AND gameplay; there is only one) -----
  /**
   * HTTP root. Defaults to {@link CROWDY_DEFAULT_HTTP_ORIGIN}, the public CK API
   * origin for the tier this build of the SDK was published for — `@dev`,
   * `@test` and `latest` each carry their own. Pass it explicitly to point at
   * another tier, at a per-app datacenter endpoint, or at a local server.
   *
   * The example this line used to give was `https://api.crowdedkingdoms.com`,
   * which is NXDOMAIN and has been for a long time. That is why the default is
   * generated from the tier table rather than written by hand.
   */
  httpUrl?: string;
  /** WS root. Defaults to {@link CROWDY_DEFAULT_WS_ORIGIN}. */
  wsUrl?: string;
  /** GraphQL endpoint. Defaults to `${httpUrl}/graphql`. */
  graphqlEndpoint?: string;
  /** WS endpoint. Defaults to `${wsUrl}/graphql`. */
  wsEndpoint?: string;

  // ----- Common -----
  /**
   * The app this client plays (BigInt as a decimal string), for a client that only makes
   * requests. Re-discovery asks the shared origin where an app is served, and a client
   * learns its app from its realtime subscription or from an app token it stores
   * (`portal.exchangeCode`, `refresh`, `adoptAppToken`, `exchangeManagedPlayerAssertion`,
   * `signInWithMinecraft`). Set this when the client has neither yet: one you gave a
   * minted token with `setToken`.
   */
  appId?: string;
  /**
   * Whether the client uses the address a token refresh answers (default `true`). From
   * Application API v2.95.1 a refresh is answered with the address of the instance that
   * answered it while that instance stays in service, so the address changes only when the
   * instance is leaving or the client called through the shared origin. Set `false` to stay
   * on the endpoint you configured, for example in a page whose content policy names only
   * the shared origin.
   */
  followRefreshAddress?: boolean;
  /** Per-request HTTP timeout in milliseconds. */
  timeout?: number;
  /**
   * Persistence for the Bearer token across reloads. `BrowserLocalStorageTokenStore`
   * is provided; supply your own for SSR/Node. When omitted the token lives only
   * in memory for the lifetime of the client.
   */
  tokenStore?: TokenStore;
  /** Optional logger for SDK diagnostics (request/realtime lifecycle). */
  logger?: CrowdyLogger;
  /**
   * Optional storage for the PKCE verifier across the portal redirect round-trip
   * (`client.portal.beginEntry` -> `completeEntry`). Defaults to a
   * sessionStorage-backed store in the browser; supply your own for SSR, native,
   * or tests where sessionStorage is unavailable.
   */
  pkceStore?: PkceStore;
  /**
   * The Crowdy Games shell bridge (third-party hosting, 2026-09-13). The shell was
   * retired on 2026-10-29: no first-party page answers the bridge any more, so
   * `portal.signIn` takes the top-level flow. When a game published to Crowdy Games
   * ran inside the shell's iframe, `portal.signIn` asked the shell to navigate to
   * Studio and used the shell's page as the redirect URI; this bridge is how it learned
   * both. Default: detect in a browser (`new EmbeddedHost()`), nothing in Node. Pass
   * `false` to never consult a framing page, or your own instance to control timeouts.
   */
  embeddedHost?: EmbeddedHost | false;
  /**
   * The `fetch` GraphQL requests go through; defaults to the global. See
   * `createGridProgramClient` for the one case that needs another.
   */
  fetch?: typeof fetch;
  /** Realtime (WebSocket) tuning for reconnect backoff and `...AndWait` timeouts. */
  realtime?: {
    /**
     * WebSocket constructor for the realtime subscription; defaults to the
     * platform's. See `createGridProgramClient`.
     */
    webSocketImpl?: unknown;
    /** Max reconnect attempts before giving up (default tuned for browsers). */
    retryAttempts?: number;
    /** Initial reconnect backoff in milliseconds. */
    retryInitialDelayMs?: number;
    /** Maximum reconnect backoff in milliseconds (the backoff is capped here). */
    retryMaxDelayMs?: number;
    /** Default timeout for `...AndWait` round-trips that await a matching echo. */
    waitTimeoutMs?: number;
    /**
     * Route `sendActorUpdate` over the existing graphql-transport-ws socket
     * instead of HTTP POST (requires active `udp.subscribe`).
     */
    wsUplinkMutations?: boolean;
    /**
     * Use the game-api's binary realtime relay (`crowdy-relay-v1`): raw
     * WebSocket BINARY frames carrying complete client-signed Buddy wire
     * datagrams both ways, bypassing the GraphQL hot path. All `udp.*` /
     * `world()` / stores APIs behave identically; the SDK falls back to the
     * GraphQL transport when the relay endpoint is unavailable. Check server
     * support via `gameClientBootstrap.binaryRelayEnabled`.
     */
    binaryTransport?: boolean;
    /**
     * Absolute ws(s) URL of the binary relay endpoint. Defaults to the
     * realtime WebSocket URL with its path replaced by `/realtime`.
     */
    binaryRelayUrl?: string;
    /**
     * Binary relay only: ask the server to send this session its own spatial
     * voice and video (Buddy v0.48.0), for example to check capture by playing
     * back what came round. Defaults to `false`: a speaker is not sent its own
     * copy, which it does not need and which was billed as data out.
     */
    ownMediaEcho?: boolean;
    /**
     * Ask where to reconnect when the current instance stops answering.
     *
     * Only needed under direct connect, where `gameApiUrl` names one api
     * instance rather than a load balancer, so retrying it forever cannot
     * recover from that instance going away. Wire it to whatever produced the
     * URLs in the first place — usually `mintAppToken`, which picks a
     * low-load instance — and the client will move itself.
     *
     * The returned pair is applied together: see the note on
     * `GraphQLClient.setEndpoint` for why splitting HTTP and WS across two
     * instances is worse than staying on a dead one.
     *
     * Usually you do NOT need this: set `discoveryUrl` instead and the client
     * builds re-discovery itself. Supply a callback only to override, e.g.
     * {@link createMintRediscover} when you hold an identity client and would
     * rather re-mint than reuse a token that may be near expiry.
     *
     * It receives the app the client plays ({@link CrowdyClient.activeAppId}: the
     * realtime subscription's, else the last stored app token's, else `appId` of
     * the configuration), so one implementation can serve a client that switches
     * apps. Since 18.42.0 it is asked for requests too: after
     * `rediscoverAfterFailures` requests in a row got no answer, and by
     * {@link CrowdyClient.rediscoverEndpoint}. An answer that names an `httpUrl`
     * moves requests and the realtime connection together.
     */
    rediscover?: (appId: string | null) => Promise<{
      httpUrl?: string | null;
      wsUrl?: string | null;
    } | null>;
    /**
     * `gameClientBootstrap.discoveryUrl` — the environment's shared load
     * balancer. Supplying it is enough to get re-discovery: the client builds a
     * default {@link createBootstrapRediscover} from it, using the app-scoped
     * token it already holds. Prefer this over writing a callback; pass an
     * explicit `rediscover` only to override.
     *
     * Must be the LOAD BALANCER, not an instance hostname — a discovery URL
     * that dies with the instance it is meant to replace is worse than none.
     *
     * Since 18.42.0 it is also where the client goes when the answer names an
     * address the client could not reach: the shared origin has just answered,
     * so requests go through it until something moves the client again.
     */
    discoveryUrl?: string;
    /**
     * Failures in a row before re-discovering. Defaults to 3. It counts two things, each on
     * its own: failed realtime connections, and requests that got no answer (a network
     * failure, a timeout, or a gateway's 502, 503 or 504). 0 switches the requests' count
     * off.
     */
    rediscoverAfterFailures?: number;
  };
  /**
   * Optional sticky-LB cookie jar shared with the game-api HTTP client. Node
   * runtimes must forward `cks_ga` on the WebSocket upgrade; browsers send it
   * automatically once HTTP has stored the cookie via `credentials: 'include'`.
   */
  lbCookieStore?: LbCookieStore;
}

/** An answer to "where is this app served": the caller's callback's, or the shared origin's. */
type RediscoverAnswer = { httpUrl?: string | null; wsUrl?: string | null } | null;

/** Where a re-discovery says the client should go, or nowhere. */
interface RediscoverDecision {
  target: { httpUrl: string; endpoint: string; wsUrl: string | null; shared: boolean } | null;
  /** The caller's callback named a WebSocket URL and no API origin. */
  wsOnly?: string;
}

export class CrowdyClient {
  private gameplayTokenRefresh: Promise<AppTokenResponse> | null = null;
  private readonly logger: CrowdyLogger;
  /** Asks where an app is served: the caller's `realtime.rediscover`, or the shared origin. */
  private readonly rediscoverFn: ((appId: string | null) => Promise<RediscoverAnswer>) | null;
  /** The caller supplied `realtime.rediscover`: its answers are the caller's own word. */
  private readonly callerRediscovers: boolean;
  /** The shared origin (`realtime.discoveryUrl`), or null. */
  private readonly sharedOrigin: string | null;
  private readonly configuredAppId: string | null;
  private readonly followsRefreshAddress: boolean;
  /** The app of the last app token this client stored. */
  private tokenAppId: string | null = null;
  /** The addresses this client could not reach lately. */
  private readonly unreachable = new UnreachableAddresses();
  private readonly lbCookieStore: LbCookieStore;
  /** One question to the shared origin at a time: whoever asks meanwhile shares the answer. */
  private asking: Promise<RediscoverAnswer> | null = null;
  private warnedNoAppId = false;

  /** Shared token state for every request this client makes. */
  readonly session: AuthState;
  /** HTTP client for the API. */
  readonly graphql: GraphQLClient;
  /** game-api WebSocket subscription manager. */
  readonly realtime: SubscriptionManager;
  /**
   * Realtime traffic counters: every `udp.send*` message (including the ones
   * the World Stores layers issue internally) and every notification delivered
   * on the shared `udpNotifications` subscription, with totals, a per-kind
   * breakdown, and ~10 s sliding-window rates. Read with
   * {@link RealtimeMetrics.snapshot}; byte counts measure app-defined payload
   * fields (not wire framing). See {@link RealtimeMetrics}.
   */
  readonly metrics: RealtimeMetrics;

  // Identity + catalog.
  /** Auth + session: login, register, logout, password/email flows. */
  readonly auth: AuthAPI;
  /** Current-user identity: `me`, gamertag, account deletion. */
  readonly users: UsersAPI;
  /** App discovery + routing (which game-api serves a given app). */
  readonly apps: AppsAPI;
  /**
   * Overworld portal: mint/exchange/refresh app-scoped gameplay tokens and the
   * PKCE browser handoff. Identity session token mints; games receive only an
   * app token.
   */
  readonly portal: PortalAPI;
  /**
   * Third-party game hosting on Crowdy Games: claim a slug, publish a bundle, list
   * hosted games. Mutations need an identity session with manage_apps; the reads a
   * page needs are public. `@crowdedkingdoms/crowdyjs/hosting` has the Node helper
   * that publishes a directory.
   *
   * @deprecated Crowded Kingdoms no longer hosts games (retired 2026-10-29); the
   * hosting API answers `CONTENT_HOSTING_DISABLED` on every tier, and its reads return
   * null or an empty list. Host your build on your own origin.
   */
  readonly hosting: HostingAPI;
  /**
   * The Crowdy Games shell bridge (see `CrowdyClientConfig.embeddedHost`); null in Node or when opted out.
   *
   * @deprecated The Crowdy Games shell was retired on 2026-10-29, so no first-party page
   * answers the bridge and `portal.signIn` takes the top-level flow. Host your build on
   * your own origin.
   */
  readonly embeddedHost: EmbeddedHost | null;
  /**
   * Where each app lives. Unauthenticated, and meant to be called BEFORE login against
   * the shared origin, so the session and the app token are both written in the app's
   * own datacenter rather than wherever DNS happened to point.
   */
  readonly discovery: DiscoveryDomain;
  /** Public platform discovery (shared game-api URL, free app quota). */
  readonly platform: PlatformAPI;
  /** Organizations, members, RBAC roles, and org API tokens (studio admin). */
  readonly organizations: OrganizationsAPI;
  /** An organization's own players, signed in by the organization (studio admin). */
  readonly managedPlayers: ManagedPlayersAPI;
  /** AI agent registration, revocable `cka_` credentials, and headless sign-in (`signInAgent`). */
  readonly agents: AgentsAPI;
  /**
   * Fleet sessions for the organization's own game servers: open, refresh, close and list,
   * with the organization's org token as this client's bearer. For a server the organization
   * runs: an org token and a fleet token never go into a browser page or a game client. An
   * organization admin's session (`manage_players`) may `list` the open sessions and `close`
   * any of them.
   */
  readonly fleetSessions: FleetSessionsAPI;
  /** App access tiers + per-user access grants (studio admin). */
  readonly appAccess: AppAccessAPI;
  /** Org wallet + per-app spend budgets (studio admin). */
  readonly billing: BillingAPI;
  /** Payment checkouts: wallet top-ups, plan purchases (studio admin). */
  readonly payments: PaymentsAPI;
  /** Usage quotas at the org/app scope (studio admin). */
  readonly quotas: QuotasAPI;
  /** Replication + GraphQL usage reporting (studio admin). */
  readonly usage: UsageAPI;
  /** Shared-environment publishing, runtime gating, auto-billing (studio admin). */
  readonly sharedEnvironment: SharedEnvironmentAPI;
  /** An app's safety reports for its moderators (`moderate_safety`; identity session). */
  readonly moderation: ModerationAPI;
  /**
   * Studio-admin facade grouping the privileged management-surface sub-clients
   * (`organizations`, `appAccess`, `billing`, `payments`, `quotas`,
   * `usage`, `sharedEnvironment`, `grids`, `moderation`) under one namespace.
   */
  readonly admin: AdminAPI;

  // Game (game-api).
  /** Chunk reads/writes: terrain, LODs, chunk state, distance queries. */
  readonly chunks: ChunksAPI;
  /** Voxel reads/writes: list, history, rollback, single-voxel edits. */
  readonly voxels: VoxelsAPI;
  /** Persisted-actor CRUD (durable records; realtime is `udp`/`world`). */
  readonly actors: ActorsAPI;
  /** Teleport: move an actor to a destination chunk/world. */
  readonly teleport: TeleportAPI;
  /** The input log: recorded client inputs of an app with replay logging on. */
  readonly inputLog: InputLogAPI;
  /**
   * The player's own safety controls in an app (app token): voice and video scopes,
   * contacts, blocks, a parent's consent, and reports to the app's moderators.
   */
  readonly safety: SafetyAPI;
  /** Per-user/per-app persisted state blobs. */
  readonly state: StateAPI;
  /** Server status + version discovery (UDP availability, version floors). */
  readonly serverStatus: ServerStatusAPI;
  /** Channels: location-independent pub/sub messaging groups. */
  readonly channels: ChannelsAPI;
  /** Grid tokens and grid channels (DN-10); see also {@link CrowdyClient.grid}. */
  readonly grids: GridsAPI;
  /** Teams: app-scoped player groups with roles and delegated management. */
  readonly teams: TeamsAPI;
  /** UDP proxy: spatial sends + the shared realtime notification subscription. */
  readonly udp: UdpAPI;
  /**
   * ck-exec: an app's server code as hubs and spokes (connect, call, subscribe, build,
   * deploy, operate) and players' mods on the grids they own.
   */
  readonly exec: ExecAPI;
  /** The option-less kit of each app, so its modules share one connection. */
  private readonly kits = new Map<string, GameKitClient>();
  /** Crowdy Studio cloud projects, libraries, and common source files. */
  readonly crowdyStudio: CrowdyStudioAPI;
  /** GitHub repository loop for Crowdy Studio projects (same session; the API resolves the repo from the bind). */
  readonly crowdyStudioGitHub: CrowdyStudioGitHubTransport;

  /** Grid claim flows and the app's player-code administration. */
  readonly marketplace: MarketplaceAPI;
  /** Player wallet, spend caps, hourly usage charges, and player policy (P2). */
  readonly playerWallet: PlayerWalletAPI;
  /** Durable avatars + per-app avatar state (owner-aware reads). */
  readonly avatars: AvatarsAPI;
  /** Game-host election + actor liveness heartbeat. */
  readonly host: HostAPI;
  /** App grids + grid runtime-permission administration (app admin). */
  readonly gameApps: GameAppsAPI;

  constructor(config: CrowdyClientConfig = {}) {
    // TypeScript rejects these, JavaScript would not: a caller still passing
    // managementUrl would have its identity calls silently sent to httpUrl, or
    // nowhere at all if managementUrl was the only URL it set. Say so instead.
    for (const removed of ['managementUrl', 'managementGraphqlEndpoint'] as const) {
      if ((config as Record<string, unknown>)[removed] !== undefined) {
        throw new TypeError(
          `\`${removed}\` was removed in CrowdyJS v14: the management and game ` +
            `surfaces are one API at one endpoint. Pass \`httpUrl\` (and \`wsUrl\`) ` +
            `instead, and use \`client.graphql\` where you used \`client.management\`. ` +
            `Per-app gameplay endpoints come from mintAppToken's gameApiUrl/gameApiWsUrl.`,
        );
      }
    }

    this.session = new AuthState(config.tokenStore);
    this.logger = config.logger ?? silentLogger;
    this.configuredAppId = config.appId != null && String(config.appId).trim() ? String(config.appId).trim() : null;
    this.followsRefreshAddress = config.followRefreshAddress !== false;
    const lbCookieStore = config.lbCookieStore ?? new LbCookieStore();
    this.lbCookieStore = lbCookieStore;

    // THE DEFAULT IS ALL-OR-NOTHING, AND THAT RULE IS LOAD-BEARING.
    //
    // It applies only to a client that configured NO origin at all. A caller who
    // supplied any of the four gets exactly what they supplied and nothing
    // invented around it, because the alternative is worse than having no
    // default: `createCrowdyClient({ httpUrl: 'https://my-host' })` would get
    // HTTP on their host and the WEBSOCKET on the tier default, splitting one
    // session across two origins while looking connected. A refusal replaced by
    // a silent wrong answer is a bad trade even when the wrong answer is a live
    // host.
    //
    // Resolved ONCE here so every sub-client below agrees. Applied per-transport
    // it reached some transports and not others (the game-model subscription
    // client, removed in 18.0.0, was once handed `undefined` while the two
    // transports had an answer), and a default that reaches some members of a
    // set and not others is a third configuration nothing was designed for.
    const configuredAnOrigin = Boolean(
      config.httpUrl?.trim() ||
        config.wsUrl?.trim() ||
        config.graphqlEndpoint?.trim() ||
        config.wsEndpoint?.trim(),
    );
    const httpUrl = configuredAnOrigin
      ? config.httpUrl
      : CROWDY_DEFAULT_HTTP_ORIGIN;
    const wsUrl = configuredAnOrigin ? config.wsUrl : CROWDY_DEFAULT_WS_ORIGIN;

    this.graphql = new GraphQLClient(
      {
        httpUrl,
        graphqlEndpoint:
          config.graphqlEndpoint ?? toGraphqlEndpoint(httpUrl, 'graphql'),
        timeout: config.timeout,
        logger: config.logger,
        lbCookieStore,
        ...(config.fetch ? { fetch: config.fetch } : {}),
      },
      this.session,
    );

    this.metrics = new RealtimeMetrics();

    const {
      rediscover: explicitRediscover,
      discoveryUrl,
      ...realtimeConfig
    } = config.realtime ?? {};
    // Recovery should not depend on every game remembering to write a callback,
    // so a discoveryUrl alone is enough. An explicit rediscover still wins.
    const rediscover =
      explicitRediscover ??
      (discoveryUrl
        ? createBootstrapRediscover({
            discoveryUrl,
            getToken: () => this.session.getToken(),
            logger: config.logger,
            // The question is asked while a request that got no answer waits for it.
            timeoutMs:
              config.timeout && config.timeout > 0 && config.timeout < REDISCOVER_PROBE_TIMEOUT_MS
                ? config.timeout
                : REDISCOVER_PROBE_TIMEOUT_MS,
            ...(config.fetch ? { fetchImpl: config.fetch } : {}),
          })
        : undefined);
    this.rediscoverFn = rediscover ?? null;
    this.callerRediscovers = Boolean(explicitRediscover);
    this.sharedOrigin = discoveryUrl?.trim() || null;
    this.realtime = new SubscriptionManager(
      {
        wsEndpoint:
          config.wsEndpoint ?? toGraphqlEndpoint(wsUrl, 'graphql'),
        logger: config.logger,
        lbCookieStore,
        ...realtimeConfig,
        // Moving the websocket without moving HTTP would split one session
        // across two instances, and both the UDP proxy socket and the relay
        // worker are per-process — the client would look connected and
        // receive nothing. So the two are applied as one step here rather
        // than being left to the caller to remember.
        // A server-directed move needs HTTP to follow for exactly the same
        // reason, and it always applies - it does not depend on the caller
        // having wired re-discovery, because the server supplied the target.
        onEndpointMove: (target: { httpUrl: string }) => {
          this.graphql.setEndpoint(
            toGraphqlEndpoint(target.httpUrl, 'graphql') ?? target.httpUrl,
          );
        },
        ...(rediscover
          ? {
              // The realtime connection's own triggers (failed connections, a draining
              // instance, a relay that is unavailable) decide as a request's does, with
              // the same memory of what could not be reached. The address in use does
              // not count here: a draining instance still answers.
              rediscover: async (appId: string | null) => {
                const decision = await this.decideRediscovery(appId ?? this.activeAppId(), [], false);
                if (decision.wsOnly) return { wsUrl: toGraphqlEndpoint(decision.wsOnly, 'graphql') ?? null };
                if (!decision.target) return null;
                this.graphql.setEndpoint(decision.target.endpoint);
                return { wsUrl: decision.target.wsUrl };
              },
            }
          : {}),
      },
      this.session,
      this.metrics,
    );

    // THE REQUEST PATH'S OWN SIGNAL (18.42.0). Until then only the realtime connection
    // started a re-discovery, and a client that only makes requests has none: when the
    // instance its endpoint names went away, every request failed until the client was
    // rebuilt. The endpoint that did not answer is named to the re-discovery, so an
    // answer that sends the client back to it is not followed.
    const afterFailures = realtimeConfig.rediscoverAfterFailures ?? 3;
    if (rediscover && afterFailures >= 1) {
      this.graphql.setUnreachableHandler(afterFailures, async (gone) => {
        const appId = this.activeAppId();
        if (appId || this.callerRediscovers) {
          this.logger.warn?.(
            `${gone.failures} requests in a row did not reach ${addressKey(gone.endpoint)} (${gone.lastError}); re-discovering an endpoint`,
          );
        }
        await this.rediscoverFrom(appId, [gone.endpoint], true, 'requests got no answer');
      });
    }

    // The redirect handler is installed here rather than passed into the
    // transport's constructor because it has to move the REALTIME client too, and
    // that does not exist yet at the point the transport is built.
    //
    // Both sides in one step, for the reason spelled out on `onEndpointMove`
    // above: a client with its HTTP in one datacenter and its subscription in
    // another looks connected and receives nothing, and here it is worse than the
    // instance-level version of that split, because the datacenter left behind
    // holds none of the app's shards and would refuse the subscription too.
    this.graphql.setWrongDatacenterHandler((move) => {
      const endpoint =
        toGraphqlEndpoint(move.applicationApiUrl, 'graphql') ?? move.applicationApiUrl;
      if (endpoint === this.graphql.getEndpoint()) {
        // Already there. Returning false stops the transport retrying, because a
        // retry to the same instance is refused identically and a handler that
        // reported success here would loop.
        return false;
      }
      this.graphql.setEndpoint(endpoint);
      this.realtime.moveToDatacenter({
        httpUrl: move.applicationApiUrl,
        wsUrl: toGraphqlEndpoint(move.applicationApiWsUrl, 'graphql') ?? null,
        datacenter: move.appDatacenter,
      });
      return true;
    });

    this.auth = new AuthAPI(this.graphql, this.session);
    this.users = new UsersAPI(this.graphql);
    this.apps = new AppsAPI(this.graphql);
    this.embeddedHost =
      config.embeddedHost === false
        ? null
        : config.embeddedHost ?? (typeof (globalThis as { window?: unknown }).window !== 'undefined' ? new EmbeddedHost() : null);
    this.portal = new PortalAPI(this.graphql, this.session, config.pkceStore, this.embeddedHost, (answer, refreshed) =>
      this.onAppToken(answer, refreshed),
    );
    this.hosting = new HostingAPI(this.graphql);
    this.discovery = new DiscoveryDomain(this.graphql);
    this.platform = new PlatformAPI(this.graphql);
    this.organizations = new OrganizationsAPI(this.graphql);
    this.managedPlayers = new ManagedPlayersAPI(this.graphql);
    this.agents = new AgentsAPI(this.graphql, this.portal);
    this.fleetSessions = new FleetSessionsAPI(this.graphql);
    this.appAccess = new AppAccessAPI(this.graphql);
    this.billing = new BillingAPI(this.graphql);
    this.payments = new PaymentsAPI(this.graphql);
    this.quotas = new QuotasAPI(this.graphql);
    this.usage = new UsageAPI(this.graphql);
    this.sharedEnvironment = new SharedEnvironmentAPI(this.graphql);
    this.moderation = new ModerationAPI(this.graphql);

    this.chunks = new ChunksAPI(this.graphql);
    this.voxels = new VoxelsAPI(this.graphql);
    this.actors = new ActorsAPI(this.graphql);
    this.teleport = new TeleportAPI(this.graphql);
    this.inputLog = new InputLogAPI(this.graphql);
    this.safety = new SafetyAPI(this.graphql);
    this.state = new StateAPI(this.graphql);
    this.serverStatus = new ServerStatusAPI(this.graphql);
    this.channels = new ChannelsAPI(this.graphql);
    this.grids = new GridsAPI(this.graphql);
    this.teams = new TeamsAPI(this.graphql);
    this.udp = new UdpAPI(
      this.graphql,
      this.realtime,
      this.metrics,
      () => this.gameplayTokenRefresh,
    );
    this.exec = new ExecAPI(this.graphql);
    this.crowdyStudio = new CrowdyStudioAPI(this.graphql);
    this.crowdyStudioGitHub = new CrowdyStudioGitHubTransport(this.graphql);
    this.playerWallet = new PlayerWalletAPI(this.graphql);
    this.marketplace = new MarketplaceAPI(this.graphql);
    this.avatars = new AvatarsAPI(this.graphql);
    this.host = new HostAPI(this.graphql);
    this.gameApps = new GameAppsAPI(this.graphql);

    this.admin = new AdminAPI({
      organizations: this.organizations,
      managedPlayers: this.managedPlayers,
      fleetSessions: this.fleetSessions,
      apps: this.apps,
      appAccess: this.appAccess,
      billing: this.billing,
      payments: this.payments,
      quotas: this.quotas,
      usage: this.usage,
      sharedEnvironment: this.sharedEnvironment,
      grids: this.gameApps,
      moderation: this.moderation,
    });
  }

  /** Imperatively set the Bearer token (useful for SSO / token rehydrate). */
  setToken(token: string | null): void {
    this.session.setToken(token);
  }

  /** Read the current Bearer token (null if no session). */
  getToken(): string | null {
    return this.session.getToken();
  }

  /**
   * The app this client plays, or `null` when it knows none: the app of its realtime
   * subscription, else the app of the last app token it stored, else `appId` of its
   * configuration. Re-discovery asks the shared origin about this app.
   */
  activeAppId(): string | null {
    return this.realtime.appId() ?? this.tokenAppId ?? this.configuredAppId;
  }

  /**
   * Ask where this client's app is served, saying what you could not reach, and move there.
   *
   * The client does this by itself after `realtime.rediscoverAfterFailures` requests in a
   * row got no answer, and when its realtime connection keeps failing. Call it when your
   * own code found the endpoint unreachable first: a probe of yours, or a transport you run
   * beside the client.
   *
   * - **The address in use counts as one you could not reach.** So does every URL or host
   *   in `unreachable`. The client remembers them for five minutes, eight at most.
   * - **An answer that names another address is followed.** Requests go there from the
   *   next request on, and the realtime connection reopens there.
   * - **An answer that names an address you could not reach is not followed.** The client
   *   moves to the shared origin itself (`realtime.discoveryUrl`), which has just
   *   answered, and `onSharedOrigin` says so.
   * - **With nowhere else to go the client stays where it is,** and `nowhereElse` says so.
   *
   * It never throws, and it sends no request again. It needs `realtime.discoveryUrl` or
   * `realtime.rediscover` in the client's configuration, and an app to ask about:
   * `options.appId`, or {@link activeAppId}.
   *
   * @param options - `appId`: the app to ask about. `unreachable`: URLs or hosts you could
   *   not reach.
   * @returns A {@link RediscoverResult}: `moved`, the `endpoint` in use now,
   *   `onSharedOrigin` and `nowhereElse`.
   */
  async rediscoverEndpoint(
    options: { appId?: string; unreachable?: readonly string[] } = {},
  ): Promise<RediscoverResult> {
    const unreachable = Array.isArray(options.unreachable)
      ? options.unreachable.filter((url): url is string => typeof url === 'string')
      : [];
    return this.rediscoverFrom(options.appId ?? this.activeAppId(), unreachable, true, 'asked by the application');
  }

  /** Decide where to go and move there: requests, and the realtime connection with them. */
  private async rediscoverFrom(
    appId: string | null,
    unreachable: readonly string[],
    currentCounts: boolean,
    reason: string,
  ): Promise<RediscoverResult> {
    const finish = (moved: boolean, nowhereElse: boolean): RediscoverResult => {
      const endpoint = this.graphql.getEndpoint();
      const shared = addressKey(this.sharedOrigin);
      return { moved, endpoint, onSharedOrigin: shared !== '' && shared === addressKey(endpoint), nowhereElse };
    };
    const startedOn = this.graphql.getEndpoint();
    let decision: RediscoverDecision;
    try {
      decision = await this.decideRediscovery(appId, unreachable, currentCounts);
    } catch (error) {
      this.logger.warn?.('Re-discovery failed; staying on the endpoint in use', error);
      return finish(false, true);
    }
    const target = decision.target;
    // Another caller that shared the answer may have moved the client already.
    const movedMeanwhile = this.graphql.getEndpoint() !== startedOn;
    if (!target || target.endpoint === this.graphql.getEndpoint()) return finish(movedMeanwhile, !movedMeanwhile);
    const from = addressKey(this.graphql.getEndpoint());
    // The balancer's affinity cookie names the instance the client is leaving: a request
    // through the shared origin that carried it would be routed back there.
    this.lbCookieStore.clear();
    this.graphql.setEndpoint(target.endpoint);
    // The realtime connection follows in the same step: its sends and its subscription
    // are on one instance, and the instance the requests left did not answer.
    this.realtime.moveToDatacenter({
      httpUrl: target.httpUrl,
      wsUrl: target.wsUrl,
      reason: `re-discovery (${reason})`,
      reopen: true,
    });
    this.logger.warn?.(
      `Re-discovery (${reason}): moved from ${from} to ${
        target.shared ? `the shared origin ${addressKey(target.endpoint)}` : addressKey(target.endpoint)
      }`,
    );
    return finish(true, false);
  }

  /**
   * Ask where the app is served and decide where the client should go. Changes nothing but
   * the memory of what could not be reached; the caller moves.
   *
   * `wsOnly` is an answer of the caller's own callback that names a WebSocket URL and no
   * API origin: the realtime connection takes it as it always did, and requests stay.
   */
  private async decideRediscovery(
    appId: string | null,
    unreachable: readonly string[],
    currentCounts: boolean,
  ): Promise<RediscoverDecision> {
    const now = Date.now();
    const current = this.graphql.getEndpoint();
    for (const url of unreachable) this.unreachable.remember(url, now);
    if (currentCounts) this.unreachable.remember(current, now);
    if (!this.rediscoverFn) return { target: null };
    if (!appId && !this.callerRediscovers) {
      // The shared origin is asked where an APP is served. Said once: an identity client
      // plays no app, and its failing requests would otherwise say this every third time.
      if (!this.warnedNoAppId) {
        this.warnedNoAppId = true;
        this.logger.warn?.(
          'Cannot re-discover: this client knows no app id. Set `appId` in its configuration, ' +
            'store an app token with `portal.adoptAppToken`, or subscribe first.',
        );
      }
      return { target: null };
    }

    const next = await this.ask(appId);
    const httpUrl = typeof next?.httpUrl === 'string' ? next.httpUrl.trim() : '';
    if (!httpUrl) {
      const wsOnly = this.callerRediscovers && typeof next?.wsUrl === 'string' ? next.wsUrl.trim() : '';
      return wsOnly ? { target: null, wsOnly } : { target: null };
    }
    const answered = (url: string, ws: string | null | undefined, shared: boolean) => ({
      httpUrl: url,
      endpoint: toGraphqlEndpoint(url, 'graphql') ?? url,
      wsUrl: toGraphqlEndpoint(ws?.trim() || websocketOf(url) || undefined, 'graphql') ?? null,
      shared,
    });

    // The default question was answered BY the shared origin, so whatever was remembered
    // of it, it answers now. A callback of the caller's own proves nothing about it.
    if (!this.callerRediscovers) this.unreachable.forget(this.sharedOrigin);

    const namesCurrent = addressKey(httpUrl) === addressKey(current);
    if (!this.unreachable.has(httpUrl, now)) {
      // The address in use, which did not count as unreachable: no move.
      if (namesCurrent) return { target: null };
      // The shared origin's word is followed by the one rule for a server-named address
      // (`whyNotFollow`), as a relay's reconnect directive is. The caller's own callback
      // is the caller's word.
      const target = answered(httpUrl, next?.wsUrl, false);
      const why = this.callerRediscovers
        ? null
        : (whyNotFollow(current, httpUrl) ?? (target.wsUrl ? whyNotFollow(current, target.wsUrl) : null));
      if (why) {
        this.logger.warn?.(
          `Re-discovery named ${addressKey(httpUrl)}, and the client did not follow it: ${why}. Staying on ${addressKey(current)}`,
        );
        return { target: null };
      }
      return { target };
    }

    // THE ANSWER NAMES AN ADDRESS THIS CLIENT COULD NOT REACH. The shared origin names what
    // it believes is serving; following it would move the client from one address that
    // does not answer to another, or nowhere. The shared origin itself has just answered,
    // so it becomes the endpoint.
    const shared = this.sharedOrigin;
    if (
      !shared ||
      addressKey(shared) === addressKey(current) ||
      this.unreachable.has(shared, now) ||
      whyNotFollow(current, shared) !== null
    ) {
      this.logger.warn?.(
        `Re-discovery named ${addressKey(httpUrl)}, which this client could not reach, and there is nowhere else to go; staying on ${addressKey(current)}`,
      );
      return { target: null };
    }
    this.logger.warn?.(
      `Re-discovery named ${addressKey(httpUrl)}, which this client could not reach; using the shared origin`,
    );
    return { target: answered(shared, null, true) };
  }

  /** One question at a time: a caller that asks while one is in flight shares its answer. */
  private ask(appId: string | null): Promise<RediscoverAnswer> {
    if (this.asking) return this.asking;
    const rediscover = this.rediscoverFn;
    if (!rediscover) return Promise.resolve(null);
    const asking = (async () => {
      try {
        return (await rediscover(appId)) ?? null;
      } catch (error) {
        this.logger.warn?.('Re-discovery failed; staying on the endpoint in use', error);
        return null;
      } finally {
        this.asking = null;
      }
    })();
    this.asking = asking;
    return asking;
  }

  /**
   * An app token this client stored. Its `appId` is the app the client plays. After a
   * refresh, the address the answer names is the address to use next (Application API
   * v2.95.1): it is the instance that answered while that instance stays in service, so it
   * differs from the endpoint in use only when the instance is leaving or the client
   * called through the shared origin.
   */
  private onAppToken(answer: AppTokenResponse, refreshed: boolean): void {
    if (typeof answer?.appId === 'string' && answer.appId) this.tokenAppId = answer.appId;
    if (!refreshed || !this.followsRefreshAddress) return;
    const httpUrl = typeof answer?.applicationApiUrl === 'string' ? answer.applicationApiUrl.trim() : '';
    if (!httpUrl) return;
    const current = this.graphql.getEndpoint();
    if (addressKey(httpUrl) === addressKey(current)) return;
    const named = addressKey(httpUrl);
    if (this.unreachable.has(httpUrl)) {
      this.logger.debug?.(`The refresh named ${named}, which this client could not reach lately; staying on ${addressKey(current)}`);
      return;
    }
    const endpoint = toGraphqlEndpoint(httpUrl, 'graphql') ?? httpUrl;
    const wsUrl =
      toGraphqlEndpoint(
        (typeof answer.applicationApiWsUrl === 'string' && answer.applicationApiWsUrl.trim()) || websocketOf(httpUrl) || undefined,
        'graphql',
      ) ?? null;
    // The one rule for a server-named address, for the requests' address and the
    // realtime connection's.
    const why = whyNotFollow(current, httpUrl) ?? (wsUrl ? whyNotFollow(current, wsUrl) : null);
    if (why) {
      this.logger.warn?.(`The refresh named ${named}, and the client did not follow it: ${why}. Staying on ${addressKey(current)}`);
      return;
    }
    // REQUESTS AND THE REALTIME CONNECTION MOVE TOGETHER, AND A REFRESH CLOSES NOTHING.
    // A GraphQL-transport session's sends go over HTTP to the instance its subscription
    // is on, and a relay that falls back opens that subscription where the realtime URL
    // points. So while a realtime connection is wanted, neither moves here: the instance
    // tells that connection when it is draining, and that move brings the requests along.
    if (!wsUrl || !this.realtime.followEndpoint(wsUrl)) {
      this.logger.debug?.(`The refresh named ${named}; a realtime connection is live, so the client stays on ${addressKey(current)}`);
      return;
    }
    this.graphql.setEndpoint(endpoint);
    this.logger.info?.(`The refresh named ${named}; requests go there from now on`);
  }

  /**
   * Rotate an active gameplay token without orphaning its old UDP proxy.
   *
   * This is the supported refresh path while a game client has an open UDP
   * proxy: it disconnects that proxy while the old Bearer token is still
   * active, calls {@link PortalAPI.refresh} to rotate and store the new token,
   * then opens a proxy authenticated by the new token. The session token
   * listener restarts the existing realtime subscription in place, so its
   * registered notification handlers are retained rather than duplicated.
   * Concurrent calls share one in-flight rotation. In-flight
   * {@link UdpAPI.sendActorUpdate} calls are allowed to settle before the
   * old proxy is disconnected; new UDP sends wait for this rotation via
   * {@link waitForGameplayTokenRefresh} so they use the fresh token.
   *
   * Failure semantics:
   * - If the old proxy disconnect rejects or does not confirm closure, rotation
   *   is aborted and the old token remains active.
   * - If refresh rejects, the old token remains active (the old proxy has
   *   already closed and can be opened again with {@link UdpAPI.connect}).
   *   A refresh that got no answer has been sent again by then
   *   ({@link PortalAPI.refresh}); calling this again within a minute still
   *   answers the same new token (Application API v2.95.0).
   * - If opening the new proxy rejects, the fresh token remains active. Surface
   *   the error and retry {@link UdpAPI.connect}; do not repeat the rotation
   *   merely to retry that connection.
   *
   * @returns The fresh app-scoped token response stored on this client.
   * @throws {CrowdyProtocolError} if the old proxy does not confirm closure.
   * @throws Transport or GraphQL errors from the disconnect, refresh, or
   *   reconnect step, with token state preserved as described above.
   */
  async refreshGameplayToken(): Promise<AppTokenResponse> {
    if (this.gameplayTokenRefresh) return this.gameplayTokenRefresh;

    const operation = this.performGameplayTokenRefresh();
    this.gameplayTokenRefresh = operation;
    try {
      return await operation;
    } finally {
      if (this.gameplayTokenRefresh === operation) {
        this.gameplayTokenRefresh = null;
      }
    }
  }

  private async performGameplayTokenRefresh(): Promise<AppTokenResponse> {
    await this.udp.waitForInFlightActorUpdates();
    const disconnected = await this.udp.disconnect();
    if (!disconnected) {
      throw new CrowdyProtocolError({
        message:
          'UDP proxy did not confirm disconnect; gameplay token rotation was aborted',
      });
    }

    const token = await this.portal.refresh();
    await this.udp.connect();
    return token;
  }

  /**
   * Wait while a {@link refreshGameplayToken} rotation is in flight.
   * Resolves immediately when none is running. UDP sends use this so a
   * packet that starts during rotation waits for the new token.
   */
  async waitForGameplayTokenRefresh(): Promise<void> {
    if (!this.gameplayTokenRefresh) return;
    try {
      await this.gameplayTokenRefresh;
    } catch {
      // Rotation failed; callers still proceed against the current token.
    }
  }

  /**
   * Ergonomic, app-scoped realtime facade. `client.world(appId)` returns a
   * {@link WorldClient} whose `actor()` and `subscribe()` helpers pass `appId`
   * for you and manage chunk/sequence bookkeeping — the recommended entry point
   * for game loops. The lower-level `client.udp` remains available.
   *
   * @param appId - The app to scope realtime traffic to (BigInt as a decimal string).
   */
  world(appId: string): WorldClient {
    return new WorldClient(appId, this.udp);
  }

  /**
   * One grid, bound once: its channels and origin-checked replication, with the
   * app and grid filled in (DN-10: grid scope is app scope intersected with grid
   * confinement). Pass the box if you know it; otherwise `mintToken()` learns it.
   *
   * @param appId - The app (BigInt as a decimal string).
   * @param gridId - The grid (BigInt as a decimal string).
   */
  grid(appId: string, gridId: string, box?: GridBox): GridScope {
    return new GridScope(this, appId, gridId, box);
  }

  /**
   * App-scoped **Game Kit**: typed clients for the ck-exec starter hubs (world, matchmaking,
   * sessions, NPCs and pets), their topology, the realtime conventions (spectate, emotes,
   * shards), and parties, guilds and chat over teams and channels (`kit.social`). See
   * {@link GameKitClient}.
   *
   * Without options, every call for one app returns the same kit, so its modules share one
   * connection to the app's hubs. With options, each call makes a kit of its own (close it
   * with `close()`).
   *
   * @param appId - The app (BigInt as a decimal string).
   * @param options - The kit's connection, node type names, and social name prefixes.
   */
  kit(appId: string, options?: GameKitOptions): GameKitClient {
    if (!options) {
      const held = this.kits.get(appId);
      if (held) return held;
    }
    const kit = new GameKitClient(appId, this.gameApps, options, {
      channels: this.channels,
      teams: this.teams,
      udp: this.udp,
      exec: this.exec,
      whoAmI: () => this.users.me().then((me) => me?.userId ?? null),
    });
    if (!options) this.kits.set(appId, kit);
    return kit;
  }

  /** Closes the WebSocket and clears the in-memory auth token. */
  close(): void {
    this.realtime.close();
    this.session.setToken(null);
    this.embeddedHost?.close();
    for (const kit of this.kits.values()) kit.close();
    this.kits.clear();
  }

  /** The configured or discovered GraphQL endpoint URL. */
  get graphqlEndpoint(): string {
    return this.graphql.endpoint;
  }
}

export function createCrowdyClient(
  config: CrowdyClientConfig = {},
): CrowdyClient {
  return new CrowdyClient(config);
}

/**
 * Normalize a base URL into a GraphQL endpoint. Accepts either a base origin
 * (`https://game.example.com`) or a full endpoint already ending in `/graphql`
 * (the historical form some callers pass as `httpUrl`/`wsUrl`), so the portal's
 * `gameApiUrl` (a base URL) is usable directly. Returns undefined for empty input.
 */
function toGraphqlEndpoint(
  url: string | undefined,
  suffix: string,
): string | undefined {
  const trimmed = url?.trim();
  if (!trimmed) return undefined;
  const noSlash = trimmed.replace(/\/$/, '');
  return noSlash.endsWith(`/${suffix}`) ? noSlash : `${noSlash}/${suffix}`;
}

/** The WebSocket form of an HTTP URL (`https` to `wss`, `http` to `ws`), or null. */
function websocketOf(httpUrl: string): string | null {
  const trimmed = httpUrl.trim();
  if (/^wss?:\/\//i.test(trimmed)) return trimmed;
  if (/^https:\/\//i.test(trimmed)) return `wss://${trimmed.slice(8)}`;
  if (/^http:\/\//i.test(trimmed)) return `ws://${trimmed.slice(7)}`;
  return null;
}
