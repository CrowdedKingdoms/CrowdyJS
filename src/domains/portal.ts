/**
 * Overworld portal: the client side of app-scoped tokens.
 *
 * Two distinct credential kinds replace the old single app-agnostic token:
 *   - an identity SESSION token (from `client.auth.login` / `register`) that
 *     talks to the Management API and is the ONLY thing that can mint app
 *     tokens. Never send it to a game stack.
 *   - short-lived, app-scoped GAMEPLAY tokens, one per game, used against that
 *     game's Game API + realtime surface.
 *
 * Typical wiring is two `CrowdyClient`s sharing nothing but the same Management
 * URL: an "Overworld"/identity client holding the session token, and a per-game
 * client whose token store holds that game's app token.
 *
 * Browser handoff (cross-origin) is an OAuth2 Authorization-Code + PKCE flow:
 *   1. game origin: `signIn()` (or the lower-level `beginEntry()`) -> redirect
 *      the player to Studio's hosted `/authorize` page carrying a PKCE
 *      challenge + the game's redirect URI.
 *   2. Studio origin (holds the session): `handleAuthorizeRequest()` ->
 *      mints a one-time code and redirects back to the game.
 *   3. game origin: `handleSignInCallback()` (or `completeEntry()`) ->
 *      exchanges the code (+ the PKCE verifier it kept locally) for an app
 *      token and stores it.
 *
 * THIS IS THE ONLY WAY A BROWSER GAME ON ITS OWN DOMAIN SIGNS A PLAYER IN
 * (ck-api v1.88.0, 2026-09-08). The direct sign-in mutations behind
 * `client.auth.login` / `register` / magic link / social are served only to
 * first-party origins (Studio); from any other browser
 * origin they are refused with `HOSTED_SIGN_IN_REQUIRED`
 * ({@link isHostedSignInRequiredError}). The reason is the player's password:
 * a form on a customer's domain that collects it is indistinguishable, to the
 * platform and to the player, from a phishing page. Hosted sign-in means the
 * password is only ever typed into Studio and the game receives a token
 * confined to itself.
 *
 * Native / first-party / non-browser callers (no `Origin` header) can skip
 * the redirect dance: sign in with `client.auth.*` and call
 * `mintAppToken(appId)` directly with the session token.
 */

import { parse } from 'graphql';
import type { TypedDocumentNode } from '@graphql-typed-document-node/core';
import type { GraphQLClient } from '../client.js';
import type { SessionStore } from '../session.js';
import { generatePkcePair, generateState } from '../pkce.js';
import type { EmbeddedHost } from './embedded-host.js';
import {
  CrowdyGraphQLError,
  CrowdyHttpError,
  CrowdyProtocolError,
  isQueueTicket,
  type AppPauseReason,
} from '../errors.js';
import { gotNoAnswer } from '../dropped-read.js';

/**
 * An app's runtime gate as a player's client may read it. Any `status` but
 * `ACTIVE` means the app is paused: replication delivers nothing and refuses
 * sends with `APP_PAUSED`, and hub calls are refused. Tell the player the world
 * is paused instead of showing an empty one ({@link isAppPaused}).
 */
export interface AppRuntimeGate {
  status: 'ACTIVE' | 'GRACE' | 'DENIED' | 'SUSPENDED' | (string & {});
  /**
   * `insufficient_funds`, `spend_cap`, `subscription_lapsed` or `payment_method_required` (an
   * open set); null while ACTIVE.
   */
  reason: AppPauseReason | null;
}

export interface AppTokenResponse {
  /** Opaque app-scoped gameplay token. Send to the app's Game API as a Bearer. */
  token: string;
  gameTokenId: string;
  /**
   * The user the token signs in (decimal string): the id `users.me()` returns as `userId`
   * (18.41.0, Application API v2.90.0). A game server that signs a player in reads the player
   * here and needs no `me` call. Every call that answers an app token carries it.
   */
  userId: string;
  /** The app this token is confined to (decimal string). */
  appId: string;
  /** ISO-8601 UTC expiry. Refresh (same app) or re-portal before this. */
  expiresAt: string;
  /** Base HTTPS URL of the Application API serving this app (null if unrouted). */
  applicationApiUrl: string | null;
  /** WebSocket URL of the Application API serving this app. */
  applicationApiWsUrl: string | null;
  /** @deprecated Use applicationApiUrl: the Game API is now the Application API. Removed on January 1, 2027. */
  gameApiUrl: string | null;
  /** @deprecated Use applicationApiWsUrl: the Game API is now the Application API. Removed on January 1, 2027. */
  gameApiWsUrl: string | null;
  /**
   * Stable entry origin that reaches SOME healthy instance, whatever has failed.
   *
   * WHY THIS IS NOT `gameApiUrl`. The published origin resolves to EVERY datacenter's
   * load balancer, while `gameApiUrl` is the ONE datacenter holding this app's shards.
   * So `gameApiUrl` is where the gameplay goes and this is the way back: it is the only
   * address that survives losing a datacenter.
   *
   * It matters most for a client holding only an app token, which is the normal state
   * after a portal entry. Such a client CANNOT re-mint — minting needs the identity
   * session it does not have — so without this it has nothing left to ask when its
   * endpoint stops answering. Pass it as `realtime.discoveryUrl` and the SDK builds
   * re-discovery from it.
   *
   * Null against a Game API older than the datacenter rebuild, which did not return it.
   */
  discoveryUrl: string | null;
  /** Browser launch URL for this app, if configured. */
  launchUrl: string | null;
  /**
   * A player pass for this token's user and app (18.43.0, Application API v2.96.0): a signed
   * statement from Crowded Kingdoms that this player is signed in to this app. The
   * organization's game server shows it on its hub connection (`ExecConnection.vouch`), and
   * an app that requires a pass then takes the hub calls the server makes for the player.
   * It expires when the token does, and each refresh answers a new one. It signs nobody in
   * and opens no connection. Keep it on your servers, and out of your logs. Null when hubs
   * are not set up on the tier; absent from an answer you were given that did not select it.
   */
  playerPass?: string | null;
  /**
   * Set only by `refresh(currentServer)`: the replication server the NEW token was just
   * authorized on -- the one the caller said it is connected to. When present, keep the
   * UDP session and start signing with the new token; when null (or the caller passed
   * nothing), the new token is known to no server and a native client must place again
   * with `serverWithLeastClients`. Browser clients use the UDP proxy and never need it.
   * Absent (undefined) against a Game API older than v1.83.7.
   */
  authorizedServer?: { ip4: string; clientPort: number } | null;
  /**
   * The app's runtime gate when the token was minted. A paused app still mints,
   * so check {@link isAppPaused}(`runtimeGate`) before entering the world.
   * Null against a Game API that predates the field.
   */
  runtimeGate?: AppRuntimeGate | null;
}

/** The replication server a native client is connected to: the `ip4` + `clientPort` that `serverWithLeastClients` handed it. */
export interface CurrentServer {
  ip4: string;
  clientPort: number;
}

export interface PortalAuthorizationCode {
  code: string;
  redirectUri: string;
  expiresAt: string;
}

/** Persists the PKCE verifier across the cross-origin redirect round-trip. */
export interface PkceStore {
  get(state: string): string | null | Promise<string | null>;
  set(state: string, verifier: string): void | Promise<void>;
  remove(state: string): void | Promise<void>;
}

/** Default PKCE store backed by sessionStorage; no-op when unavailable (SSR). */
export class BrowserSessionPkceStore implements PkceStore {
  constructor(private readonly prefix = 'crowdyjs:pkce:') {}
  private ss(): Storage | null {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  }
  get(state: string): string | null {
    return this.ss()?.getItem(this.prefix + state) ?? null;
  }
  set(state: string, verifier: string): void {
    this.ss()?.setItem(this.prefix + state, verifier);
  }
  remove(state: string): void {
    this.ss()?.removeItem(this.prefix + state);
  }
}

const APP_TOKEN_FIELDS =
  'token gameTokenId userId appId expiresAt applicationApiUrl applicationApiWsUrl gameApiUrl: applicationApiUrl gameApiWsUrl: applicationApiWsUrl discoveryUrl launchUrl playerPass runtimeGate { status reason }';

const MintAppTokenDocument = parse(
  `mutation MintAppToken($input: MintAppTokenInput!) { mintAppToken(input: $input) { ${APP_TOKEN_FIELDS} } }`,
) as TypedDocumentNode<
  { mintAppToken: AppTokenResponse },
  { input: { appId: string } }
>;

const CreatePortalAuthorizationCodeDocument = parse(
  `mutation CreatePortalAuthorizationCode($input: CreatePortalAuthorizationCodeInput!) { createPortalAuthorizationCode(input: $input) { code redirectUri expiresAt } }`,
) as TypedDocumentNode<
  { createPortalAuthorizationCode: PortalAuthorizationCode },
  {
    input: {
      appId: string;
      codeChallenge: string;
      codeChallengeMethod?: string;
      redirectUri: string;
    };
  }
>;

const ExchangePortalCodeDocument = parse(
  `mutation ExchangePortalCode($input: ExchangePortalCodeInput!) { exchangePortalCode(input: $input) { ${APP_TOKEN_FIELDS} } }`,
) as TypedDocumentNode<
  { exchangePortalCode: AppTokenResponse },
  { input: { code: string; codeVerifier?: string } }
>;

const RefreshAppTokenDocument = parse(
  `mutation RefreshAppToken { refreshAppToken { ${APP_TOKEN_FIELDS} } }`,
) as TypedDocumentNode<{ refreshAppToken: AppTokenResponse }, Record<string, never>>;

// Asked for only when a server is named, so a client against a Game API older than
// v1.83.7 (no `currentServer` argument, no `authorizedServer` field) keeps refreshing.
const RefreshAppTokenOnServerDocument = parse(
  `mutation RefreshAppTokenOnServer($currentServer: CurrentServerInput) { refreshAppToken(currentServer: $currentServer) { ${APP_TOKEN_FIELDS} authorizedServer { ip4 clientPort } } }`,
) as TypedDocumentNode<
  { refreshAppToken: AppTokenResponse },
  { currentServer: CurrentServer }
>;

/** {@link PortalAPI.playerPass}'s answer: a player pass and when it expires. */
export interface PlayerPass {
  /** The pass, for `ExecConnection.vouch`. Keep it on your servers, and out of your logs. */
  pass: string;
  /** ISO-8601 UTC: the expiry of the app token the call was made with. */
  expiresAt: string;
}

const PlayerPassDocument = parse(
  `query PlayerPass { playerPass { pass expiresAt } }`,
) as TypedDocumentNode<{ playerPass: PlayerPass }, Record<string, never>>;

const ExchangeManagedPlayerAssertionDocument = parse(
  `mutation ExchangeManagedPlayerAssertion($input: ExchangeManagedPlayerAssertionInput!) { exchangeManagedPlayerAssertion(input: $input) { ${APP_TOKEN_FIELDS} } }`,
) as TypedDocumentNode<
  { exchangeManagedPlayerAssertion: AppTokenResponse },
  { input: { appId: string; assertion: string; queueTicket?: string } }
>;

/** The most tickets one {@link PortalAPI.signInQueue} call reads. */
export const SIGN_IN_QUEUE_MAX_TICKETS = 1_000;

/** Where one ticket stands in the sign-in line ({@link PortalAPI.signInQueue}). */
export interface SignInQueuePlace {
  /** How many are ahead of this sign-in. 0 when its turn has come, and for an expired ticket. */
  place: number;
  /** The platform's estimate, now, of the wait until this sign-in's turn, in milliseconds. 0 when the turn has come. */
  estimatedWaitMs: number;
  /** The turn has come: try the sign-in now, with the ticket. A turn is kept for a short time, so try without delay. */
  ready: boolean;
  /**
   * The ticket is no longer good: it was used, its turn passed, the sign-in holds a newer
   * ticket, or the string is no ticket. Sign in without it; a new one is handed out if
   * there is still a wait.
   */
  expired: boolean;
}

/** One entry of `signInQueue`'s answer as a place, or `null` when it is not one. */
function signInQueuePlaceOf(entry: unknown): SignInQueuePlace | null {
  if (!entry || typeof entry !== 'object') return null;
  const { place, estimatedWaitMs, ready, expired } = entry as Record<string, unknown>;
  const count = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;
  if (!count(place) || !count(estimatedWaitMs)) return null;
  if (typeof ready !== 'boolean' || typeof expired !== 'boolean') return null;
  return { place, estimatedWaitMs, ready, expired };
}

/**
 * Whether a refusal is an Application API saying it has no `queueTicket` field (one before
 * v2.99.0): HTTP 400 or `BAD_USER_INPUT`, naming the field as not defined. Only the two
 * sign-ins ask, and only for a request that carried a ticket.
 */
function queueTicketFieldRefused(error: unknown): boolean {
  const unknownField = (text: unknown): boolean =>
    typeof text === 'string' && /queueTicket\\?" is not defined by type/.test(text);
  if (error instanceof CrowdyHttpError) return error.status === 400 && unknownField(error.body);
  if (error instanceof CrowdyGraphQLError) {
    return error.graphqlErrors.some(
      (entry) =>
        (entry?.extensions?.code === 'BAD_USER_INPUT' ||
          entry?.extensions?.code === 'GRAPHQL_VALIDATION_FAILED') &&
        unknownField(entry.message),
    );
  }
  return false;
}

const SignInQueueDocument = parse(
  `query SignInQueue($tickets: [String!]!) { signInQueue(tickets: $tickets) { place estimatedWaitMs ready expired } }`,
) as TypedDocumentNode<{ signInQueue: SignInQueuePlace[] }, { tickets: string[] }>;

/** {@link PortalAPI.minecraftChallenge}'s answer: a one-time server id for Mojang's session join. */
export interface MinecraftChallenge {
  /** 40 hex characters: pass it unchanged as the server id of Mojang's session join, then to `signInWithMinecraft`. */
  serverId: string;
  /** ISO-8601 UTC; the server id is refused after it (two minutes). */
  expiresAt: string;
}

/** A document the player accepted in game, at the version they saw. */
export interface AcceptedLegalDocument {
  documentId: string;
  version: string;
}

/** {@link PortalAPI.signInWithMinecraft}'s input. */
export interface MinecraftSignInParams {
  /** The app {@link PortalAPI.minecraftChallenge} was asked for. */
  appId: string;
  /** The Minecraft account name the client is signed in with. */
  username: string;
  /** The challenge's server id, after the client joined it through Mojang's session service. */
  serverId: string;
  /** From the age screen: `YYYY-MM-DD` (or `YYYY-MM`); only the age bracket is kept. */
  birthDate: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
  /** A player under 18 confirmed a parent or guardian agreed; required true under 18. */
  parentalConfirmation?: boolean;
  /**
   * The ticket a refused try of this sign-in was handed (`signInQueueOf(error).ticket`;
   * 18.45.0, Application API v2.99.0). Leave it out on the first try. It is sent only when
   * you give one, so a sign-in without it asks what 18.44.1 asked. A value that is no
   * ticket (not a string of 1 to 512 characters) is left out.
   */
  queueTicket?: string;
  /** Ends the request: `waitInSignInLine` hands each try one (18.45.0). It is not sent. */
  signal?: AbortSignal;
  /**
   * Every document `auth.playerLegalDocuments()` and `auth.appRequiredDocuments(appId)` name,
   * at those versions, which the player accepted in game (recorded with method `IN_GAME`).
   */
  acceptedDocuments: AcceptedLegalDocument[];
}

const MinecraftChallengeDocument = parse(
  `mutation MinecraftChallenge($appId: BigInt!) { minecraftChallenge(appId: $appId) { serverId expiresAt } }`,
) as TypedDocumentNode<{ minecraftChallenge: MinecraftChallenge }, { appId: string }>;

const SignInWithMinecraftDocument = parse(
  `mutation SignInWithMinecraft($input: SignInWithMinecraftInput!) { signInWithMinecraft(input: $input) { ${APP_TOKEN_FIELDS} } }`,
) as TypedDocumentNode<
  { signInWithMinecraft: AppTokenResponse },
  { input: MinecraftSignInParams }
>;

/** What every org token starts with: an organization's server credential, never a device's. */
const ORG_TOKEN_PREFIX = 'cko_';

/**
 * How long {@link PortalAPI.refresh} waits before it sends a refresh again after one that
 * got no answer, in milliseconds: one entry for each resend, so two resends at most.
 */
export const APP_TOKEN_REFRESH_RESEND_WAITS_MS: readonly number[] = [500, 2_000];

export interface PortalConsentState {
  appId: string;
  appName: string | null;
  /** True for first-party/trusted apps (consent always skipped). */
  trusted: boolean;
  alreadyGranted: boolean;
  /** True if the Overworld must show a consent screen before minting a code. */
  consentRequired: boolean;
}

export interface AppAuthorizationGrant {
  grantId: string;
  appId: string;
  appName: string | null;
  scopes: string[];
  status: string;
  grantedAt: string;
  revokedAt: string | null;
}

/** Thrown by {@link PortalAPI.handleAuthorizeRequest} when the user must consent. */
export class PortalConsentRequiredError extends Error {
  constructor(
    public readonly appId: string,
    public readonly appName: string | null,
  ) {
    super(`Consent required for app ${appId}`);
    this.name = 'PortalConsentRequiredError';
  }
}

const PortalConsentDocument = parse(
  `query PortalConsent($appId: BigInt!) { portalConsent(appId: $appId) { appId appName trusted alreadyGranted consentRequired } }`,
) as TypedDocumentNode<
  { portalConsent: PortalConsentState },
  { appId: string }
>;

const AuthorizeAppDocument = parse(
  `mutation AuthorizeApp($input: AuthorizeAppInput!) { authorizeApp(input: $input) { grantId appId status scopes } }`,
) as TypedDocumentNode<
  { authorizeApp: AppAuthorizationGrant },
  { input: { appId: string; scopes?: string[] } }
>;

const RevokeAppAuthorizationDocument = parse(
  `mutation RevokeAppAuthorization($appId: BigInt!) { revokeAppAuthorization(appId: $appId) }`,
) as TypedDocumentNode<
  { revokeAppAuthorization: boolean },
  { appId: string }
>;

const MyAuthorizedAppsDocument = parse(
  `query MyAuthorizedApps { myAuthorizedApps { grantId appId appName scopes status grantedAt revokedAt } }`,
) as TypedDocumentNode<
  { myAuthorizedApps: AppAuthorizationGrant[] },
  Record<string, never>
>;

const SetAppClientSettingsDocument = parse(
  `mutation SetAppClientSettings($input: SetAppClientSettingsInput!) { setAppClientSettings(input: $input) { appId appName trusted consentRequired } }`,
) as TypedDocumentNode<
  { setAppClientSettings: PortalConsentState },
  {
    input: {
      appId: string;
      redirectUris?: string[];
      clientType?: string;
      launchUrl?: string;
    };
  }
>;

export interface BeginEntryParams {
  /** Target app id (decimal string). */
  appId: string;
  /** The hosted sign-in page, e.g. `https://studio.dev.crowdedkingdoms.com/authorize`. */
  authorizeUrl: string;
  /** Where Studio should send the player back (this game's callback). */
  redirectUri: string;
  /** Optional CSRF/correlation state; one is generated if omitted. */
  state?: string;
}

export interface SignInParams {
  /** Target app id (decimal string). */
  appId: string;
  /**
   * Where Studio sends the player back (this game's callback URL). Its ORIGIN
   * must be one of the app's registered redirect URIs (Studio > Apps > client
   * settings), which is also what puts the origin on the API's CORS allow-list.
   */
  redirectUri: string;
  /**
   * The hosted sign-in page. Defaults to the Studio `/authorize` of the tier
   * this client dials ({@link defaultHostedSignInUrl}); pass it explicitly for
   * a self-hosted or unusual layout.
   */
  authorizeUrl?: string;
  /** Optional CSRF/correlation state; one is generated if omitted. */
  state?: string;
  /**
   * `false` to only compute and return the URL without navigating (tests,
   * SSR, a custom link). Default: navigate with `location.assign` when a
   * browser `location` exists -- or, when a Crowdy Games shell frames this page,
   * ask the shell to navigate (see `embedded-host.ts`). The shell was retired on
   * 2026-10-29, so no first-party page frames a game any more.
   */
  navigate?: boolean;
  /**
   * `false` to ignore a framing Crowdy Games shell and run the top-level flow with
   * the given `redirectUri` even when embedded. Default: consult the shell. The
   * shell was retired on 2026-10-29, so no first-party page answers any more.
   */
  embedded?: boolean;
}

/**
 * The hosted sign-in page for the tier a GraphQL endpoint belongs to.
 *
 * The CK API answers on `ck.<tier>.crowdedkingdoms.com` and Studio on
 * `studio.<tier>.crowdedkingdoms.com` (infra-control-plane `dns-tier.ts`,
 * `CK_STUDIO_PUBLIC_HOST_BY_TIER`), so the first label is the only difference;
 * locally the API is on :3000 and Studio on :3001. Anything else has no
 * convention to lean on and the caller must pass `authorizeUrl`.
 */
export function defaultHostedSignInUrl(graphqlEndpoint: string): string {
  const url = new URL(graphqlEndpoint);
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1') {
    return `${url.protocol}//${host}:3001/authorize`;
  }
  if (host.startsWith('ck.')) {
    return `https://studio.${host.slice('ck.'.length)}/authorize`;
  }
  throw new Error(
    `Cannot derive the hosted sign-in page from ${graphqlEndpoint}; pass authorizeUrl explicitly (the tier's Studio origin + /authorize).`,
  );
}

/**
 * `HOSTED_SIGN_IN_REQUIRED`: a direct sign-in mutation (`auth.login`,
 * `auth.register`, magic link, social, reset...) was called from a browser
 * origin that is not first-party. The remedy is {@link PortalAPI.signIn}.
 * ck-api v1.88.0.
 */
export function isHostedSignInRequiredError(error: unknown): boolean {
  const e = error as {
    code?: unknown;
    extensions?: { code?: unknown };
    graphQLErrors?: Array<{ extensions?: { code?: unknown } }>;
    message?: unknown;
  } | null;
  const codes = [
    e?.code,
    e?.extensions?.code,
    ...(e?.graphQLErrors ?? []).map((g) => g.extensions?.code),
  ];
  if (codes.includes('HOSTED_SIGN_IN_REQUIRED')) return true;
  return /HOSTED_SIGN_IN_REQUIRED|only available to first-party/i.test(
    typeof e?.message === 'string' ? e.message : '',
  );
}

/**
 * `LEGAL_ACCEPTANCE_REQUIRED`: the player has not stored the current required
 * documents (the platform's player documents, the app's own since ck-api v2.60.0,
 * and the age-of-majority attestation while the platform asks for it), so no
 * gameplay token is issued ({@link PortalAPI.mintAppToken},
 * {@link PortalAPI.createAuthorizationCode}, {@link PortalAPI.refresh}), and a
 * browser `auth.register` without the boxes is refused. A browser game sends the
 * player back through {@link PortalAPI.signIn}, where Studio's `/authorize` asks; a
 * native client shows its own clickwrap and calls `auth.recordPlayerConsents`.
 * `legalAcceptanceRequiredOf` reads which documents are missing. ck-api v2.35.0.
 */
export function isLegalAcceptanceRequiredError(error: unknown): boolean {
  const e = error as {
    code?: unknown;
    extensions?: { code?: unknown };
    graphQLErrors?: Array<{ extensions?: { code?: unknown } }>;
    graphqlErrors?: Array<{ extensions?: { code?: unknown } }>;
    message?: unknown;
  } | null;
  const codes = [
    e?.code,
    e?.extensions?.code,
    ...(e?.graphQLErrors ?? []).map((g) => g.extensions?.code),
    ...(e?.graphqlErrors ?? []).map((g) => g.extensions?.code),
  ];
  if (codes.includes('LEGAL_ACCEPTANCE_REQUIRED')) return true;
  // Not the organization's ORG_LEGAL_ACCEPTANCE_REQUIRED: no player clickwrap answers that.
  return /(^|[^A-Z_])LEGAL_ACCEPTANCE_REQUIRED/.test(
    typeof e?.message === 'string' ? e.message : '',
  );
}

/**
 * `EMAIL_CONFIRMATION_REQUIRED`: a password account made since 2026-11-11 has not
 * confirmed its email address, so no gameplay token is issued
 * ({@link PortalAPI.mintAppToken}, {@link PortalAPI.createAuthorizationCode},
 * {@link PortalAPI.refresh}). Retrying cannot succeed: ask the player to open the
 * emailed link, and offer `auth.resendConfirmationEmail(email)`. A browser game
 * never sees it, because Studio's hosted `/authorize` asks. Older accounts, managed
 * players, staff and dev or test accounts made with a provisioning token are not
 * asked. ck-api v2.65.0.
 */
export function isEmailConfirmationRequiredError(error: unknown): boolean {
  const e = error as {
    code?: unknown;
    extensions?: { code?: unknown };
    graphQLErrors?: Array<{ extensions?: { code?: unknown } }>;
    graphqlErrors?: Array<{ extensions?: { code?: unknown } }>;
    message?: unknown;
  } | null;
  const codes = [
    e?.code,
    e?.extensions?.code,
    ...(e?.graphQLErrors ?? []).map((g) => g.extensions?.code),
    ...(e?.graphqlErrors ?? []).map((g) => g.extensions?.code),
  ];
  if (codes.includes('EMAIL_CONFIRMATION_REQUIRED')) return true;
  return /EMAIL_CONFIRMATION_REQUIRED/.test(
    typeof e?.message === 'string' ? e.message : '',
  );
}

export class PortalAPI {
  constructor(
    private readonly api: GraphQLClient,
    private readonly session: SessionStore,
    private readonly pkceStore: PkceStore = new BrowserSessionPkceStore(),
    /**
     * The Crowdy Games shell bridge, when this page may be framed by one
     * (`createCrowdyClient` supplies it in a browser; `embeddedHost: false` opts out).
     * See `embedded-host.ts` for what changes when a shell answers.
     */
    private readonly embeddedHost: EmbeddedHost | null = null,
    /**
     * Told of each app token this client stores, before it is stored: the answer, and
     * whether a refresh made it. `createCrowdyClient` supplies it, to learn the app the
     * client plays and to use the address a refresh answers. What it throws is ignored: an
     * answer in hand is stored whatever the listener did.
     */
    private readonly onAppToken: ((answer: AppTokenResponse, refreshed: boolean) => void) | null = null,
  ) {}

  /** Store an app token this client was answered or given, telling the listener first. */
  private store(answer: AppTokenResponse, refreshed: boolean): void {
    try {
      this.onAppToken?.(answer, refreshed);
    } catch {
      // The token is stored whatever the listener did.
    }
    this.session.setToken(answer.token);
  }

  /** The shell framing this game, if one has said hello. Null when top-level or self-hosted. */
  embeddedHostInfo() {
    return this.embeddedHost?.current() ?? null;
  }

  /**
   * Native/direct mint: exchange the caller's identity session token for an
   * app-scoped gameplay token. Returns the token; it is NOT stored on this
   * client (build a per-game client with it). Free/open apps auto-grant access;
   * paid apps require an existing entitlement. Refused with
   * `LEGAL_ACCEPTANCE_REQUIRED` ({@link isLegalAcceptanceRequiredError}) until the
   * player's consents are stored (`auth.recordPlayerConsents`, ck-api v2.35.0).
   *
   * **The player gate (ck-api v2.60.0)** runs at every mint and refresh, in this
   * order: `TERRITORY_NOT_SUPPORTED` (`territoryNotSupportedOf`) for a country
   * Crowded Kingdoms does not serve; `AGE_REQUIRED` (`ageRequiredOf`) while the
   * player's age is unknown (`auth.recordPlayerAge`); `AGE_REQUIREMENT_NOT_MET`
   * (`ageRequirementNotMetOf`) under the app's, the country's or the platform's
   * youngest age; then the documents. A player under 18 is also refused
   * `SAFETY_LOG_REQUIRED` (`safetyLogRequiredOf`) in an app without the safety log,
   * then `SAFETY_MODERATOR_REQUIRED` (`safetyModeratorRequiredOf`, ck-api v2.61.0) in
   * one whose organization has appointed no safety moderator. None of them is fixed
   * by retrying, and no refusal names an age.
   *
   * Last, since ck-api v2.65.0, `EMAIL_CONFIRMATION_REQUIRED`
   * ({@link isEmailConfirmationRequiredError}) for a password account made since
   * 2026-11-11 that has not confirmed its email: show "check your inbox" and offer
   * `auth.resendConfirmationEmail`.
   */
  async mintAppToken(appId: string): Promise<AppTokenResponse> {
    const data = await this.api.request(MintAppTokenDocument, {
      input: { appId },
    });
    return data.mintAppToken;
  }

  /**
   * Overworld/identity side: mint a one-time authorization code for a target
   * app, bound to the destination game's PKCE challenge + redirect URI.
   * Requires the identity session token. Refused with `LEGAL_ACCEPTANCE_REQUIRED`
   * until the player's consents are stored (ck-api v2.35.0), and with the player
   * gate's other refusals, `EMAIL_CONFIRMATION_REQUIRED` among them
   * ({@link mintAppToken}).
   */
  async createAuthorizationCode(params: {
    appId: string;
    codeChallenge: string;
    codeChallengeMethod?: string;
    redirectUri: string;
  }): Promise<PortalAuthorizationCode> {
    const data = await this.api.request(
      CreatePortalAuthorizationCodeDocument,
      { input: params },
    );
    return data.createPortalAuthorizationCode;
  }

  /**
   * Destination-game side: exchange a one-time code (+ PKCE verifier) for an app
   * token and store it on this client's session so subsequent Game API calls are
   * authenticated. Public — no session token required.
   */
  async exchangeCode(
    code: string,
    codeVerifier?: string,
  ): Promise<AppTokenResponse> {
    const data = await this.api.request(ExchangePortalCodeDocument, {
      input: { code, codeVerifier },
    });
    this.store(data.exchangePortalCode, false);
    return data.exchangePortalCode;
  }

  /**
   * Same-app refresh: rotate the current app token for a fresh one (extended
   * TTL) and store it. Call before expiry to keep playing without bouncing
   * through the Overworld. Requires the current app token on this session.
   *
   * **A refresh whose answer never arrives is sent again** (18.42.0, Application
   * API v2.95.0). After a refresh the old token stays valid for one minute, or
   * until its own expiry if that is sooner, and a refresh sent again with the
   * old token in that minute answers the same new token. So when a refresh gets
   * no answer (a network failure, a timeout, or a gateway's 502, 503 or 504),
   * this method sends it again with the token it still holds, up to twice, 0.5
   * and 2 seconds apart, and then throws the last failure. A refusal is an
   * answer and is never sent again. If every send fails, the token on this
   * session is unchanged: you may call `refresh()` again yourself within the
   * minute and get the same new token. After the minute the old token is
   * refused and the player signs in again. Signing out with either token ends
   * both. An Application API older than v2.95.0 ends the old token at once, so
   * there a resend after a lost answer is refused. Every send of one refresh goes
   * to the endpoint the first send went to.
   *
   * **The client uses the address a refresh answers** (18.42.0, Application API
   * v2.95.1). A refresh is answered with the address of the instance that
   * answered it while that instance stays in service, so `applicationApiUrl`
   * differs from the endpoint in use only when the instance is about to be
   * removed, or when the call came through the shared origin. A client made by
   * `createCrowdyClient` then sends its next request to that address, and opens
   * its next realtime connection at `applicationApiWsUrl`. It closes nothing:
   * while a realtime connection is open or opening, requests and the connection
   * both stay where they are, and the instance's own word that it is draining
   * moves them together. An address the client could not reach in the last five
   * minutes is not followed, and neither is one that fails the rule for every
   * address a server names (`whyNotFollow`: the estate the client is on, the
   * same host when either is an IP address, and never from `https` to `http`).
   * `followRefreshAddress: false` in the client's configuration switches this
   * off.
   *
   * Refused with `LEGAL_ACCEPTANCE_REQUIRED` ({@link isLegalAcceptanceRequiredError})
   * when the player's stored consents are missing or a required document has a
   * new version (ck-api v2.35.0). Retrying cannot succeed: send a browser player
   * back through {@link signIn}, where `/authorize` asks for them. The player gate's
   * other refusals ({@link mintAppToken}) apply at a refresh too: a country the
   * platform stopped serving, or an app that raised its minimum age.
   */
  async refresh(currentServer?: CurrentServer): Promise<AppTokenResponse> {
    // NATIVE CLIENTS NAME THEIR SERVER. A Buddy drops datagrams for a token it was
    // never told about, and until ck-api v1.83.7 the only thing that told it was
    // `serverWithLeastClients` -- so every 30-minute refresh was a re-placement. With
    // `currentServer` the API installs the NEW token on that server and answers
    // `authorizedServer`; the caller keeps its socket when it is set and places again
    // when it is null. Browser clients (UDP proxy) omit it and nothing changes.
    //
    // SENT AGAIN WHEN NO ANSWER CAME. Until Application API v2.95.0 the old token ended the
    // moment the new one existed, so a refresh whose answer was lost could not be sent
    // again: the resend was refused, and the SDK sent every mutation once. From v2.95.0 the
    // old token lives one more minute and a refresh with it answers the same new token, so
    // a resend with the token still held is safe. Only for no answer at all (`gotNoAnswer`):
    // a refusal is the API's answer, and sending it again would only repeat it. Not sent
    // again if the session's token changed while it waited (a sign-out, another sign-in):
    // the resend would refresh a token this call was never about.
    //
    // EVERY SEND GOES TO ONE ADDRESS. The endpoint is read once, here, and each send names
    // it: a resend carries the token the first send carried, so it goes where the first
    // send went, whatever moved the client's endpoint meanwhile (a re-discovery, another
    // refresh's answer). The address this refresh's own answer names is used only once
    // that answer is in hand (`store`), for the requests after it.
    const held = this.session.getToken();
    const sentTo = this.api.getEndpoint();
    for (let resends = 0; ; resends += 1) {
      try {
        const data = currentServer
          ? await this.api.request(RefreshAppTokenOnServerDocument, { currentServer }, { endpoint: sentTo })
          : await this.api.request(RefreshAppTokenDocument, {}, { endpoint: sentTo });
        this.store(data.refreshAppToken, true);
        return data.refreshAppToken;
      } catch (error) {
        if (resends >= APP_TOKEN_REFRESH_RESEND_WAITS_MS.length || !gotNoAnswer(error)) throw error;
        const waitMs = APP_TOKEN_REFRESH_RESEND_WAITS_MS[resends];
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        if (this.session.getToken() !== held) throw error;
      }
    }
  }

  /**
   * A player pass for the app token this client holds (`playerPass`; 18.43.0, Application
   * API v2.96.0): for that token's player and app, expiring when the token does. For a game
   * server that was given a player's token without the answer the token came in. Every
   * call that answers an app token already answers a pass with it
   * ({@link AppTokenResponse.playerPass}), so a server that keeps those answers does not
   * need this. The server shows the pass on its hub connection with `ExecConnection.vouch`.
   *
   * **The bearer is the player's app token.** The SDK sends whatever token the client
   * holds and lets the Application API refuse another kind: a session token is refused
   * `APP_TOKEN_REQUIRED` (`appTokenRequiredOf`) and an org token `ORG_TOKEN_NOT_ALLOWED`.
   * An org token is what a pass is proof against, so it cannot ask for one. A player whose
   * access to the app has ended is refused with the reason, as at sign-in. Read-only: it
   * stores nothing on this client.
   */
  async playerPass(): Promise<PlayerPass> {
    const data = await this.api.request(PlayerPassDocument, {});
    return { pass: data.playerPass.pass, expiresAt: data.playerPass.expiresAt };
  }

  // ----- Org-managed players ---------------------------------------------------

  /**
   * Store an app token the player's organization minted for it, so this client plays with
   * it and {@link refresh} rotates it. For an org-managed player: the organization's server
   * calls `mintManagedPlayerToken` with its org token and sends the response to the
   * player's device, which passes it here. Returns the response unchanged; point the game
   * client at its `gameApiUrl` / `gameApiWsUrl` as after any mint.
   *
   * The token refreshes until the sign-in's lifetime (the organization's setting) ends;
   * after that `refresh()` is refused and the device gets a new token from its organization.
   * A refresh is also refused with `ORG_LEGAL_ACCEPTANCE_REQUIRED`
   * ({@link orgLegalAcceptanceRequiredOf}) while the organization has not accepted the
   * current Org-Managed Players Addendum; only an admin of the organization can fix that.
   * Since ck-api v2.60.0 the organization's server passes the player's `ageYears` and
   * `country` to the mint, and the mint and every refresh answer the player gate's refusals
   * ({@link mintAppToken}); a refresh only has the stored age bracket, so it is refused once
   * that bracket is wholly below the app's youngest age.
   *
   * Refuses an org token (`cko_…`). That is the organization's server credential: it signs
   * in any of the organization's players, so a device must never hold one.
   */
  adoptAppToken(response: AppTokenResponse): AppTokenResponse {
    const token: unknown = response?.token;
    if (typeof token !== 'string' || token.length === 0) {
      throw new TypeError('adoptAppToken: the response has no token');
    }
    if (token.startsWith(ORG_TOKEN_PREFIX)) {
      throw new TypeError(
        "adoptAppToken: that is an org token, your organization's server credential. Give the device the app token mintManagedPlayerToken returns, never the org token.",
      );
    }
    this.store(response, false);
    return response;
  }

  /**
   * Trade an assertion the player's organization signed for the player's app token, and
   * store it (as {@link adoptAppToken} does). For an org-managed player whose organization
   * registered a signing key: its sign-in service signs a short JWS for the player and the
   * device brings it here. Public: needs no session and no org token.
   *
   * Each assertion works once. A refusal is `ASSERTION_REJECTED`, with the failed check in
   * `extensions.reason` ({@link assertionRejectedOf}); resending the same assertion cannot
   * succeed, so ask the sign-in service for a new one. A valid assertion is refused with
   * `ORG_LEGAL_ACCEPTANCE_REQUIRED` ({@link orgLegalAcceptanceRequiredOf}) while the
   * organization has not accepted the current Org-Managed Players Addendum, and with the
   * player gate's refusals ({@link mintAppToken}) for the age and country it asserts: the
   * claims `ageYears` and `country` (`ManagedPlayerAssertionClaims`, ck-api v2.60.0), which
   * become required once the platform admits players under 18.
   */
  async exchangeManagedPlayerAssertion(params: {
    appId: string;
    assertion: string;
    /**
     * The ticket a refused try of this sign-in was handed (`signInQueueOf(error).ticket`;
     * 18.45.0, Application API v2.99.0). Leave it out on the first try. It is sent only
     * when you give one, so a sign-in without it asks what 18.44.1 asked. A value that is
     * no ticket (not a string of 1 to 512 characters) is left out.
     */
    queueTicket?: string;
    /** Ends the request: `waitInSignInLine` hands each try one (18.45.0). */
    signal?: AbortSignal;
  }): Promise<AppTokenResponse> {
    const data = await this.withTicket(params.queueTicket, (queueTicket) =>
      this.api.request(
        ExchangeManagedPlayerAssertionDocument,
        {
          input: {
            appId: params.appId,
            assertion: params.assertion,
            // Only with a ticket: an Application API before v2.99.0 refuses the field.
            ...(queueTicket ? { queueTicket } : {}),
          },
        },
        params.signal ? { signal: params.signal } : {},
      ),
    );
    this.store(data.exchangeManagedPlayerAssertion, false);
    return data.exchangeManagedPlayerAssertion;
  }

  // ----- Minecraft sign-in (Crowded Kingdoms' own apps) ------------------------

  /**
   * Start a Minecraft sign-in: a one-time server id for the app, good for two minutes. The
   * Minecraft client joins it through Mojang's session service as the account signed in to
   * the game (the request a client makes to join any online-mode server), then calls
   * {@link signInWithMinecraft}. Ask for it yourself, and never join a server id something
   * else hands you: whoever holds a joined server id can sign in as that account.
   *
   * Open only to Crowded Kingdoms' own apps: any other app is refused `FORBIDDEN`, and a
   * tier without Minecraft sign-in `FEATURE_DISABLED`. Public; rate-limited per address.
   * ck-api v2.60.0.
   */
  async minecraftChallenge(appId: string): Promise<MinecraftChallenge> {
    const data = await this.api.request(MinecraftChallengeDocument, { appId });
    return data.minecraftChallenge;
  }

  /**
   * Sign a Minecraft player in to one of Crowded Kingdoms' own apps, and store the app token
   * (as {@link adoptAppToken} does). The API asks Mojang whether `username` joined with the
   * challenge's `serverId` and admits the player only on a yes; the player is an org-managed
   * player of the app's organization, identified by its Minecraft account, and refreshes
   * with {@link refresh}. Public. ck-api v2.60.0.
   *
   * Refusals: `MINECRAFT_VERIFICATION_FAILED` (`minecraftVerificationFailedOf`, with the
   * reason: start again from {@link minecraftChallenge}), `MINECRAFT_VERIFICATION_UNAVAILABLE`
   * (`minecraftVerificationUnavailableOf`: Mojang did not answer; retry shortly), the player
   * gate's ({@link mintAppToken}), `LEGAL_ACCEPTANCE_REQUIRED` when `acceptedDocuments` misses
   * one (`legalAcceptanceRequiredOf` lists them), and `ORG_LEGAL_ACCEPTANCE_REQUIRED`.
   */
  async signInWithMinecraft(params: MinecraftSignInParams): Promise<AppTokenResponse> {
    const data = await this.withTicket(params.queueTicket, (queueTicket) => {
      const input: Omit<MinecraftSignInParams, 'signal'> = {
        appId: params.appId,
        username: params.username,
        serverId: params.serverId,
        birthDate: params.birthDate,
        country: params.country,
        acceptedDocuments: params.acceptedDocuments.map((doc) => ({
          documentId: doc.documentId,
          version: doc.version,
        })),
        ...(params.parentalConfirmation !== undefined
          ? { parentalConfirmation: params.parentalConfirmation }
          : {}),
        // Only with a ticket: an Application API before v2.99.0 refuses the field.
        ...(queueTicket ? { queueTicket } : {}),
      };
      return this.api.request(
        SignInWithMinecraftDocument,
        { input },
        params.signal ? { signal: params.signal } : {},
      );
    });
    this.store(data.signInWithMinecraft, false);
    return data.signInWithMinecraft;
  }

  /**
   * Where sign-ins stand in the sign-in line (`signInQueue`; 18.45.0, Application API
   * v2.99.0): for each ticket a refused sign-in was handed ({@link signInQueueOf}), how
   * many are ahead, the wait estimated now, and whether to try. It tries no sign-in, so it
   * costs the platform far less than one: a game server that holds many waiting players
   * reads all their places with one call a second, shows each player theirs, and sends the
   * sign-in only for those that are `ready`.
   *
   * The answer is in the order of `tickets`, one place for each. **`ready`: try the sign-in
   * now, with the ticket. `expired`: try it without the ticket.** An entry that cannot be a
   * ticket (not a string, empty, or longer than 512 characters) is answered as an expired
   * one without being sent, and the rest are sent in their order; a string the platform
   * does not know answers as an expired one too. While the line is switched off, every
   * ticket answers `ready`.
   *
   * The list is read once, when the call is made, so changing it while the call is away
   * changes nothing. The answer is checked: a list of another length, or an entry that is
   * not a place, is refused whole with a `CrowdyProtocolError`, because a caller pairs
   * places with players by position.
   *
   * It needs no credential: a ticket says nothing about who it is for. An address that
   * reads far more than once a second is refused `RATE_LIMITED` with
   * `extensions.retryAfterMs`.
   *
   * @param tickets - At most {@link SIGN_IN_QUEUE_MAX_TICKETS}. An empty list answers `[]`
   *   and sends nothing.
   * @throws RangeError for more than {@link SIGN_IN_QUEUE_MAX_TICKETS} tickets, before any
   *   request. The message names the count and no ticket.
   * @throws CrowdyProtocolError for an answer that is not one place for each ticket sent.
   *   The message names a position and a length, never a ticket.
   */
  async signInQueue(tickets: readonly string[]): Promise<SignInQueuePlace[]> {
    if (tickets.length > SIGN_IN_QUEUE_MAX_TICKETS) {
      throw new RangeError(
        `signInQueue reads at most ${SIGN_IN_QUEUE_MAX_TICKETS} tickets a call, and ${tickets.length} were given: ask in several calls`,
      );
    }
    // The list is read once, here: what is sent and what the answers are paired with is
    // this copy, whatever the caller does with its own list while the request is away.
    const asked = [...tickets] as unknown[];
    // An entry that is no ticket is answered here as an expired one, and is not sent: one
    // of them would have the Application API refuse the whole list.
    const sent: string[] = [];
    const sentAt: number[] = [];
    asked.forEach((ticket, index) => {
      if (isQueueTicket(ticket)) {
        sent.push(ticket);
        sentAt.push(index);
      }
    });
    const places: SignInQueuePlace[] = asked.map(() => ({
      place: 0,
      estimatedWaitMs: 0,
      ready: false,
      expired: true,
    }));
    if (sent.length === 0) return places;
    const data = await this.api.request(SignInQueueDocument, { tickets: sent });
    const answered: unknown = data?.signInQueue;
    // The caller pairs answers with players by position, so a list of another length, or
    // an entry that is not a place, is refused whole.
    if (!Array.isArray(answered) || answered.length !== sent.length) {
      throw new CrowdyProtocolError({
        message: `signInQueue was asked about ${sent.length} tickets and was answered ${
          Array.isArray(answered) ? `${answered.length} places` : 'no list'
        }: no place is used`,
      });
    }
    answered.forEach((entry: unknown, position) => {
      const place = signInQueuePlaceOf(entry);
      if (!place) {
        throw new CrowdyProtocolError({
          message: `signInQueue's answer ${position} of ${sent.length} (the ticket at index ${sentAt[position]}, ${sent[position].length} characters) is not a place: no place is used`,
        });
      }
      places[sentAt[position]] = place;
    });
    return places;
  }

  /**
   * One sign-in, sent with its ticket when it has one. An Application API before v2.99.0
   * has no `queueTicket` field and refuses the request at validation, in a text that
   * repeats the request's input, the assertion or the joined server id included. That
   * refusal is dropped, never thrown or logged, and the sign-in is sent once more without
   * the ticket: it is then the request 18.44.1 sent.
   */
  private async withTicket<T>(
    given: unknown,
    send: (queueTicket: string | undefined) => Promise<T>,
  ): Promise<T> {
    const queueTicket = isQueueTicket(given) ? given : undefined;
    if (queueTicket === undefined) return send(undefined);
    let refusedTheField = false;
    try {
      return await send(queueTicket);
    } catch (error) {
      // Decided here, and the error is let go of here: nothing holds its text afterwards.
      refusedTheField = queueTicketFieldRefused(error);
      if (!refusedTheField) throw error;
    }
    return send(undefined);
  }

  // ----- Consent + connected apps ------------------------------------------

  /** Whether portaling into an app needs a consent prompt (Overworld side). */
  async getConsent(appId: string): Promise<PortalConsentState> {
    const data = await this.api.request(PortalConsentDocument, { appId });
    return data.portalConsent;
  }

  /** Record the user's consent for an app (call from the consent screen). */
  async authorizeApp(
    appId: string,
    scopes?: string[],
  ): Promise<AppAuthorizationGrant> {
    const data = await this.api.request(AuthorizeAppDocument, {
      input: { appId, scopes },
    });
    return data.authorizeApp;
  }

  /** Revoke a prior authorization; also revokes the user's live tokens for it. */
  async revokeAppAuthorization(appId: string): Promise<boolean> {
    const data = await this.api.request(RevokeAppAuthorizationDocument, {
      appId,
    });
    return data.revokeAppAuthorization;
  }

  /** The user's active app authorizations ("connected apps"). */
  async myAuthorizedApps(): Promise<AppAuthorizationGrant[]> {
    const data = await this.api.request(MyAuthorizedAppsDocument);
    return data.myAuthorizedApps;
  }

  /** Register/update an app's portal client settings (requires manage_apps). */
  async setAppClientSettings(input: {
    appId: string;
    redirectUris?: string[];
    clientType?: string;
    launchUrl?: string;
  }): Promise<PortalConsentState> {
    const data = await this.api.request(SetAppClientSettingsDocument, {
      input,
    });
    return data.setAppClientSettings;
  }

  // ----- Hosted sign-in (the browser game's whole flow, two calls) -----------

  /**
   * Send the player to Studio's hosted sign-in and come back with an app token.
   *
   * ```ts
   * // on the "Sign in with Crowded Kingdoms" button:
   * await client.portal.signIn({ appId, redirectUri: `${location.origin}/auth/callback` });
   *
   * // on /auth/callback (or unconditionally on boot -- it is a no-op without ?code=):
   * const entered = await client.portal.handleSignInCallback();
   * if (entered) start(entered); // client now holds an app-scoped token
   * ```
   *
   * This is `beginEntry()` with the hosted page defaulted to the tier's Studio
   * and the navigation done for you. It is the ONLY sign-in a browser game on
   * its own domain can use: `client.auth.login` and friends are refused from a
   * non-first-party origin with `HOSTED_SIGN_IN_REQUIRED`. Resolves to the URL
   * navigated to (useful when `navigate: false`).
   */
  async signIn(params: SignInParams): Promise<string> {
    // EMBEDDED IN THE CROWDY GAMES SHELL? Ask (bounded) before deciding where the code
    // returns and who navigates. A game that is top-level, self-hosted, or framed by a
    // page that is not a shell gets a null here and the flow below is exactly what it
    // was. See embedded-host.ts.
    const host =
      params.embedded === false ? null : await this.embeddedHost?.hello() ?? null;
    const authorizeUrl =
      params.authorizeUrl ??
      (host ? `${host.authorizeOrigin}/authorize` : defaultHostedSignInUrl(this.api.getEndpoint()));
    const url = await this.beginEntry({
      appId: params.appId,
      authorizeUrl,
      // The shell's page is the registered return leg; the iframe's own URL is not.
      redirectUri: host ? host.returnUrl : params.redirectUri,
      state: params.state,
    });
    if (params.navigate === false) return url;
    if (host) {
      this.embeddedHost!.navigate(url);
      return url;
    }
    const loc = (globalThis as { location?: { assign?: (u: string) => void } })
      .location;
    if (typeof loc?.assign === 'function') {
      loc.assign(url);
    }
    return url;
  }

  /**
   * The return leg of {@link signIn}: exchange the `?code=` Studio sent back
   * for an app-scoped token and store it on this client. Returns null when the
   * URL carries no code, so it is safe to call on every boot. In a browser it
   * also strips `code` and `state` from the address bar, so a reload does not
   * try to spend a code that has already been used (a replay is refused).
   */
  async handleSignInCallback(
    search?: string,
  ): Promise<AppTokenResponse | null> {
    const result = await this.completeEntry(search);
    if (result && search === undefined) stripCodeFromLocation();
    return result;
  }

  // ----- Browser PKCE redirect helpers -------------------------------------

  /**
   * Destination-game side, step 1: generate a PKCE pair, persist the verifier,
   * and return the hosted sign-in URL to navigate to. The caller does
   * `window.location.assign(url)`. Prefer {@link signIn}, which does both.
   */
  async beginEntry(params: BeginEntryParams): Promise<string> {
    const state = params.state ?? generateState();
    const pkce = await generatePkcePair();
    await this.pkceStore.set(state, pkce.verifier);
    const url = new URL(params.authorizeUrl);
    url.searchParams.set('app_id', params.appId);
    url.searchParams.set('code_challenge', pkce.challenge);
    url.searchParams.set('code_challenge_method', pkce.method);
    url.searchParams.set('redirect_uri', params.redirectUri);
    url.searchParams.set('state', state);
    return url.toString();
  }

  /**
   * Studio (identity) side: handle an incoming `/authorize` request. Reads the
   * game's params from the URL, mints a code with the session token, and returns
   * the URL to redirect the player back to (carrying `code` + `state`). Studio's
   * own `/authorize` page is the production caller; a self-hosted identity page
   * may use it too.
   */
  async handleAuthorizeRequest(
    search?: string,
    options?: { grantConsent?: boolean; scopes?: string[] },
  ): Promise<string> {
    const params = new URLSearchParams(search ?? defaultSearch());
    const appId = params.get('app_id');
    const codeChallenge = params.get('code_challenge');
    const redirectUri = params.get('redirect_uri');
    const state = params.get('state') ?? '';
    const codeChallengeMethod =
      params.get('code_challenge_method') ?? 'S256';
    if (!appId || !codeChallenge || !redirectUri) {
      throw new Error(
        'authorize request missing app_id, code_challenge, or redirect_uri',
      );
    }
    // Consent gate: trusted apps + already-granted apps proceed silently. For an
    // untrusted, not-yet-granted app, either record consent (when the user
    // approved on the consent screen) or signal the caller to show one.
    const consent = await this.getConsent(appId);
    if (consent.consentRequired) {
      if (options?.grantConsent) {
        await this.authorizeApp(appId, options.scopes);
      } else {
        throw new PortalConsentRequiredError(appId, consent.appName);
      }
    }
    const result = await this.createAuthorizationCode({
      appId,
      codeChallenge,
      codeChallengeMethod,
      redirectUri,
    });
    const back = new URL(result.redirectUri);
    back.searchParams.set('code', result.code);
    if (state) back.searchParams.set('state', state);
    return back.toString();
  }

  /**
   * Destination-game side, step 3: read `code` + `state` from the callback URL,
   * load the stored verifier, exchange for an app token, and store it. Returns
   * null when there is no `code` param (so it's safe to call unconditionally on
   * boot).
   */
  async completeEntry(search?: string): Promise<AppTokenResponse | null> {
    const params = new URLSearchParams(search ?? defaultSearch());
    // GitHub App install/OAuth also uses `code` + `state`. Those must not be
    // exchanged as Overworld portal codes — that overwrites the play token.
    if (
      params.has('github') ||
      params.has('installation_id') ||
      params.has('setup_action')
    ) {
      return null;
    }
    const code = params.get('code');
    if (!code) return null;
    const state = params.get('state') ?? '';
    const verifier = (await this.pkceStore.get(state)) ?? undefined;
    const token = await this.exchangeCode(code, verifier);
    if (state) await this.pkceStore.remove(state);
    return token;
  }
}

function defaultSearch(): string {
  const loc = (globalThis as { location?: { search?: string } }).location;
  return loc?.search ?? '';
}

/** Remove `code` and `state` from the address bar without a navigation. */
function stripCodeFromLocation(): void {
  const g = globalThis as {
    location?: { href?: string };
    history?: { replaceState?: (a: unknown, b: string, c: string) => void };
  };
  if (!g.location?.href || typeof g.history?.replaceState !== 'function') return;
  try {
    const url = new URL(g.location.href);
    if (!url.searchParams.has('code')) return;
    url.searchParams.delete('code');
    url.searchParams.delete('state');
    g.history.replaceState(null, '', url.toString());
  } catch {
    // Not a parseable location (tests, exotic embeds): nothing to strip.
  }
}
