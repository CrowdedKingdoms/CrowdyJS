import type { GraphQLClient } from '../client.js';
import type { PortalAPI, AppTokenResponse } from './portal.js';
import { CrowdyError } from '../errors.js';
import { organizationServerRefusal } from '../server-only.js';
import {
  MyAgentsDocument,
  MyAgentDocument,
  CreateMyAgentDocument,
  UpdateMyAgentDocument,
  EndMyAgentSessionsDocument,
  DeleteMyAgentDocument,
  AgentCredentialsDocument,
  CreateAgentCredentialDocument,
  RevokeAgentCredentialDocument,
  SignInAgentDocument,
  MyAgentReadinessDocument,
  SetMyModelProviderConsentDocument,
  ExternalAgentAppsDocument,
  AvailableAgentModelsDocument,
  AgentControllersDocument,
  MyControlledAgentsDocument,
  SetAgentAccessModeDocument,
  GrantAgentControllerDocument,
  RevokeAgentControllerDocument,
  MyControllerPolicyDocument,
  SendAgentCommandDocument,
  AgentCommandsDocument,
  PollAgentCommandsDocument,
  AckAgentCommandDocument,
  ReportAgentHeartbeatDocument,
  AgentLiveStatusDocument,
  MyAgentUsageDocument,
  SetAgentSpendCapDocument,
  AgentAuditEventsDocument,
  type MyAgentsQuery,
  type MyAgentQuery,
  type CreateMyAgentInput,
  type CreateMyAgentMutation,
  type UpdateMyAgentInput,
  type UpdateMyAgentMutation,
  type AgentCredentialsQuery,
  type CreateAgentCredentialInput,
  type CreateAgentCredentialMutation,
  type MyAgentReadinessQuery,
  type SetMyModelProviderConsentInput,
  type SetMyModelProviderConsentMutation,
  type ExternalAgentAppsQuery,
  type AvailableAgentModelsQuery,
  type AgentControllersQuery,
  type MyControlledAgentsQuery,
  type SetAgentAccessModeInput,
  type SetAgentAccessModeMutation,
  type GrantAgentControllerInput,
  type GrantAgentControllerMutation,
  type RevokeAgentControllerInput,
  type MyControllerPolicyQuery,
  type SendAgentCommandInput,
  type SendAgentCommandMutation,
  type AgentCommandsQuery,
  type AgentCommandStatus,
  type PollAgentCommandsMutation,
  type AckAgentCommandInput,
  type AckAgentCommandMutation,
  type ReportAgentHeartbeatInput,
  type ReportAgentHeartbeatMutation,
  type AgentLiveStatusQuery,
  type MyAgentUsageQuery,
  type SetAgentSpendCapInput,
  type SetAgentSpendCapMutation,
  type AgentAuditEventsQuery,
} from '../generated/graphql.js';

/** Prefix of every AI agent headless sign-in credential (`cka_<64hex>`). */
export const AGENT_CREDENTIAL_PREFIX = 'cka_';

/** Options for {@link AgentsAPI.signIn}. */
export interface AgentSignInOptions {
  /** The revocable `cka_...` credential minted by `createCredential`. Never embed in a browser. */
  agentKey: string;
  /** Optional anchor session lifetime in seconds (60 to 604800, default 86400). */
  sessionTtlSeconds?: number;
  /** Optional abort signal for this request. */
  signal?: AbortSignal;
}

/**
 * AI agent registration, revocable `cka_` credential management, headless sign-in,
 * controller ACLs, remote commands, live heartbeats, and per-agent spend tracking
 * — exposed as `client.agents`.
 */
export class AgentsAPI {
  constructor(
    private readonly api: GraphQLClient,
    private readonly portal: PortalAPI,
  ) {}

  /**
   * Sign an AI agent into `appId` using its revocable `cka_` credential, adopting the
   * returned 30-minute app-scoped token and datacenter URLs onto this client.
   */
  async signIn(
    appId: string,
    options: AgentSignInOptions,
  ): Promise<AppTokenResponse> {
    const why = organizationServerRefusal();
    if (why) {
      throw new CrowdyError({
        message:
          `agents.signIn takes an AI agent credential (${AGENT_CREDENTIAL_PREFIX}...), which never goes into a browser page, and ${why}. Call it from your agent runtime.`,
      });
    }
    const key = options.agentKey?.trim();
    if (!key || !key.startsWith(AGENT_CREDENTIAL_PREFIX)) {
      throw new CrowdyError({
        message: `agents.signIn requires an AI agent credential starting with '${AGENT_CREDENTIAL_PREFIX}'.`,
      });
    }
    const data = await this.api.request(
      SignInAgentDocument,
      {
        input: {
          appId,
          ...(options.sessionTtlSeconds != null
            ? { sessionTtlSeconds: options.sessionTtlSeconds }
            : {}),
        },
      },
      {
        bearer: key,
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    return this.portal.adoptAppToken(data.signInAgent as AppTokenResponse);
  }

  /** List all active person-owned AI agents belonging to the signed-in human session. */
  async list(): Promise<MyAgentsQuery['myAgents']> {
    const data = await this.api.request(MyAgentsDocument);
    return data.myAgents;
  }

  /** Look up one person-owned AI agent by user id, or null. */
  async get(userId: string): Promise<MyAgentQuery['myAgent']> {
    const data = await this.api.request(MyAgentDocument, { userId });
    return data.myAgent;
  }

  /** Register a new person-owned AI agent under the signed-in verified 18+ account. */
  async create(
    input: CreateMyAgentInput,
  ): Promise<CreateMyAgentMutation['createMyAgent']> {
    const data = await this.api.request(CreateMyAgentDocument, { input });
    return data.createMyAgent;
  }

  /** Update a person-owned AI agent's display name, description, defaultModel, paused, or disabled state. */
  async update(
    input: UpdateMyAgentInput,
  ): Promise<UpdateMyAgentMutation['updateMyAgent']> {
    const data = await this.api.request(UpdateMyAgentDocument, { input });
    return data.updateMyAgent;
  }

  /** Immediately end every live session of one person-owned AI agent. */
  async endSessions(userId: string): Promise<boolean> {
    const data = await this.api.request(EndMyAgentSessionsDocument, { userId });
    return data.endMyAgentSessions;
  }

  /** Soft-delete a person-owned AI agent, revoke all credentials, and schedule erasure. */
  async delete(userId: string): Promise<boolean> {
    const data = await this.api.request(DeleteMyAgentDocument, { userId });
    return data.deleteMyAgent;
  }

  /** List `cka_` credentials for a person-owned or org-owned AI agent (secrets omitted). */
  async credentials(
    agentUserId: string,
  ): Promise<AgentCredentialsQuery['agentCredentials']> {
    const data = await this.api.request(AgentCredentialsDocument, {
      agentUserId,
    });
    return data.agentCredentials;
  }

  /** Mint a new revocable `cka_` credential for an AI agent; `secret` is returned once. */
  async createCredential(
    input: CreateAgentCredentialInput,
  ): Promise<CreateAgentCredentialMutation['createAgentCredential']> {
    const data = await this.api.request(CreateAgentCredentialDocument, {
      input,
    });
    return data.createAgentCredential;
  }

  /** Revoke an AI agent `cka_` credential and (by default) immediately end its live sessions. */
  async revokeCredential(
    agentCredentialId: string,
    options: { endSessions?: boolean } = {},
  ): Promise<boolean> {
    const data = await this.api.request(RevokeAgentCredentialDocument, {
      agentCredentialId,
      ...(options.endSessions !== undefined
        ? { endSessions: options.endSessions }
        : {}),
    });
    return data.revokeAgentCredential;
  }

  // ── Workstream A: Readiness, Consent, App Picker & Models ──────────────────

  /** Read the signed-in owner's AI agent readiness checklist, wallet balance, and app consents. */
  async readiness(
    appIds?: string[],
  ): Promise<MyAgentReadinessQuery['myAgentReadiness']> {
    const data = await this.api.request(MyAgentReadinessDocument, {
      ...(appIds !== undefined ? { appIds } : {}),
    });
    return data.myAgentReadiness;
  }

  /** Record or revoke model provider-data consent for one app from a human session. */
  async setModelProviderConsent(
    input: SetMyModelProviderConsentInput,
  ): Promise<SetMyModelProviderConsentMutation['setMyModelProviderConsent']> {
    const data = await this.api.request(SetMyModelProviderConsentDocument, {
      input,
    });
    return data.setMyModelProviderConsent;
  }

  /** Search live apps admitting external person-owned AI agents. */
  async externalAgentApps(
    options: { query?: string; limit?: number } = {},
  ): Promise<ExternalAgentAppsQuery['externalAgentApps']> {
    const data = await this.api.request(ExternalAgentAppsDocument, {
      ...(options.query !== undefined ? { query: options.query } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    return data.externalAgentApps;
  }

  /** List active billable models available for an agent's defaultModel setting. */
  async availableModels(
    appId?: string,
  ): Promise<AvailableAgentModelsQuery['availableAgentModels']> {
    const data = await this.api.request(AvailableAgentModelsDocument, {
      ...(appId !== undefined ? { appId } : {}),
    });
    return data.availableAgentModels;
  }

  // ── Workstream B: Per-Agent Access Control Lists ───────────────────────────

  /** List explicit ALLOWLIST controller entries for one owned AI agent. */
  async controllers(
    agentUserId: string,
  ): Promise<AgentControllersQuery['agentControllers']> {
    const data = await this.api.request(AgentControllersDocument, {
      agentUserId,
    });
    return data.agentControllers;
  }

  /** List AI agents owned by other players that the signed-in user may control. */
  async controlledAgents(): Promise<
    MyControlledAgentsQuery['myControlledAgents']
  > {
    const data = await this.api.request(MyControlledAgentsDocument);
    return data.myControlledAgents;
  }

  /** Set an owned AI agent's controller access mode and mode-level scopes. */
  async setAccessMode(
    input: SetAgentAccessModeInput,
  ): Promise<SetAgentAccessModeMutation['setAgentAccessMode']> {
    const data = await this.api.request(SetAgentAccessModeDocument, { input });
    return data.setAgentAccessMode;
  }

  /** Grant or update an ALLOWLIST controller entry on an owned AI agent. */
  async grantController(
    input: GrantAgentControllerInput,
  ): Promise<GrantAgentControllerMutation['grantAgentController']> {
    const data = await this.api.request(GrantAgentControllerDocument, {
      input,
    });
    return data.grantAgentController;
  }

  /** Revoke a delegated controller entry from an owned AI agent. */
  async revokeController(input: RevokeAgentControllerInput): Promise<boolean> {
    const data = await this.api.request(RevokeAgentControllerDocument, {
      input,
    });
    return data.revokeAgentController;
  }

  /** Agent app-token only: read this agent's candidate controller policy for the token's app. */
  async myControllerPolicy(
    appId?: string,
  ): Promise<MyControllerPolicyQuery['myControllerPolicy']> {
    const data = await this.api.request(MyControllerPolicyDocument, {
      ...(appId !== undefined ? { appId } : {}),
    });
    return data.myControllerPolicy;
  }

  // ── Workstream C: Remote Command Queue & Live Telemetry ────────────────────

  /** Queue a structured remote command for an AI agent (owner or authorized controller). */
  async sendCommand(
    input: SendAgentCommandInput,
  ): Promise<SendAgentCommandMutation['sendAgentCommand']> {
    const data = await this.api.request(SendAgentCommandDocument, { input });
    return data.sendAgentCommand;
  }

  /** List recent remote commands and execution outcomes for an AI agent. */
  async commands(
    agentUserId: string,
    options: { limit?: number; status?: AgentCommandStatus; appId?: string } = {},
  ): Promise<AgentCommandsQuery['agentCommands']> {
    const data = await this.api.request(AgentCommandsDocument, {
      agentUserId,
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.appId !== undefined ? { appId: options.appId } : {}),
    });
    return data.agentCommands;
  }

  /** Agent app-token only: poll pending remote commands and transition queued commands to acked. */
  async pollCommands(
    limit?: number,
  ): Promise<PollAgentCommandsMutation['pollAgentCommands']> {
    const data = await this.api.request(PollAgentCommandsDocument, {
      ...(limit !== undefined ? { limit } : {}),
    });
    return data.pollAgentCommands;
  }

  /** Agent app-token only: report execution status and summary for a polled remote command. */
  async ackCommand(
    input: AckAgentCommandInput,
  ): Promise<AckAgentCommandMutation['ackAgentCommand']> {
    const data = await this.api.request(AckAgentCommandDocument, { input });
    return data.ackAgentCommand;
  }

  /** Agent app-token only: publish a live telemetry heartbeat for Studio status cards. */
  async reportHeartbeat(
    input: ReportAgentHeartbeatInput,
  ): Promise<ReportAgentHeartbeatMutation['reportAgentHeartbeat']> {
    const data = await this.api.request(ReportAgentHeartbeatDocument, {
      input,
    });
    return data.reportAgentHeartbeat;
  }

  /** Read the latest live heartbeat status and saved waypoints for an AI agent. */
  async liveStatus(
    agentUserId: string,
    appId?: string,
  ): Promise<AgentLiveStatusQuery['agentLiveStatus']> {
    const data = await this.api.request(AgentLiveStatusDocument, {
      agentUserId,
      ...(appId !== undefined ? { appId } : {}),
    });
    return data.agentLiveStatus;
  }

  // ── Workstream D: Per-Agent Costs, Spend Caps & Activity Audit ─────────────

  /** Read owner-session per-agent model/platform usage breakdown and active caps. */
  async usage(
    agentUserId: string,
    options: { appId?: string; windowDays?: number; recentLimit?: number } = {},
  ): Promise<MyAgentUsageQuery['myAgentUsage']> {
    const data = await this.api.request(MyAgentUsageDocument, {
      agentUserId,
      ...(options.appId !== undefined ? { appId: options.appId } : {}),
      ...(options.windowDays !== undefined
        ? { windowDays: options.windowDays }
        : {}),
      ...(options.recentLimit !== undefined
        ? { recentLimit: options.recentLimit }
        : {}),
    });
    return data.myAgentUsage;
  }

  /** Set or clear per-agent UTC-day and UTC-month model spend caps (micro-USD). */
  async setSpendCap(
    input: SetAgentSpendCapInput,
  ): Promise<SetAgentSpendCapMutation['setAgentSpendCap']> {
    const data = await this.api.request(SetAgentSpendCapDocument, { input });
    return data.setAgentSpendCap;
  }

  /** Read chronological sign-in, credential, ACL, pause, and spend-cap audit events. */
  async auditEvents(
    agentUserId: string,
    limit?: number,
  ): Promise<AgentAuditEventsQuery['agentAuditEvents']> {
    const data = await this.api.request(AgentAuditEventsDocument, {
      agentUserId,
      ...(limit !== undefined ? { limit } : {}),
    });
    return data.agentAuditEvents;
  }
}
