import type { GraphQLClient } from '../client.js';
import {
  AppDocument,
  AppBySlugDocument,
  MyAppsDocument,
  AppsForOrgDocument,
  MarketplaceAppsDocument,
  AppsConnectionDocument,
  CreateAppDocument,
  UpdateAppDocument,
  ArchiveAppDocument,
  AppCodeAdmissionModeDocument,
  AppCodeAdmissionsDocument,
  SetAppCodeAdmissionModeDocument,
  AdmitAppCodeDocument,
  RevokeAppCodeAdmissionDocument,
  PlaceableDatacentersDocument,
  AppRecordingDocument,
  SetAppRequiredDocumentsDocument,
  SetAppAgentPolicyDocument,
  type AppRecordingQuery,
  type AppRequiredDocumentInput,
  type SetAppRequiredDocumentsMutation,
  type SetAppAgentPolicyInput,
  type SetAppAgentPolicyMutation,
  type AppQuery,
  type AppQueryVariables,
  type AppBySlugQuery,
  type AppBySlugQueryVariables,
  type MyAppsQuery,
  type AppsForOrgQuery,
  type MarketplaceAppsQuery,
  type MarketplaceAppsQueryVariables,
  type AppsConnectionQuery,
  type AppsConnectionQueryVariables,
  type CreateAppMutation,
  type UpdateAppMutation,
  type ArchiveAppMutation,
  type AppCodeAdmissionModeQuery,
  type AppCodeAdmissionsQuery,
  type SetAppCodeAdmissionModeMutation,
  type AdmitAppCodeMutation,
  type RevokeAppCodeAdmissionMutation,
  type PlaceableDatacentersQuery,
  type AppCodeAdmissionsQueryVariables,
  type CreateAppInput,
  type UpdateAppInput,
  type AdmitAppCodeInput,
  type CodeAdmissionMode,
} from '../generated/graphql.js';

/**
 * The minimal routing tuple the SDK derives from an `App` row: just enough to
 * decide which game-api endpoint should serve a given app. Returned by
 * {@link AppsAPI.routeFor}.
 */
export interface AppRoute {
  /** Numeric id of the app (`BigInt` as a decimal string). */
  appId: string;
  /**
   * `true` when the app's runtime data lives in a dedicated per-tenant Application API
   * database rather than the shared one. Used together with `applicationApiUrl` to
   * route gameplay calls.
   */
  splitMode: boolean;
  /**
   * Where the app runs: `'none'` (draft / not deployed), `'shared'` (the shared
   * Application API), or `'dedicated'` (a provisioned per-tenant environment). `null`
   * until the schema/codegen expose it.
   */
  deploymentTarget: string | null;
  /**
   * The Application API base URL to route gameplay to. Set for BOTH dedicated
   * (split-mode) and shared-environment apps. When non-null, build a client
   * against it; when `null`, fall back to the constructor `httpUrl`.
   */
  applicationApiUrl: string | null;
  /** @deprecated Use applicationApiUrl: the Game API is now the Application API. Removed on January 1, 2027. */
  gameApiUrl: string | null;
}

/**
 * What an app's safety log records right now ({@link AppsAPI.recording}): `enabled` (the log
 * is on, so text chat and direct messages are recorded), `voice` (voice and channel audio)
 * and `video` (webcam video).
 */
export type AppRecordingState = NonNullable<AppRecordingQuery['app']>['recording'];

function appRouteFromAppRow(row: unknown): AppRoute | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as Record<string, unknown>;
  if (typeof r.appId !== 'string') return null;
  const selected = r.applicationApiUrl ?? r.gameApiUrl;
  const url = typeof selected === 'string' && selected ? selected : null;
  return {
    appId: r.appId,
    splitMode: typeof r.splitMode === 'boolean' ? r.splitMode : false,
    deploymentTarget:
      typeof r.deploymentTarget === 'string' ? r.deploymentTarget : null,
    applicationApiUrl: url,
    gameApiUrl: url,
  };
}

/**
 * App discovery & game-api routing — exposed as `client.apps`.
 *
 * Part of the management surface, where
 * the apps catalog lives. After the database split an app may be served by its
 * own per-tenant cks-game-api; the catalog returns each app's `gameApiUrl` so
 * you can build a per-app `CrowdyClient` against the correct endpoint (see
 * {@link routeFor} / {@link AppRoute}).
 *
 * Auth: {@link appBySlug} is **public** (no session; resolves unlisted or draft
 * apps when the exact slugs are known). {@link app}, {@link myApps}, and
 * {@link routeFor} require authentication (any signed-in user) and otherwise
 * throw {@link CrowdyGraphQLError} with `UNAUTHENTICATED`; note {@link app} does
 * not enforce org/app permissions. `BigInt` ids such as `appId` and `orgId` are
 * decimal strings.
 *
 * @example
 * ```ts
 * const base = createCrowdyClient({ httpUrl: 'https://api.example.com/graphql' });
 * await base.auth.login({ email, password });
 *
 * const route = await base.apps.routeFor(appId);
 * if (route.applicationApiUrl) {
 *   // route gameplay to the app's resolved game-api endpoint
 *   const perAppClient = createCrowdyClient({
 *     httpUrl: route.applicationApiUrl,
 *     wsUrl: route.applicationApiUrl.replace(/^http/, 'ws'),
 *     tokenStore: base.session.tokenStore,
 *   });
 * }
 * ```
 */
export class AppsAPI {
  constructor(private readonly api: GraphQLClient) {}

  /**
   * Read the app's player-code admission mode. Requires
   * `view_compute_diagnostics`.
   */
  async codeAdmissionMode(
    appId: string,
  ): Promise<AppCodeAdmissionModeQuery['appCodeAdmissionMode']> {
    const data = await this.api.request(AppCodeAdmissionModeDocument, {
      appId,
    });
    return data.appCodeAdmissionMode;
  }

  /**
   * List code/author/org allow-list entries newest-first. Revoked audit rows
   * are omitted unless `includeRevoked` is true. Requires
   * `view_compute_diagnostics`.
   */
  async codeAdmissions(
    appId: string,
    includeRevoked = false,
  ): Promise<AppCodeAdmissionsQuery['appCodeAdmissions']> {
    const variables: AppCodeAdmissionsQueryVariables = {
      appId,
      includeRevoked,
    };
    const data = await this.api.request(
      AppCodeAdmissionsDocument,
      variables,
    );
    return data.appCodeAdmissions;
  }

  /**
   * Set the app's admission mode. Switching to `ALLOW_LIST` drains unadmitted
   * code at activation while leaving deploy/compile available. Requires
   * `manage_compute`.
   */
  async setCodeAdmissionMode(
    appId: string,
    mode: CodeAdmissionMode,
  ): Promise<SetAppCodeAdmissionModeMutation['setAppCodeAdmissionMode']> {
    const data = await this.api.request(SetAppCodeAdmissionModeDocument, {
      appId,
      mode,
    });
    return data.setAppCodeAdmissionMode;
  }

  /**
   * Admit one code listing, author, or org to the app allow list. Admission
   * controls execution only and never grants source visibility.
   */
  async admitCode(
    input: AdmitAppCodeInput,
  ): Promise<AdmitAppCodeMutation['admitAppCode']> {
    const data = await this.api.request(AdmitAppCodeDocument, { input });
    return data.admitAppCode;
  }

  /**
   * Revoke an active admission. The server audit-logs and replica-syncs the
   * change, then drains affected server modules and blocks client artifacts.
   */
  async revokeCodeAdmission(
    appId: string,
    admissionId: string,
  ): Promise<RevokeAppCodeAdmissionMutation['revokeAppCodeAdmission']> {
    const data = await this.api.request(
      RevokeAppCodeAdmissionDocument,
      { appId, admissionId },
    );
    return data.revokeAppCodeAdmission;
  }

  /**
   * Fetch a single app by its numeric id. Requires authentication (any signed-in
   * user); does **not** enforce org/app permissions, so it can read apps the
   * caller does not own, of any visibility/status. Prefer {@link appBySlug} for
   * slug-based marketplace lookups.
   *
   * @param appId - Numeric id of the app (`BigInt` as a decimal string).
   * @returns The {@link App}, or `null` if the id does not exist.
   * @throws {CrowdyGraphQLError} `UNAUTHENTICATED` if the caller is not signed in.
   */
  async app(appId: string): Promise<AppQuery['app']> {
    const data = await this.api.request<AppQuery, AppQueryVariables>(
      AppDocument,
      { appId },
    );
    return data.app;
  }

  /**
   * What the app's safety log (replay logging) records right now, for the notice and the
   * recording indicator a game shows its players: `enabled` (the log is on: text chat and
   * direct messages are recorded), `voice` (voice and channel audio) and `video` (webcam
   * video). Readable with the app's own app token, so a game reads it on its gameplay client.
   * ck-api v2.60.0.
   *
   * While `voice` or `video` is true, show the player a notice before they first speak or
   * appear on camera, and an indicator while it stays true. Read it when the player enters
   * the app; an admin's change applies within about 15 seconds. Null for an unknown app.
   */
  async recording(appId: string): Promise<AppRecordingState | null> {
    const data = await this.api.request(AppRecordingDocument, { appId });
    return data.app?.recording ?? null;
  }

  /**
   * Set the documents the app's players accept before playing, replacing the list:
   * documents left out stop being required, and a new `version` of one asks every player of
   * the app again at their next mint or refresh (`LEGAL_ACCEPTANCE_REQUIRED` until they accept
   * it). At most 10; `documentId` is 1-64 lower-case letters, digits and hyphens and may not
   * reuse a platform document's id; `url` is https. An empty list requires none. Players
   * read the list with `auth.appRequiredDocuments(appId)` and accept it with
   * `auth.recordPlayerConsents({ acceptLegal: true, appId })`. Requires `manage_apps` on the
   * app. ck-api v2.60.0.
   */
  async setRequiredDocuments(
    appId: string,
    documents: AppRequiredDocumentInput[],
  ): Promise<SetAppRequiredDocumentsMutation['setAppRequiredDocuments']> {
    const data = await this.api.request(SetAppRequiredDocumentsDocument, {
      appId,
      documents,
    });
    return data.setAppRequiredDocuments;
  }

  /**
   * Look up a single app by its org slug + app slug (the marketplace URL path).
   * **Public**: no authentication required, and not filtered by visibility or
   * status — it can resolve unlisted or draft apps when the exact slugs are
   * known.
   *
   * @param orgSlug - URL slug of the owning organization (e.g. `"acme"` in the
   *   path `/acme/my-game`).
   * @param appSlug - URL slug of the app within the org (e.g. `"my-game"`);
   *   unique per org.
   * @returns The {@link App}, or `null` if no matching app exists.
   * @throws {CrowdyGraphQLError} on transport/validation failures.
   */
  async appBySlug(
    orgSlug: string,
    appSlug: string,
  ): Promise<AppBySlugQuery['appBySlug']> {
    const data = await this.api.request<
      AppBySlugQuery,
      AppBySlugQueryVariables
    >(AppBySlugDocument, { orgSlug, appSlug });
    return data.appBySlug;
  }

  /**
   * List the apps the authenticated caller can see in their account: those owned
   * by an org they are an active member of, OR those where they hold an active
   * access grant. Includes apps of any visibility/status (e.g. accessible
   * drafts), ordered newest-first. Requires authentication.
   *
   * @returns The caller's accessible {@link App}s (an empty array if none).
   * @throws {CrowdyGraphQLError} `UNAUTHENTICATED` if the caller is not signed in.
   */
  async myApps(): Promise<MyAppsQuery['myApps']> {
    const data = await this.api.request<
      MyAppsQuery,
      Record<string, never>
    >(MyAppsDocument, {});
    return data.myApps;
  }

  /**
   * Convenience wrapper over {@link app} that returns just the {@link AppRoute}
   * routing tuple for an app — i.e. which Application API endpoint should serve it.
   * If the app row is missing or the API does not expose the split-mode fields yet,
   * returns a safe default (`{ appId, splitMode: false, deploymentTarget: null,
   * applicationApiUrl: null }`) so the caller keeps using the legacy single-endpoint
   * deployment.
   *
   * @param appId - Numeric id of the app (`BigInt` as a decimal string).
   * @returns The {@link AppRoute}; route gameplay to `applicationApiUrl` when non-null,
   *   otherwise fall back to the constructor `httpUrl`.
   * @throws {CrowdyGraphQLError} `UNAUTHENTICATED` (it calls {@link app} under
   *   the hood).
   */
  async routeFor(appId: string): Promise<AppRoute> {
    const row = await this.app(appId);
    return (
      appRouteFromAppRow(row) ?? {
        appId,
        splitMode: false,
        deploymentTarget: null,
        applicationApiUrl: null,
        gameApiUrl: null,
      }
    );
  }

  /**
   * List the apps owned by an organization (by org slug). Studio-admin read —
   * requires the caller to be a member of the org.
   *
   * @param orgSlug - URL slug of the owning organization.
   * @returns The org's {@link App}s.
   * @throws {CrowdyGraphQLError} `UNAUTHENTICATED` / `FORBIDDEN`.
   */
  async forOrg(orgSlug: string): Promise<AppsForOrgQuery['appsForOrg']> {
    const data = await this.api.request(AppsForOrgDocument, { orgSlug });
    return data.appsForOrg;
  }

  /**
   * List the public marketplace apps (LIVE + PUBLIC only) with offset
   * pagination. **Public** — no session required.
   *
   * @param opts - Optional {@link AppMarketplaceFilterInput} `filter` and
   *   `limit` / `offset`.
   * @returns A page of marketplace apps.
   * @remarks Prefer {@link marketplaceConnection} (Relay cursor pagination) for
   *   large catalogs; the offset args here are deprecated server-side.
   */
  async marketplace(
    opts: {
      filter?: MarketplaceAppsQueryVariables['filter'];
      limit?: MarketplaceAppsQueryVariables['limit'];
      offset?: MarketplaceAppsQueryVariables['offset'];
    } = {},
  ): Promise<MarketplaceAppsQuery['apps']> {
    const data = await this.api.request(MarketplaceAppsDocument, opts);
    return data.apps;
  }

  /**
   * Relay-style cursor pagination over the public marketplace — the preferred
   * alternative to {@link marketplace}. **Public.** See
   * https://docs.crowdedkingdoms.com/overview/pagination.
   *
   * @param args - Optional `first`, `after`, and {@link AppMarketplaceFilterInput}.
   * @returns An apps connection.
   */
  async marketplaceConnection(
    args: AppsConnectionQueryVariables = {},
  ): Promise<AppsConnectionQuery['appsConnection']> {
    const data = await this.api.request(AppsConnectionDocument, args);
    return data.appsConnection;
  }

  /**
   * The datacenters this deployment can create an app in.
   *
   * Call this before {@link create}. `datacenter` is required and permanent: an
   * app is distributed on its app id, so everything it stores lives in one
   * datacenter for the life of the app, and there is no default that could be
   * right — the instance answering a call on the shared origin is whichever one
   * DNS picked.
   *
   * Offer only entries with `placeable === true`. A datacenter that is known and
   * unplaceable holds no capacity for a new app, and {@link create} will refuse
   * it. An entry that is placeable and reports `serving: 'NOT_SERVING'` will hold
   * the app fine; its players cannot connect until an instance is back.
   *
   * An EMPTY `datacenters` list means no topology has been pushed to this
   * deployment and app creation is unavailable — an operator problem, not a
   * caller one. `placementEnforced: false` is a single-node deployment (a
   * developer machine), where the one entry returned is a formality.
   *
   * @returns The choices, plus `placementEnforced` and `servedBy`.
   * @throws {CrowdyGraphQLError} `UNAUTHENTICATED` without a session.
   */
  async placeableDatacenters(): Promise<
    PlaceableDatacentersQuery['placeableDatacenters']
  > {
    const data = await this.api.request(PlaceableDatacentersDocument, {});
    return data.placeableDatacenters;
  }

  /**
   * Create a new app under an organization. Requires the `manage_apps` org
   * permission. The new app auto-provisions an open-by-default access tier.
   *
   * @param input - {@link CreateAppInput}: `orgId`, `name`, `slug`,
   *   `datacenter`, optional `description`/`visibility`/`metadata`.
   *   `datacenter` is REQUIRED and permanent — read the accepted codes from
   *   {@link placeableDatacenters} rather than hard-coding one, since they are a
   *   property of the deployment.
   * @returns The created {@link App}.
   * @throws {CrowdyGraphQLError} `FORBIDDEN`/`SCOPE_MISSING` without
   *   `manage_apps`, or `BAD_USER_INPUT` (e.g. duplicate slug, or a datacenter
   *   this deployment cannot place an app in — the message names the ones it
   *   can).
   */
  async create(
    input: CreateAppInput,
  ): Promise<CreateAppMutation['createApp']> {
    const data = await this.api.request(CreateAppDocument, { input });
    return data.createApp;
  }

  /**
   * Update an app's mutable fields. Requires the `manage_apps` app permission.
   *
   * `wildernessWritesOpen: false` closes the app's wilderness (chunks no grid but the
   * world grid covers): every voxel and chunk write there is refused with `FORBIDDEN`,
   * whoever makes it, within 15 seconds on every game API replica. Apps start open.
   *
   * `replayLoggingEnabled: true` turns on replay logging: the realtime servers record
   * every client input they accept for the app, readable with `client.inputLog` and
   * billed as stored input logs (crowdedkingdoms.com/pricing). Apps start with it off
   * ("No replication logging"), and recording stops shortly after it is turned off.
   * It is the app's safety log: an app that admits players under 18 must keep it on, so
   * turning it off there is refused `SAFETY_LOG_REQUIRED` (ck-api v2.60.0).
   *
   * `replayLoggingRecordsVoice` / `replayLoggingRecordsVideo` (both true by default) keep
   * voice and channel audio, or webcam video, in or out of the log while it is on;
   * {@link recording} is what players are told. `minPlayerAge` (13 to 18) raises the
   * youngest age the app admits above the platform's, never below it; `null` returns
   * it to the platform's, and `effectiveMinPlayerAge` reads the result. Younger players
   * are refused `AGE_REQUIREMENT_NOT_MET` at their next mint or refresh.
   *
   * `idleTimeoutSeconds` (ck-api v2.64.0) is how long a realtime session may go without
   * gameplay input before the replication server releases it: 60 to 86400, `0` for never,
   * `null` for the platform default (900); `effectiveIdleTimeoutSeconds` reads the result. A
   * released player's realtime status becomes `inactive` and nothing reconnects until the
   * game calls `client.realtime.connect()`. Takes effect within about 15 seconds.
   *
   * App reads and this update also return `hasSafetyModerator` (ck-api v2.61.0): whether the
   * organization has appointed a safety moderator, a member whose own role grants
   * `moderate_safety` (an admin alone does not count). An app that admits players under 18
   * needs one, or its minors are refused `SAFETY_MODERATOR_REQUIRED`. Null for a caller who is
   * not a member of the app's organization.
   *
   * @param appId - Numeric app id.
   * @param input - {@link UpdateAppInput} fields to change.
   * @returns The updated {@link App}.
   * @throws {CrowdyGraphQLError} `FORBIDDEN`/`SCOPE_MISSING` without
   *   `manage_apps`, `INPUT_LOG_FUNDS_NEEDED` when turning replay logging on for
   *   an org whose wallet has no spendable balance (a billing-exempt org needs none),
   *   or `SAFETY_LOG_REQUIRED` when turning it off in an app that admits players
   *   under 18.
   */
  async update(
    appId: string,
    input: UpdateAppInput,
  ): Promise<UpdateAppMutation['updateApp']> {
    const data = await this.api.request(UpdateAppDocument, {
      appId,
      input,
    });
    return data.updateApp;
  }

  /**
   * Archive (soft-delete) an app. Requires the `manage_apps` app permission.
   *
   * @param appId - Numeric app id.
   * @returns The archived app's new status.
   * @throws {CrowdyGraphQLError} `FORBIDDEN`/`SCOPE_MISSING` without
   *   `manage_apps`.
   */
  async archive(
    appId: string,
  ): Promise<ArchiveAppMutation['archiveApp']> {
    const data = await this.api.request(ArchiveAppDocument, { appId });
    return data.archiveApp;
  }

  /**
   * Configure whether organization AI agents (`allowOrgAgents`) and external
   * person-owned AI agents (`allowExternalAgents`) may enter this app, and optionally
   * assign a default access tier (`agentDefaultTierId`) for agents. Requires `manage_apps`.
   */
  async setAgentPolicy(
    input: SetAppAgentPolicyInput,
  ): Promise<SetAppAgentPolicyMutation['setAppAgentPolicy']> {
    const data = await this.api.request(SetAppAgentPolicyDocument, { input });
    return data.setAppAgentPolicy;
  }
}
