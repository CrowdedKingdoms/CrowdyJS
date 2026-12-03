import type { GraphQLClient } from '../client.js';
import {
  AppGraphqlOperationsDocument,
  AppUsageSummaryDocument,
  OrgTokenOperationsDocument,
  PlayerPulseDocument,
  type AppGraphqlOperationsQuery,
  type AppUsageSummaryQuery,
  type OrgTokenOperationsQuery,
  type PlayerPulseQuery,
} from '../generated/graphql.js';

/**
 * What an organization's servers called with its org tokens in a window, by operation
 * ({@link UsageAPI.orgTokenOperations}): the window answered (`from`, `to`), `rows`, and
 * `truncated`, true when there were more rows than one answer carries (ask for a shorter
 * window).
 */
export type OrgTokenOperations = OrgTokenOperationsQuery['orgTokenOperations'];

/**
 * One row of {@link OrgTokenOperations}: `operationName` (the root field called:
 * `mintManagedPlayerToken`, `openFleetSession`, `refreshFleetSession`,
 * `execConnectAsServer`, `fleetSessions`, and so on), `minute` (with
 * `perMinute`, the start of the minute the row counts; otherwise null), `calls` (calls
 * answered, with a result or an error) and `errors` (of those, the calls answered with an
 * error). `calls` and `errors` are decimal strings.
 */
export type OrgTokenOperationRow = OrgTokenOperations['rows'][number];

/** What {@link UsageAPI.orgTokenOperations} takes beside the organization. */
export interface OrgTokenOperationsOptions {
  /** Start of the window: an ISO 8601 time, or a duration back from now such as `15m` or `1h`. */
  from: string;
  /** End of the window, exclusive (ISO 8601). Left out: now. */
  to?: string | null;
  /** Only the calls made with this org token, one of the organization's, revoked or not. */
  orgTokenId?: string | null;
  /** Only the calls that name this app, one of the organization's. */
  appId?: string | null;
  /** True for a row for each operation in each minute. The window is then at most 24 hours. */
  perMinute?: boolean | null;
}

/**
 * Replication + GraphQL usage reporting — exposed as `client.usage` (and
 * grouped under `client.admin`).
 *
 * All operations are read-only observability and require the `view_usage` org
 * permission. `since` args are ISO-8601 `DateTime` strings; byte/message
 * counters are returned as string counters because they can exceed the 32-bit
 * Int range. `BigInt` ids are decimal strings.
 *
 * As of the v13 unified API the per-environment rollups
 * (environmentSummary/orgByEnvironment/environmentByApp) were retired with
 * dedicated customer environments — usage is org/app-scoped.
 *
 * @throws {CrowdyGraphQLError} `UNAUTHENTICATED` / `FORBIDDEN` / `SCOPE_MISSING`
 *   per the permission notes above.
 */
export class UsageAPI {
  constructor(private readonly api: GraphQLClient) {}

  /**
   * An app's GraphQL operations over a time range, the largest by bytes first: what was
   * called with its players' app tokens (and any other token of a signed-in account that
   * names the app), summed over every player. Each row has the operation's name, its calls
   * and its bytes.
   *
   * - **Read `calls` for the number of calls** (18.44.0): the calls of the operation that
   *   succeeded, one for each root field resolved. `totalOps` is kept as it was and counts
   *   each call twice (received and answered).
   * - **Calls made with an org token are not here.** Read {@link orgTokenOperations}.
   * - A subscription's pushes are rows of their own, named `<operation>:push`, with bytes
   *   and no calls.
   *
   * **From 18.44.0 it needs Application API v2.97.0:** it selects `calls` and sends `to`,
   * which an earlier API refuses.
   *
   * @param orgId - Numeric org id.
   * @param appId - Numeric app id.
   * @param since - Start of the range: an ISO-8601 DateTime, or a duration back from now
   *   such as `1d`, `7d` or `1h`.
   * @param limit - Max operations to return (default 20, at most 100).
   * @param to - End of the range, exclusive (ISO-8601 DateTime; 18.44.0). Left out: now.
   *   Refused `BAD_REQUEST` when it is not after `since`.
   * @returns The operations, the largest by bytes first.
   */
  async appGraphqlOperations(
    orgId: string,
    appId: string,
    since: string,
    limit?: number,
    to?: string | null,
  ): Promise<AppGraphqlOperationsQuery['appGraphqlOperations']> {
    const data = await this.api.request(AppGraphqlOperationsDocument, {
      orgId,
      appId,
      since,
      limit,
      ...(to == null ? {} : { to }),
    });
    return data.appGraphqlOperations;
  }

  /**
   * What an organization's servers called with its org tokens between two times
   * (`orgTokenOperations`; 18.44.0, Application API v2.97.0): for each operation, the calls
   * and how many of them were answered with an error. Use it to see what your game servers
   * ask of Crowded Kingdoms (sign-ins, fleet sessions, hub connections) without counting on
   * your own side.
   *
   * - **Narrow it** to one org token (`orgTokenId`) or one app (`appId`). `perMinute`
   *   answers a row for each operation in each minute it was called.
   * - **The window** runs from `from` to `to` (now when left out), at most 31 days, or 24
   *   hours with `perMinute` (`BAD_REQUEST` past that). A minute is counted when it starts
   *   in the window.
   * - **Counts are kept by the minute and written every five seconds:** a call is in the
   *   answer a few seconds after it is made, and a minute is final a few seconds after it
   *   ends. Counting began with Application API v2.97.0; earlier calls have no rows.
   * - **A call that names another organization's app, or none,** is counted with the calls
   *   that name no app, so the organization's total is every call.
   * - **The calls a server makes with a player's app token are not here.** Read
   *   {@link appGraphqlOperations} for the app.
   * - It is not a billing meter.
   *
   * Requires the `view_usage` org permission, with a person's session: an org token and an
   * app token are refused.
   *
   * @param orgId - The organization (BigInt as a decimal string).
   * @param options - {@link OrgTokenOperationsOptions}: `from`, and optionally `to`,
   *   `orgTokenId`, `appId` and `perMinute`.
   * @returns {@link OrgTokenOperations}: `from`, `to`, `rows` and `truncated`.
   * @throws {CrowdyGraphQLError} `NOT_FOUND` for an org token or an app that is not the
   *   organization's, `BAD_REQUEST` for a window that is too long.
   */
  async orgTokenOperations(orgId: string, options: OrgTokenOperationsOptions): Promise<OrgTokenOperations> {
    const data = await this.api.request(OrgTokenOperationsDocument, {
      orgId,
      from: options.from,
      ...(options.to == null ? {} : { to: options.to }),
      ...(options.orgTokenId == null ? {} : { orgTokenId: options.orgTokenId }),
      ...(options.appId == null ? {} : { appId: options.appId }),
      ...(options.perMinute == null ? {} : { perMinute: options.perMinute }),
    });
    return data.orgTokenOperations;
  }

  /**
   * Byte totals plus top GraphQL operations for one app over a window.
   *
   * @param orgId - Numeric org id.
   * @param appId - Numeric app id.
   * @param since - Start of the window (ISO-8601 DateTime) up to now.
   * @param operationLimit - Max top operations to include (default 20).
   * @returns The {@link AppUsageSummary}.
   */
  async appSummary(
    orgId: string,
    appId: string,
    since: string,
    operationLimit?: number,
  ): Promise<AppUsageSummaryQuery['appUsageSummary']> {
    const data = await this.api.request(AppUsageSummaryDocument, {
      orgId,
      appId,
      since,
      operationLimit,
    });
    return data.appUsageSummary;
  }

  /**
   * Live concurrent-player "pulse" for an org: current and all-time-peak
   * concurrents for the org, the site-wide live total (aggregate only), and the
   * org's percentile within the studio pool. Requires the `view_usage` org
   * permission.
   *
   * @param orgId - Numeric org id.
   * @returns The {@link PlayerPulse} snapshot.
   */
  async playerPulse(
    orgId: string,
  ): Promise<PlayerPulseQuery['playerPulse']> {
    const data = await this.api.request(PlayerPulseDocument, { orgId });
    return data.playerPulse;
  }
}
