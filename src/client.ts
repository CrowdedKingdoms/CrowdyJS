/**
 * Minimal HTTP GraphQL client. Reads its bearer token from `AuthState` so the
 * WebSocket subscription manager and HTTP client always agree on who's
 * authenticated. The `login` / `register` / `connectUdpProxy` /
 * `sendActorUpdate` / etc. shortcuts that used to live here are gone -
 * everything goes through the typed sub-clients on `CrowdyClient` (e.g.
 * `client.auth.login`, `client.udp.sendActorUpdate`).
 */

import { print } from 'graphql';
import type { TypedDocumentNode } from '@graphql-typed-document-node/core';
import type { SessionStore } from './session.js';
import type { CrowdyLogger } from './logger.js';
import { silentLogger } from './logger.js';
import {
  APP_UNAVAILABLE_CODE,
  CrowdyAppUnavailableError,
  CrowdyError,
  CrowdyGraphQLError,
  CrowdyHttpError,
  CrowdyNetworkError,
  CrowdyTimeoutError,
  CrowdyUserCodeFaultError,
  type CrowdyGraphQLErrorPayload,
} from './errors.js';
import { moveFromErrors, type DatacenterMove } from './datacenter-redirect.js';
import { bearerHeader, causeWithout, wasNotSent } from './credential-text.js';
import { gotNoAnswer } from './dropped-read.js';
import { whyNotFollow } from './estate.js';
import { NO_REDIRECT, REDIRECT_NOT_FOLLOWED, answeredWithRedirect } from './no-redirect.js';
import { addressKey } from './unreachable-addresses.js';
import type { LbCookieStore } from './lb-cookie-store.js';
import { CROWDY_DEFAULT_HTTP_ORIGIN } from './default-origin.js';

/**
 * Configuration for {@link GraphQLClient}, the low-level HTTP transport. You
 * normally don't build this yourself — `CrowdyClient` constructs the transport
 * from its own config — but it is exported for advanced or standalone use.
 */
export interface GraphQLClientConfig {
  /**
   * Absolute base URL of the GraphQL HTTP service (e.g.
   * `https://game.example.com/graphql`). Used when {@link graphqlEndpoint} is
   * not set. When both are omitted the client falls back to
   * {@link CROWDY_DEFAULT_HTTP_ORIGIN} — the public CK API origin for the tier
   * this build was published for.
   */
  httpUrl?: string;
  /**
   * Explicit GraphQL endpoint URL. Takes precedence over {@link httpUrl} when
   * both are provided.
   */
  graphqlEndpoint?: string;
  /**
   * Called when the server refuses an operation with `WRONG_DATACENTER`, naming
   * the endpoint the app actually lives at.
   *
   * Return `true` once the client has been moved and the operation is worth
   * retrying; return `false` to leave the endpoint alone and let the original
   * error surface. `CrowdyClient` supplies this for you and moves BOTH the HTTP
   * endpoint and the websocket together — a client with its HTTP on one instance
   * and its subscription on another gets no realtime traffic at all, which is the
   * failure the sticky load-balancer cookie was invented to prevent.
   *
   * You only need to set this when constructing a bare {@link GraphQLClient}.
   */
  onWrongDatacenter?: (move: DatacenterMove) => boolean | Promise<boolean>;
  /**
   * Per-request timeout in **milliseconds**. When it elapses the request is
   * aborted and a {@link CrowdyTimeoutError} is thrown. Defaults to `60000`
   * (60 seconds).
   */
  timeout?: number;
  /**
   * Optional logger for transport diagnostics. Defaults to a silent logger
   * that discards all output.
   */
  logger?: CrowdyLogger;
  /**
   * Optional sticky-LB cookie jar for game-api requests. When set, the
   * client forwards `cks_ga` on HTTP and ingests `Set-Cookie` from responses
   * so mutations stay pinned to the same upstream as the WS subscription.
   */
  lbCookieStore?: LbCookieStore;
  /**
   * The `fetch` to POST with. Defaults to the global. A grid program (the
   * sandboxed JS runtime of `@crowdedkingdoms/crowdyjs/grid-program`) passes one
   * that relays over a MessagePort, because its sandbox has no network.
   *
   * **A `fetch` you supply must not follow a redirect to another origin.** Every request
   * carries the client's Bearer token and is sent with `redirect: 'manual'`; the SDK
   * refuses a redirect answer ({@link CrowdyHttpError}) and never follows one. A `fetch`
   * that ignores that option and follows redirects itself can hand the request, and with
   * some HTTP libraries the token, to whatever address a redirect names.
   */
  fetch?: typeof fetch;
}

/** Options for one request of {@link GraphQLClient}. */
export interface GraphQLRequestOptions {
  /**
   * Abort the request from your own `AbortController` (in addition to the built-in timeout).
   * Aborting it rejects with the signal's reason, not a {@link CrowdyTimeoutError}.
   */
  signal?: AbortSignal;
  /**
   * Send this request to this GraphQL endpoint, whatever the client's own endpoint is by
   * then. For a request that is sent again and must go where its first send went
   * (`portal.refresh` sends a lost refresh again this way, with the token it still holds).
   * A `WRONG_DATACENTER` refusal is still followed once, to the endpoint the refusal names.
   */
  endpoint?: string;
  /**
   * Send this request with this Bearer token in place of the client's own, which is left as
   * it is. For a server that holds its players' app tokens and reads for one of them
   * (`fleetSessions.readPlayer`): one request, no second client. {@link GraphQLClient.bearer}
   * still answers the client's own token.
   */
  bearer?: string;
}

/**
 * What {@link GraphQLClient} tells its unreachable handler: the endpoint a run of requests
 * got no answer from.
 */
export interface UnreachableEndpoint {
  /** The GraphQL endpoint those requests were sent to, still the client's when the last failed. */
  endpoint: string;
  /** How many requests in a row got no answer from it. */
  failures: number;
  /** The last failure's message, one line. */
  lastError: string;
}

/**
 * Low-level HTTP transport for GraphQL operations against the game or
 * management API. It POSTs operations to a single endpoint, attaches the
 * shared Bearer token read fresh from the {@link SessionStore} on every
 * request (so the HTTP client and the realtime socket never disagree about who
 * is authenticated), enforces a timeout, and normalizes every failure into a
 * typed {@link CrowdyError} subclass.
 *
 * Most consumers should use the typed sub-clients on `CrowdyClient` instead;
 * reach for this directly only via the low-level escape hatch
 * (`client.graphql.request(...)`).
 *
 * It follows no HTTP redirect: the Application API never answers a GraphQL request with
 * one, so a redirect is refused as a {@link CrowdyHttpError} and the request, with its
 * Bearer token, goes nowhere else.
 *
 * Failure modes:
 * - {@link CrowdyHttpError} — the endpoint returned a non-2xx HTTP status.
 * - {@link CrowdyGraphQLError} — a 200 response whose `errors[]` was non-empty.
 * - {@link CrowdyNetworkError} — `fetch` itself failed (DNS, TLS, refused).
 * - {@link CrowdyTimeoutError} — the request exceeded
 *   {@link GraphQLClientConfig.timeout}.
 *
 * Also exported under the alias {@link GraphQLTransport}.
 */
export class GraphQLClient {
  /** Mutable: direct-connect re-discovery moves it to another instance. */
  private graphqlEndpoint: string;
  private readonly timeout: number;
  private readonly session: SessionStore;
  private readonly logger: CrowdyLogger;
  private readonly lbCookieStore?: LbCookieStore;
  private readonly fetchImpl?: typeof fetch;
  private onWrongDatacenter?: (
    move: DatacenterMove,
  ) => boolean | Promise<boolean>;
  /** Requests in a row that got no answer from the endpoint in use. */
  private unreachableCount = 0;
  private unreachableAfter = 0;
  private unreachableHandler: ((gone: UnreachableEndpoint) => void | Promise<void>) | null = null;
  private unreachableHandlerRunning = false;
  /** A `WRONG_DATACENTER` move that was not followed has been logged. */
  private warnedMoveNotFollowed = false;

  get endpoint(): string {
    return this.graphqlEndpoint;
  }

  /**
   * The Bearer token the next request will carry, or `null` when it will carry none. It
   * reads the session the requests read, so a check made on it (a call that must not send
   * an org token from a page) is a check on what is sent.
   */
  bearer(): string | null {
    return this.session.getToken() ?? null;
  }

  /**
   * Be told when requests in a row get no answer from the endpoint in use.
   *
   * A request counts when it did not reach the Application API: a network failure, a
   * timeout, or a gateway's 502, 503 or 504 with no GraphQL errors in the body (the rule of
   * `portal.refresh`'s resend). Any answer starts the count again, whatever its HTTP status
   * or its GraphQL errors. A request the caller aborted counts for nothing either way, and
   * so does a request sent to an endpoint the client has since left. {@link setEndpoint}
   * starts the count again.
   *
   * At `afterFailures` the handler is called once, and the request that reached the count
   * waits for it before it rejects. While the handler runs no failure is counted, so
   * requests that fail together report once; afterwards the count starts again. The handler
   * may call {@link setEndpoint}. A handler that throws is contained. The request that
   * failed is not sent again: a mutation that timed out may have been applied.
   *
   * `CrowdyClient` sets a handler that re-discovers. A probe made from a handler must use
   * another client: this one's endpoint is the address that does not answer.
   *
   * @param afterFailures - The count that calls the handler; below 1 switches it off.
   * @param handler - The handler, or `null` for none.
   */
  setUnreachableHandler(
    afterFailures: number,
    handler: ((gone: UnreachableEndpoint) => void | Promise<void>) | null,
  ): void {
    this.unreachableAfter = Number.isFinite(afterFailures) ? Math.floor(afterFailures) : 0;
    this.unreachableHandler = handler;
  }

  /**
   * @param config - Endpoint, timeout, and logger options; see
   *   {@link GraphQLClientConfig}.
   * @param session - Shared session/token store. Its current token is read
   *   fresh on every request and sent as `Authorization: Bearer <token>`, so
   *   HTTP auth always tracks the active session.
   */
  constructor(config: GraphQLClientConfig = {}, session: SessionStore) {
    // The last resort is the tier's PUBLIC origin, not localhost. Until
    // 2026-08-23 it was `http://localhost:3000/graphql`, which is the shape
    // field note 68 is about: an unconfigured consumer got a plausible answer
    // (connection refused against their own machine) rather than a useful one,
    // and the misconfiguration read as "my server is down". The literal lives in
    // the generated `default-origin.ts` and nowhere else.
    this.graphqlEndpoint =
      config.graphqlEndpoint ||
      config.httpUrl ||
      `${CROWDY_DEFAULT_HTTP_ORIGIN}/graphql`;
    this.timeout = config.timeout || 60000;
    this.session = session;
    this.logger = config.logger ?? silentLogger;
    this.lbCookieStore = config.lbCookieStore;
    this.fetchImpl = config.fetch;
    this.onWrongDatacenter = config.onWrongDatacenter;
  }

  /**
   * Install the datacenter-redirect handler after construction.
   *
   * `CrowdyClient` needs this because the handler has to move the websocket as
   * well as the HTTP endpoint, and the realtime client is built AFTER the
   * transport it is given. Passing a half-built client into its own constructor
   * is the alternative, and it is worse.
   */
  setWrongDatacenterHandler(
    handler: (move: DatacenterMove) => boolean | Promise<boolean>,
  ): void {
    this.onWrongDatacenter = handler;
  }

  /**
   * The resolved GraphQL endpoint URL this client POSTs to.
   *
   * @returns The absolute endpoint URL.
   */
  getEndpoint(): string {
    return this.graphqlEndpoint;
  }

  /**
   * Point subsequent requests at a different instance.
   *
   * Only meaningful under direct connect, where the endpoint names one api
   * instance rather than a load balancer. It exists so HTTP can be moved in
   * the SAME step as the WebSocket: the UDP proxy session and the relay
   * session are per-process, so a client with its HTTP on one instance and
   * its subscription on another gets no realtime traffic at all — the exact
   * failure the sticky LB cookie was invented to prevent.
   *
   * @param endpoint Absolute GraphQL URL to POST to from now on.
   */
  setEndpoint(endpoint: string): void {
    // What the endpoint it leaves did not answer says nothing about the next one.
    if (endpoint !== this.graphqlEndpoint) this.unreachableCount = 0;
    this.graphqlEndpoint = endpoint;
  }

  /**
   * Execute a typed GraphQL operation produced by codegen and return its
   * `data` payload. This is the preferred entry point: the
   * {@link TypedDocumentNode} ties `variables` and the result together so both
   * are fully type-checked.
   *
   * @typeParam TResult - The operation's result (`data`) type.
   * @typeParam TVariables - The operation's variables type.
   * @param document - The typed operation document (e.g. `ActorDocument`).
   * @param variables - Variables for the operation; omit for operations that
   *   take none.
   * @param options - {@link GraphQLRequestOptions}: a `signal` to abort the request
   *   from your own `AbortController` (in addition to the built-in timeout; aborting
   *   it rejects with the signal's reason, not a {@link CrowdyTimeoutError}), and an
   *   `endpoint` to send this one request to.
   * @returns The operation's `data` payload.
   * @throws {CrowdyHttpError} on a non-2xx HTTP status.
   * @throws {CrowdyGraphQLError} when the response carries a non-empty
   *   `errors[]` array.
   * @throws {CrowdyNetworkError} on a network-level `fetch` failure.
   * @throws {CrowdyTimeoutError} when the request exceeds the configured
   *   timeout.
   */
  async request<TResult, TVariables>(
    document: TypedDocumentNode<TResult, TVariables>,
    variables?: TVariables,
    options: GraphQLRequestOptions = {},
  ): Promise<TResult> {
    const queryStr = print(document);
    return this.query<TResult>(
      queryStr,
      (variables ?? {}) as Record<string, unknown>,
      options,
    );
  }

  /**
   * Escape hatch for executing a **raw** GraphQL query string. Prefer
   * {@link request} with a {@link TypedDocumentNode}; this exists for
   * hand-written adapters that haven't migrated to typed documents yet. It
   * POSTs `{ query, variables }`, attaches the Bearer token, applies the
   * timeout, and unwraps the response's `data`.
   *
   * @typeParam T - Expected shape of the returned `data` (defaults to `any`).
   * @param query - The GraphQL document text.
   * @param variables - Variable values keyed by name. Defaults to `{}`.
   * @param options - {@link GraphQLRequestOptions}: a `signal` to abort from your
   *   own `AbortController` (otherwise the internal timeout controls abortion), and
   *   an `endpoint` to send this one request to.
   * @returns The response's `data` payload, typed as `T`.
   * @throws {CrowdyHttpError} on a non-2xx HTTP status.
   * @throws {CrowdyGraphQLError} when the response carries a non-empty
   *   `errors[]` array.
   * @throws {CrowdyNetworkError} on a network-level `fetch` failure.
   * @throws {CrowdyTimeoutError} when the request exceeds the configured
   *   timeout.
   */
  async query<T = any>(
    query: string,
    variables: Record<string, unknown> = {},
    options: GraphQLRequestOptions = {},
  ): Promise<T> {
    const sentTo = options.endpoint || this.graphqlEndpoint;
    try {
      return await this.attemptCounted<T>(query, variables, options, sentTo);
    } catch (error) {
      const move =
        error instanceof CrowdyGraphQLError
          ? moveFromErrors(error.graphqlErrors)
          : null;
      if (!move || !this.onWrongDatacenter) throw error;

      // THE REFUSAL NAMES AN ADDRESS, AND THE CLIENT FOLLOWS IT ONLY BY THE ONE RULE
      // (`whyNotFollow`): inside the estate of the endpoint that refused, the same host
      // when either is an IP address, and never from https to http. The Bearer token goes
      // wherever the client goes. An address that fails the rule is not followed and not
      // retried: the caller gets the refusal as it is.
      const why =
        whyNotFollow(sentTo, move.applicationApiUrl) ??
        (move.applicationApiWsUrl ? whyNotFollow(sentTo, move.applicationApiWsUrl) : null);
      if (why) {
        if (!this.warnedMoveNotFollowed) {
          this.warnedMoveNotFollowed = true;
          this.logger.warn?.(
            `A WRONG_DATACENTER refusal named ${addressKey(move.applicationApiUrl) || 'an address'}, and the client did not follow it: ${why}. Staying on ${addressKey(sentTo)}.`,
          );
        }
        throw error;
      }

      // ONE retry, and only after the endpoint actually moved.
      //
      // Without a retry the redirect is useless: every call would fail once and
      // the application would have to know to repeat it, which is the SDK's job.
      // Without the "actually moved" check it is worse than useless -- if the
      // handler declines, or moves to where we already are, retrying re-sends to
      // the same instance and is refused identically, forever.
      //
      // The retry is not itself retried. A second WRONG_DATACENTER after a
      // successful move means two datacenters each believe the app is in the
      // other, which is a placement problem an operator has to see rather than
      // one a client should smooth over by looping between them.
      let moved = false;
      try {
        moved = (await this.onWrongDatacenter(move)) === true;
      } catch (hookError) {
        this.logger.warn?.(
          'datacenter redirect handler failed; surfacing the original error',
          hookError,
        );
        throw error;
      }
      if (!moved) throw error;

      this.logger.info?.(
        `moved to ${move.appDatacenter ?? 'the app\u2019s datacenter'} at ` +
          `${move.applicationApiUrl} and retrying`,
      );
      // The retry goes where the refusal sent the client, also for a request that named
      // its own endpoint: the server has just said that endpoint is the wrong one.
      return await this.attemptCounted<T>(query, variables, options, this.graphqlEndpoint);
    }
  }

  /**
   * One HTTP round trip to `sentTo`, counted: an answer starts the unreachable count again,
   * and a request that got none adds to it ({@link setUnreachableHandler}).
   */
  private async attemptCounted<T>(
    query: string,
    variables: Record<string, unknown>,
    options: GraphQLRequestOptions,
    sentTo: string,
  ): Promise<T> {
    try {
      const data = await this.attempt<T>(query, variables, options, sentTo);
      if (sentTo === this.graphqlEndpoint) this.unreachableCount = 0;
      return data;
    } catch (error) {
      await this.noteFailure(sentTo, error, options.signal);
      throw error;
    }
  }

  /** Count a failed request toward the unreachable handler, or start the count again. */
  private async noteFailure(sentTo: string, error: unknown, caller: AbortSignal | undefined): Promise<void> {
    // The caller's own abort says nothing of the endpoint, and neither does a request to
    // an endpoint the client has since left, or one that was never sent because its token
    // cannot travel in a header: the count is left as it is.
    if (caller?.aborted || sentTo !== this.graphqlEndpoint || wasNotSent(error)) return;
    if (!gotNoAnswer(error)) {
      this.unreachableCount = 0;
      return;
    }
    if (this.unreachableHandlerRunning) return;
    this.unreachableCount += 1;
    const handler = this.unreachableHandler;
    if (!handler || this.unreachableAfter < 1 || this.unreachableCount < this.unreachableAfter) return;
    const gone: UnreachableEndpoint = {
      endpoint: sentTo,
      failures: this.unreachableCount,
      lastError: oneLine(error),
    };
    this.unreachableCount = 0;
    this.unreachableHandlerRunning = true;
    try {
      await handler(gone);
    } catch (handlerError) {
      this.logger.warn?.('the unreachable-endpoint handler failed', handlerError);
    } finally {
      this.unreachableHandlerRunning = false;
    }
  }

  /** One HTTP round trip. {@link query} wraps this to handle a redirect. */
  private async attempt<T>(
    query: string,
    variables: Record<string, unknown>,
    options: GraphQLRequestOptions,
    sentTo: string,
  ): Promise<T> {
    const token = options.bearer ?? this.session.getToken();
    // Before a timer or a listener exists: a token that cannot travel in a header is refused
    // here, in words that never hold it. The HTTP client would name the whole header.
    const authorization = token ? bearerHeader(token) : null;
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeout);
    // The caller's signal is followed as well as the timeout, never instead of it.
    const caller = options.signal;
    const followCaller = () => controller.abort(caller?.reason);
    if (caller?.aborted) followCaller();
    else caller?.addEventListener('abort', followCaller, { once: true });
    const signal = controller.signal;
    const lbCookie = this.lbCookieStore?.headerValue();

    try {
      const requestBody = { query, variables };
      const response = await (this.fetchImpl ?? fetch)(sentTo, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authorization ? { Authorization: authorization } : {}),
          ...(lbCookie ? { Cookie: lbCookie } : {}),
        },
        body: JSON.stringify(requestBody),
        credentials: this.lbCookieStore ? 'include' : 'same-origin',
        // The request and its Bearer token go to `sentTo` and nowhere a redirect names.
        ...NO_REDIRECT,
        signal,
      });

      clearTimeout(timeoutId);
      if (answeredWithRedirect(response)) {
        throw new CrowdyHttpError(response.status, REDIRECT_NOT_FOLLOWED);
      }
      this.lbCookieStore?.ingestSetCookie(response.headers);

      if (!response.ok) {
        const errorText = await response.text();
        throw new CrowdyHttpError(response.status, errorText);
      }

      const result = await response.json();

      if (result.errors) {
        const errors = result.errors as CrowdyGraphQLErrorPayload[];
        // A typed subclass rather than a code an application has to remember to
        // check. `CrowdyAppUnavailableError extends CrowdyGraphQLError`, so every
        // existing catch keeps working and only code that WANTS to tell "your app
        // is offline" apart from "you are not allowed" has to change.
        if (
          errors.some((e) => e?.extensions?.code === APP_UNAVAILABLE_CODE)
        ) {
          throw new CrowdyAppUnavailableError(errors);
        }
        // `blame` is present only on a fault the platform has attributed — a failure
        // inside app-authored code, or a refusal on the way into it. Detecting the
        // ATTRIBUTION rather than a list of codes is deliberate: the server can add a
        // code without this line, and every existing catch keeps working because the
        // subclass still extends CrowdyGraphQLError.
        if (errors.some((e) => typeof e?.extensions?.blame === 'string')) {
          throw new CrowdyUserCodeFaultError(errors);
        }
        throw new CrowdyGraphQLError(errors);
      }

      return result.data;
    } catch (error) {
      clearTimeout(timeoutId);
      if (!timedOut && caller?.aborted) throw caller.reason ?? error;
      if (error instanceof Error && error.name === 'AbortError') {
        throw new CrowdyTimeoutError(this.timeout);
      }
      if (error instanceof CrowdyError) {
        throw error;
      }
      // What an HTTP client says of a request it could not make can quote the request's
      // headers: the token is taken out of the cause before anything keeps or logs it.
      const cause = causeWithout(error, token);
      if (error instanceof Error) {
        throw new CrowdyNetworkError(cause);
      }
      this.logger.error?.('GraphQL request failed', cause);
      throw new CrowdyNetworkError(cause);
    } finally {
      caller?.removeEventListener('abort', followCaller);
    }
  }
}

/** An error's message on one line, for a log: never the error itself, whose cause may hold a URL. */
function oneLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n', 1)[0].slice(0, 200);
}

/**
 * Alias for {@link GraphQLClient}, provided so callers can refer to the HTTP
 * layer as a "transport". The two names are the exact same class.
 */
export { GraphQLClient as GraphQLTransport };
