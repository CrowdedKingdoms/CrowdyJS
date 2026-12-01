import type { OrganizationsAPI } from './organizations.js';
import type { ManagedPlayersAPI } from './managedPlayers.js';
import type { FleetSessionsAPI } from './fleetSessions.js';
import type { AppsAPI } from './apps.js';
import type { AppAccessAPI } from './appAccess.js';
import type { BillingAPI } from './billing.js';
import type { PaymentsAPI } from './payments.js';
import type { QuotasAPI } from './quotas.js';
import type { UsageAPI } from './usage.js';
import type { SharedEnvironmentAPI } from './sharedEnvironment.js';
import type { GameAppsAPI } from './gameApps.js';
import type { ModerationAPI } from './moderation.js';

/**
 * Studio-admin facade — exposed as `client.admin`.
 *
 * Groups the privileged studio-administration sub-clients under one namespace so
 * the browser-first, end-user surface (`client.auth`, `client.udp`,
 * `client.world(...)`, ...) stays visually distinct from the management/admin
 * surface a studio backend drives with a privileged token. These are the same
 * instances also reachable at the top level (e.g. `client.billing`), grouped
 * here for discoverability.
 *
 * Platform-operator operations are not in the SDK; it wraps only what a studio
 * or a player may call.
 *
 * @example
 * ```ts
 * const org = await client.admin.organizations.create({ name, slug });
 * const tier = await client.admin.appAccess.createTier({ ... });
 * await client.admin.billing.setAppBudget(orgId, appId, '5000');
 * ```
 */
export class AdminAPI {
  /** Organizations, members, RBAC roles, and org API tokens. */
  readonly organizations: OrganizationsAPI;
  /** The organization's own players, signed in by the organization. */
  readonly managedPlayers: ManagedPlayersAPI;
  /**
   * Fleet sessions for the organization's own game servers (open, refresh, close, list), with
   * the organization's org token as the client's bearer, on a server the organization runs.
   * An admin's session with `manage_players` lists the open sessions and closes any of them.
   */
  readonly fleetSessions: FleetSessionsAPI;
  /** App registry, routing, and player-code admission policy. */
  readonly apps: AppsAPI;
  /** App access tiers + per-user access grants. */
  readonly appAccess: AppAccessAPI;
  /** Org wallet + per-app spend budgets. */
  readonly billing: BillingAPI;
  /** Payment checkouts (wallet top-ups, plan purchases). */
  readonly payments: PaymentsAPI;
  /** Usage quotas at the org/app scope. */
  readonly quotas: QuotasAPI;
  /** Replication + GraphQL usage reporting. */
  readonly usage: UsageAPI;
  /** Shared-environment publishing, runtime gating, auto-billing. */
  readonly sharedEnvironment: SharedEnvironmentAPI;
  /** App grids + grid runtime-permission administration. */
  readonly grids: GameAppsAPI;
  /** An app's safety reports, for its moderators (`moderate_safety`). */
  readonly moderation: ModerationAPI;

  constructor(deps: {
    organizations: OrganizationsAPI;
    managedPlayers: ManagedPlayersAPI;
    fleetSessions: FleetSessionsAPI;
    apps: AppsAPI;
    appAccess: AppAccessAPI;
    billing: BillingAPI;
    payments: PaymentsAPI;
    quotas: QuotasAPI;
    usage: UsageAPI;
    sharedEnvironment: SharedEnvironmentAPI;
    grids: GameAppsAPI;
    moderation: ModerationAPI;
  }) {
    this.organizations = deps.organizations;
    this.managedPlayers = deps.managedPlayers;
    this.fleetSessions = deps.fleetSessions;
    this.apps = deps.apps;
    this.appAccess = deps.appAccess;
    this.billing = deps.billing;
    this.payments = deps.payments;
    this.quotas = deps.quotas;
    this.usage = deps.usage;
    this.sharedEnvironment = deps.sharedEnvironment;
    this.grids = deps.grids;
    this.moderation = deps.moderation;
  }
}
