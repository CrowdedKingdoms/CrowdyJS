import type { GraphQLClient } from '../client.js';
import {
  CloseFleetSessionDocument,
  FleetPlayerReadDocument,
  FleetSessionsDocument,
  OpenFleetSessionDocument,
  PlayerChangesDocument,
  RefreshFleetSessionDocument,
  type CloseFleetSessionInput,
  type FleetPlayerReadQuery,
  type FleetSessionFieldsFragment,
  type FleetSessionsQuery,
  type PlayerChangesQuery,
  type RefreshFleetSessionInput,
} from '../generated/graphql.js';
import { assertOrganizationServer, assertOrganizationServerForOrgToken } from '../server-only.js';

/**
 * A fleet session as the Application API answers it (`openFleetSession` and
 * `refreshFleetSession`): the session's `token` (64 characters, the key the game server signs
 * the session's realtime messages with), its `gameTokenId`, the `appId`, `expiresAt` (24 hours
 * after it was opened or last refreshed), `maxPlayers` (how many players it may carry at once)
 * and the realtime `server` to connect to (`ip4`, `ip6`, `clientPort`).
 *
 * **Keep the token on the server.** It signs for every player the session carries. It never
 * goes into a browser page or a game client, and the Application API does not accept it as a
 * bearer.
 */
export type FleetSessionAnswer = FleetSessionFieldsFragment;

/**
 * One of an organization's open fleet sessions, as {@link FleetSessionsAPI.list} answers it:
 * the session's `gameTokenId` (what {@link FleetSessionsAPI.close} names it by), its `appId`,
 * `orgTokenId` (the id of the org token that opened it, never the token), `maxPlayers`,
 * `openedAt`, `refreshedAt` (when it was opened or last refreshed) and `expiresAt` (24 hours
 * after `refreshedAt`). It carries no token: a session's token is given once, to the game
 * server that opened it.
 */
export type FleetSessionListing = FleetSessionsQuery['fleetSessions'][number];

/** The most player ids one {@link FleetSessionsAPI.playerChanges} call names. */
export const PLAYER_CHANGES_MAX_USER_IDS = 1_000;

/**
 * What {@link FleetSessionsAPI.playerChanges} answers: `asOf`, the time to pass as `since`
 * in the next call, and `players`, one entry for each player named that has a time to
 * answer, in order of `userId`.
 */
export type PlayerChanges = PlayerChangesQuery['playerChanges'];

/**
 * One player's entry in {@link PlayerChanges}: the `userId` and when each thing a game
 * server keeps about the player last changed in the app. A time is null until that thing
 * first changes.
 *
 * | Time | What changed | Read it again with |
 * |---|---|---|
 * | `groupsChangedAt` | The player's teams and channels: memberships, bans, roles, and the teams and channels themselves | `myTeams`, `myChannels` |
 * | `contactsChangedAt` | The player's contacts and blocks | `myContacts`, `myBlocks` |
 * | `commChangedAt` | The player's communication settings | `myCommSettings` |
 * | `appStateChangedAt` | The player's app state | `userAppState` |
 *
 * {@link FleetSessionsAPI.readPlayer} sends those reads as one request.
 */
export type PlayerChange = PlayerChanges['players'][number];

/**
 * Which of a player's things {@link FleetSessionsAPI.readPlayer} reads. The names are the
 * ones a `playerChanged` notice of `FleetSession` uses, so a notice's `what` can be passed
 * as it is: `groups` (teams and channels), `contacts` (contacts and blocks), `comm`
 * (communication settings) and `appState`. Only a key that is `true` is read.
 */
export interface FleetPlayerReadSelection {
  groups?: boolean;
  contacts?: boolean;
  comm?: boolean;
  appState?: boolean;
}

type PlayerReadFields = FleetPlayerReadQuery;

/**
 * What {@link FleetSessionsAPI.readPlayer} read for one player, in one request. A key is
 * present only for what was asked for: `teams` and `channels` (`groups`), `contacts` and
 * `blocks` (`contacts`), `commSettings` (`comm`), and `appState` (`appState`; null when the
 * player has none in the app).
 */
export interface FleetPlayerRead {
  /** `myTeams`: the player's teams in the app, with roles and permissions. */
  teams?: NonNullable<PlayerReadFields['myTeams']>;
  /** `myChannels`: the player's channels in the app, with roles and permissions. */
  channels?: NonNullable<PlayerReadFields['myChannels']>;
  /** `myContacts`: the player's accepted contacts in the app. */
  contacts?: NonNullable<PlayerReadFields['myContacts']>;
  /** `myBlocks`: the players the player blocked in the app. */
  blocks?: NonNullable<PlayerReadFields['myBlocks']>;
  /** `myCommSettings`: the player's voice and video settings in the app. */
  commSettings?: NonNullable<PlayerReadFields['myCommSettings']>;
  /** `userAppState`: the player's state in the app, or null when there is none. */
  appState?: NonNullable<PlayerReadFields['userAppState']> | null;
}

/**
 * What was given where a token belongs, described and never shown: the value would
 * otherwise be in the error's message, and messages are logged.
 */
function notAToken(token: unknown): string {
  if (typeof token === 'string') return 'an empty string';
  return token === null ? 'null' : `a value of type ${typeof token}`;
}

/**
 * Fleet sessions for an organization's own game servers, exposed as `client.fleetSessions`
 * (and `client.admin.fleetSessions`). Application API v2.89.0; {@link FleetSessionsAPI.list}
 * and an admin's {@link FleetSessionsAPI.close} need v2.95.0, and
 * {@link FleetSessionsAPI.playerChanges} v2.97.0.
 *
 * A fleet session is one realtime session a game server opens for itself, in which it
 * carries the players who are on it. A player still signs in once, when they join the game
 * (`mintManagedPlayerToken`). A player who moves to another of the organization's servers is
 * carried by that server, with no call to the Application API. These calls open a session,
 * keep it, end it and list the open ones; `FleetSession` from
 * `@crowdedkingdoms/crowdyjs/fleet` is the realtime session itself.
 *
 * **A game server calls with the organization's org token, on a server the organization
 * runs.** Build a client for the server and give it the org token (`cko_…`, scope
 * `fleet:session`) with `client.setToken(orgToken)`, without a `tokenStore`. An org token and
 * a fleet token never go into a browser page or a game client: the API refuses a request
 * that carries an `Origin` header, and these methods refuse before any request is made
 * unless the runtime is a server's (Node, Bun, Deno, or a server-side worker; a page and a
 * page's worker are refused). {@link FleetSessionsAPI.open} and
 * {@link FleetSessionsAPI.refresh} take an org token and nothing else.
 *
 * **An admin of the organization lists its sessions and ends any of them.**
 * {@link FleetSessionsAPI.list} and {@link FleetSessionsAPI.close} also take the session of
 * an organization admin who holds `manage_players`. A session is what a page holds, so with
 * a session as the bearer these two run in a page as well.
 *
 * **The org token that opened a session is the one that keeps it and ends it.** Another org
 * token of the same organization gets `NOT_FOUND` from {@link FleetSessionsAPI.refresh} and
 * `false` from {@link FleetSessionsAPI.close}. Revoking an org token ends every fleet session
 * and every hub connection it opened. A session that is neither refreshed nor closed ends at
 * its `expiresAt`, 24 hours after it was opened or last refreshed.
 *
 * **A game server that is killed leaves its session open.** The session counts toward the
 * organization's sessions until it expires. {@link FleetSessionsAPI.list} shows it: a
 * session whose `refreshedAt` is older than your servers' refresh interval belongs to a
 * server that has gone. An admin's {@link FleetSessionsAPI.close} ends it.
 * `managedPlayers.settings(orgId)` reports how many sessions are open (`fleetSessionsOpen`)
 * beside how many the organization may hold (`maxFleetSessions`).
 *
 * Refusals arrive as `CrowdyGraphQLError`; branch on `extensions.code` with the readers:
 *
 * | Code | Meaning | Reader |
 * |---|---|---|
 * | `ORG_TOKEN_REQUIRED` | The bearer is not an org token | `orgTokenRequiredOf` |
 * | `ORG_TOKEN_NOT_ALLOWED` | The request came from a browser (it carried an `Origin` header) | `error.code` |
 * | `FLEET_SESSION_LIMIT` | `open`: the organization holds as many sessions as it may (`managedPlayers.settings` reports `maxFleetSessions` and `fleetSessionsOpen`) | `fleetSessionLimitOf` |
 * | `NOT_FOUND` | `refresh`: the session expired, was closed, or was opened with another org token | `fleetSessionNotFoundOf` |
 * | `PLATFORM_BUSY` | The platform could not start the call in time; wait `retryAfterMs`, then call again | `platformBusyOf` |
 * | `ORG_LEGAL_ACCEPTANCE_REQUIRED` | An admin has not accepted the current Org-Managed Players Addendum | `orgLegalAcceptanceRequiredOf` |
 * | `FORBIDDEN` | Fleet sessions are not switched on for the organization, or the org token lacks the `fleet:session` scope. `list` and `close` with a session: the user does not hold `manage_players` in the organization. `list`: the app is not one of the organization's | `error.code` |
 * | `SCOPE_MISSING` | The app is not in the org token's app list. `list`: the org token belongs to another organization | `error.code` |
 * | `FEATURE_DISABLED` | The tier does not serve org-managed players | `error.code` |
 */
/** `refreshFleetSession`'s `currentServer`: one address and the port. */
export type FleetCurrentServer = { ip4: string; clientPort: number } | { ip6: string; clientPort: number };

/**
 * The `currentServer` that names a realtime server: its `ip4` when it has one, its `ip6`
 * otherwise, and its `clientPort`. A fleet session connects to a server the same way, so this
 * names the address the session connected to. Give it a session answer's `server` as it is:
 * the Application API takes exactly one address (v2.90.0; an earlier one takes `ip4` only),
 * and refuses the server's other fields.
 * @throws {RangeError} for a server with no `ip4` and no `ip6`.
 */
export function fleetCurrentServer(server: {
  ip4?: string | null;
  ip6?: string | null;
  clientPort: number;
}): FleetCurrentServer {
  if (server.ip4) return { ip4: server.ip4, clientPort: server.clientPort };
  if (server.ip6) return { ip6: server.ip6, clientPort: server.clientPort };
  throw new RangeError('currentServer names no ip4 and no ip6 address');
}

export class FleetSessionsAPI {
  /**
   * @param graphql - The client's transport. `list` and `close` ask it which token its
   *   requests carry (`GraphQLClient.bearer()`), to tell an org token (a server's) from an
   *   admin's session (which a page may hold). The token is read from the transport that
   *   sends the request, so the check cannot be given another answer. A transport that
   *   cannot say runs both calls only on a server.
   */
  constructor(private readonly graphql: GraphQLClient) {}

  /** The token the transport's next request carries; `undefined` when it cannot say. */
  private bearer(): string | null | undefined {
    const read = (this.graphql as { bearer?: unknown }).bearer;
    if (typeof read !== 'function') return undefined;
    const token: unknown = read.call(this.graphql);
    return typeof token === 'string' || token === null ? token : undefined;
  }

  /**
   * Open a fleet session in one of the organization's apps (`openFleetSession`), when the
   * game server starts. Open one session for each game server. The answer carries the
   * session's token, its `gameTokenId`, when it expires (24 hours away), how many players it
   * may carry at once and the realtime server to connect to; give it to `FleetSession`.
   */
  async open(appId: string): Promise<FleetSessionAnswer> {
    assertOrganizationServer('fleetSessions.open');
    const data = await this.graphql.request(OpenFleetSessionDocument, { input: { appId } });
    return data.openFleetSession;
  }

  /**
   * Keep a fleet session (`refreshFleetSession`): the same token and `gameTokenId`, with
   * `expiresAt` moved to 24 hours from now. Call it with the org token that opened the
   * session, before `expiresAt`. `FleetSession.refreshDue()` says when, and
   * `FleetSession.refreshInput()` builds this input.
   *
   * Name the realtime server the session is connected to (`currentServer`: the `ip4` or the
   * `ip6` it connected to, and the `clientPort`) and the session stays there while that server
   * still serves the app. Leave it out, or name one that no longer serves, and the answer's
   * `server` is another one to connect to: do that after a realtime server told the session to
   * move. A `currentServer` with both addresses (a session answer's `server` as it is) is sent
   * with one of them, `ip4` when there is one ({@link fleetCurrentServer}). Naming an `ip6`
   * needs Application API v2.90.0.
   *
   * @throws {CrowdyGraphQLError} `NOT_FOUND` for a session that expired, was closed, or was
   *   opened with another org token (`fleetSessionNotFoundOf`): open a new one.
   */
  async refresh(input: RefreshFleetSessionInput): Promise<FleetSessionAnswer> {
    assertOrganizationServer('fleetSessions.refresh');
    const { currentServer, ...rest } = input;
    const data = await this.graphql.request(RefreshFleetSessionDocument, {
      input: currentServer ? { ...rest, currentServer: fleetCurrentServer(currentServer) } : rest,
    });
    return data.refreshFleetSession;
  }

  /**
   * End a fleet session now (`closeFleetSession`). The players it carries are released
   * (their actors leave, as when a player's own session ends) and it no longer counts toward
   * the organization's sessions. Resolves `true` when a session was ended and `false` when
   * there was none by that id. Two callers:
   *
   * - **A game server, when it stops,** with the org token that opened the session. It ends
   *   its own session. For a session another org token opened the answer is `false`.
   * - **An admin of the organization** (18.42.0, Application API v2.95.0), with a session
   *   that holds `manage_players`. It ends any session of the organization in that app,
   *   whichever org token opened it. That is how a session a killed server left open is
   *   ended: find it with {@link list}. With a session as the bearer the call also runs in a
   *   page.
   *
   * Revoking an org token still ends every session that token opened.
   */
  async close(input: CloseFleetSessionInput): Promise<boolean> {
    assertOrganizationServerForOrgToken('fleetSessions.close', this.bearer());
    const data = await this.graphql.request(CloseFleetSessionDocument, { input });
    return data.closeFleetSession;
  }

  /**
   * The organization's open fleet sessions (`fleetSessions`; 18.42.0, Application API
   * v2.95.0), oldest first within an app. Each has its `gameTokenId`, its `appId`, the id of
   * the org token that opened it, `maxPlayers`, `openedAt`, `refreshedAt` and `expiresAt`.
   * No answer carries a session's token.
   *
   * Use it to find the sessions that stopped servers left open. A game server refreshes its
   * session about every 12 hours (`FleetSession.refreshDue()`), so a session whose
   * `refreshedAt` is older than your servers' refresh interval belongs to a server that has
   * gone. End it with {@link close}. The list does not say whether a server is connected to
   * a session right now.
   *
   * Two callers: an org token with scope `fleet:session`, for its own organization (its app
   * list, if it has one, limits what it sees), or an admin of the organization with a session
   * that holds `manage_players`. With a session as the bearer the call also runs in a page.
   *
   * @param orgId - The organization (BigInt as a decimal string). With an org token, the
   *   token's own.
   * @param options - `appId`: only the sessions in this app, one of the organization's.
   *   Left out: every app of the organization.
   * @throws {CrowdyGraphQLError} `SCOPE_MISSING` (the org token belongs to another
   *   organization, or the app is not in its app list) or `FORBIDDEN` (the user does not
   *   hold `manage_players`, the org token lacks `fleet:session`, or the app is not one of
   *   the organization's).
   */
  async list(orgId: string, options: { appId?: string } = {}): Promise<FleetSessionListing[]> {
    assertOrganizationServerForOrgToken('fleetSessions.list', this.bearer());
    const data = await this.graphql.request(
      FleetSessionsDocument,
      options.appId == null ? { orgId } : { orgId, appId: options.appId },
    );
    return data.fleetSessions;
  }

  /**
   * When the things a game server keeps about its players last changed (`playerChanges`;
   * 18.44.0, Application API v2.97.0): for up to {@link PLAYER_CHANGES_MAX_USER_IDS} players
   * of one app, when each player's teams and channels, contacts and blocks, communication
   * settings and app state last changed ({@link PlayerChange}).
   *
   * **Call it every few seconds for the players the server carries, with `since` set to the
   * last answer's `asOf`.** When one of a player's times differs from the one you hold,
   * read that thing again with the player's app token ({@link readPlayer} sends the reads
   * as one request). Without `since` the answer is every named player that has a time:
   * that is how a server starts, and a full check to run now and then.
   *
   * - **A player who is missing from the answer is one to keep as you have them:** nothing
   *   changed since `since`, nothing has changed for the player in this app yet, or the id
   *   is not a player of this app.
   * - **A change can be answered more than once.** `asOf` is 30 seconds behind the read, so
   *   that a change being saved during one call is in the next. Compare each time with the
   *   one you hold, and read again only when it differs.
   * - **The times are the database's clock.** Compare them with each other and with
   *   `since`, never with your own clock.
   *
   * With `FleetSession` on realtime servers v0.52.0, a `playerChanged` notice says the same
   * a moment after the change. A notice can be lost, so this call is the backstop behind
   * it, and the one way to hear of a change on an older realtime server.
   *
   * Two callers: a game server, with an org token that holds the scope `fleet:session` and
   * whose organization owns the app, or an admin of that organization with a session that
   * holds `manage_players`. With a session as the bearer the call also runs in a page.
   *
   * @param input - `appId` (one of the organization's apps), `userIds` (the players' user
   *   ids as decimal strings, `FleetCarryResult.userId`; a repeated id is asked about once)
   *   and an optional `since` (ISO 8601: the last answer's `asOf`).
   * @throws {RangeError} before any request, for more than
   *   {@link PLAYER_CHANGES_MAX_USER_IDS} ids. The message names the count and no id.
   * @throws {CrowdyGraphQLError} `FORBIDDEN` (the org token lacks `fleet:session`, or the
   *   user does not hold `manage_players`) or `SCOPE_MISSING` (the app is not the token's
   *   organization's, or is outside the token's app list).
   * @throws {CrowdyHttpError} status 400 from an Application API before v2.97.0, which has
   *   no such field: keep your periodic re-read of each player there.
   */
  async playerChanges(input: { appId: string; userIds: readonly string[]; since?: string | null }): Promise<PlayerChanges> {
    assertOrganizationServerForOrgToken('fleetSessions.playerChanges', this.bearer());
    const userIds = [...input.userIds];
    if (userIds.length > PLAYER_CHANGES_MAX_USER_IDS) {
      throw new RangeError(
        `fleetSessions.playerChanges names at most ${PLAYER_CHANGES_MAX_USER_IDS} players a call, and was given ${userIds.length}`,
      );
    }
    const data = await this.graphql.request(
      PlayerChangesDocument,
      input.since == null ? { appId: input.appId, userIds } : { appId: input.appId, userIds, since: input.since },
    );
    return data.playerChanges;
  }

  /**
   * Read what a game server keeps about one player, as ONE request sent with that player's
   * app token (18.44.0): the player's teams and channels (`myTeams`, `myChannels`), contacts
   * and blocks (`myContacts`, `myBlocks`) and app state (`userAppState`), and on request
   * the communication settings (`myCommSettings`). They are fields of one query, so one
   * HTTP request carries them all. It needs no newer Application API than the single reads.
   *
   * Use it when a player joins, when {@link playerChanges} answers a time that differs from
   * the one you hold, and on a `playerChanged` notice of `FleetSession`. Pass `what` to read
   * only what changed; a notice's `what` can be passed as it is.
   *
   * **The request carries the player's token and not the client's own.** The client keeps
   * its own bearer (the org token, on a game server), and nothing is stored. The player's
   * token is the one `mintManagedPlayerToken` or `refreshAppToken` answered for this app.
   * The Application API refuses any other kind of token for these reads.
   *
   * @param input - `appId`; `token`, the player's app token; and `what`, which things to
   *   read ({@link FleetPlayerReadSelection}). Left out: teams and channels, contacts and
   *   blocks, and app state. The communication settings are read only with `comm: true`.
   * @param options - `signal`: abort the request from your own `AbortController`.
   * @returns A {@link FleetPlayerRead} with a key for each thing read.
   * @throws {RangeError} before any request, for a token that is not a non-empty string
   *   (the message says what kind of value it was, never the value) and for a `what` that
   *   selects nothing.
   * @throws {CrowdyGraphQLError} as the single reads: `UNAUTHENTICATED` for a token that
   *   expired or was revoked, `FORBIDDEN` for a player without access to the app.
   */
  async readPlayer(
    input: { appId: string; token: string; what?: FleetPlayerReadSelection | null },
    options: { signal?: AbortSignal } = {},
  ): Promise<FleetPlayerRead> {
    const { token } = input;
    if (typeof token !== 'string' || token.length === 0) {
      throw new RangeError(`fleetSessions.readPlayer takes the player's app token, and was given ${notAToken(token)}`);
    }
    const what = input.what ?? { groups: true, contacts: true, appState: true };
    const groups = what.groups === true;
    const contacts = what.contacts === true;
    const comm = what.comm === true;
    const appState = what.appState === true;
    if (!groups && !contacts && !comm && !appState) {
      throw new RangeError('fleetSessions.readPlayer was asked to read nothing: set groups, contacts, comm or appState');
    }
    const data = await this.graphql.request(
      FleetPlayerReadDocument,
      { appId: input.appId, groups, contacts, comm, appState },
      { bearer: token, ...(options.signal ? { signal: options.signal } : {}) },
    );
    const read: FleetPlayerRead = {};
    if (groups) {
      read.teams = data.myTeams ?? [];
      read.channels = data.myChannels ?? [];
    }
    if (contacts) {
      read.contacts = data.myContacts ?? [];
      read.blocks = data.myBlocks ?? [];
    }
    if (comm && data.myCommSettings) read.commSettings = data.myCommSettings;
    if (appState) read.appState = data.userAppState ?? null;
    return read;
  }
}
