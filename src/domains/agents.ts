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
  type MyAgentsQuery,
  type MyAgentQuery,
  type CreateMyAgentInput,
  type CreateMyAgentMutation,
  type UpdateMyAgentInput,
  type UpdateMyAgentMutation,
  type AgentCredentialsQuery,
  type CreateAgentCredentialInput,
  type CreateAgentCredentialMutation,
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
 * AI agent registration, revocable `cka_` credential management, and headless sign-in
 * — exposed as `client.agents`.
 *
 * - **Headless runtime sign-in:** call {@link signIn} from your agent runtime (Node, Bun,
 *   Deno, or a native/server worker — refused in browser pages) with a `cka_...` credential
 *   to receive and adopt a 30-minute app-scoped gameplay token and `playerPass`, then refresh
 *   via `client.portal.refresh()`.
 * - **Owner management (session-only):** verified 18+ human accounts use {@link list},
 *   {@link get}, {@link create}, {@link update}, {@link endSessions}, {@link delete}, and
 *   {@link credentials}/{@link createCredential}/{@link revokeCredential}. Organization
 *   admins with `manage_tokens` and `manage_players` can also manage `cka_` credentials for
 *   their org-owned AI agents.
 */
export class AgentsAPI {
  constructor(
    private readonly api: GraphQLClient,
    private readonly portal: PortalAPI,
  ) {}

  /**
   * Sign an AI agent into `appId` using its revocable `cka_` credential, adopting the
   * returned 30-minute app-scoped token and datacenter URLs onto this client.
   *
   * Refused in browser pages before any request is sent: agent credentials belong only in
   * server/agent runtimes.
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

  /** Rename, disable or enable a person-owned AI agent. */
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
}
