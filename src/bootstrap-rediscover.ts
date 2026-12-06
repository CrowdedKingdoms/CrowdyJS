/**
 * Re-discovery for a client that holds only an app-scoped token.
 *
 * {@link createMintRediscover} needs the identity session, so it can only be
 * wired by a caller that has one. A game that was handed an app token and
 * nothing else could not recover at all — which is the common case, since the
 * Overworld portal mints the token and the game receives it.
 *
 * `gameClientBootstrap.discoveryUrl` closes that: it is the environment's shared
 * load balancer, which by definition still answers when a single instance does
 * not, and querying it with the app token the client already holds returns a
 * fresh `gameApiUrl`/`gameApiWsUrl`.
 */

import { bearerHeader, withoutSecret } from './credential-text.js';

const BOOTSTRAP_QUERY = `query CrowdyJsRediscover($appId: BigInt!) {
  gameClientBootstrap(appId: $appId) { applicationApiUrl applicationApiWsUrl discoveryUrl }
}`;

export interface BootstrapRediscoverOptions {
  /**
   * The shared load balancer origin, from a previous
   * `gameClientBootstrap.discoveryUrl`. Pointing this at an instance hostname
   * defeats the entire purpose: it would die with the instance it is meant to
   * replace.
   */
  discoveryUrl: string;
  /** Bearer token to authenticate with; usually the app-scoped token. */
  getToken: () => string | null | undefined;
  appId?: string;
  fetchImpl?: typeof fetch;
  /**
   * How long the question may take, in milliseconds. Defaults to
   * {@link REDISCOVER_PROBE_TIMEOUT_MS}. The question is asked while something is already
   * failing (a reconnect, or a request that got no answer and waits for this), so it must
   * end.
   */
  timeoutMs?: number;
  logger?: { warn?: (msg: string) => void };
}

/** The longest the default re-discovery question waits for the shared origin, in milliseconds. */
export const REDISCOVER_PROBE_TIMEOUT_MS = 10_000;

function graphqlEndpoint(origin: string): string {
  const trimmed = stripTrailingSlashes(origin);
  return trimmed.endsWith('/graphql') ? trimmed : `${trimmed}/graphql`;
}

/** Drop trailing `/`. Same span as `/\/+$/`, linear scan. */
function stripTrailingSlashes(origin: string): string {
  let end = origin.length;
  while (end > 0 && origin.charCodeAt(end - 1) === 47) end -= 1;
  return end === origin.length ? origin : origin.slice(0, end);
}

export function createBootstrapRediscover(
  options: BootstrapRediscoverOptions,
): (appId: string | null) => Promise<{
  httpUrl?: string | null;
  wsUrl?: string | null;
} | null> {
  return async (subscribedAppId: string | null) => {
    const appId = options.appId ?? subscribedAppId;
    if (!appId) {
      options.logger?.warn?.(
        'Cannot re-discover: no appId. Pass one to createBootstrapRediscover, ' +
          'or subscribe before the endpoint fails.',
      );
      return null;
    }
    const doFetch = options.fetchImpl ?? globalThis.fetch;
    if (!doFetch) {
      options.logger?.warn?.('Cannot re-discover: no fetch implementation.');
      return null;
    }
    const timeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? options.timeoutMs
        : REDISCOVER_PROBE_TIMEOUT_MS;
    const controller = typeof AbortController === 'undefined' ? null : new AbortController();
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    let token: string | null | undefined;
    try {
      token = options.getToken();
      const res = await doFetch(graphqlEndpoint(options.discoveryUrl), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: bearerHeader(token) } : {}),
        },
        body: JSON.stringify({
          query: BOOTSTRAP_QUERY,
          variables: { appId },
        }),
        // The probe carries the Bearer token: it follows no redirect (no-redirect.ts).
        redirect: 'manual',
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!res.ok) {
        options.logger?.warn?.(
          `Re-discovery via discoveryUrl failed: HTTP ${res.status}`,
        );
        return null;
      }
      const body = (await res.json()) as {
        data?: {
          gameClientBootstrap?: {
            applicationApiUrl?: string | null;
            applicationApiWsUrl?: string | null;
          } | null;
        };
      };
      const found = body?.data?.gameClientBootstrap;
      if (!found?.applicationApiUrl && !found?.applicationApiWsUrl) {
        // An older server that does not publish these fields yet. Say so once
        // rather than looping on an endpoint that can never answer.
        options.logger?.warn?.(
          'Re-discovery returned no endpoint; this server may predate ' +
            'gameClientBootstrap.discoveryUrl (ck-api v1.20.0).',
        );
        return null;
      }
      return { httpUrl: found.applicationApiUrl, wsUrl: found.applicationApiWsUrl };
    } catch (error) {
      // Never fatal: returning null leaves the client on its current endpoint
      // and its normal retry, which beats throwing out of a reconnect path.
      options.logger?.warn?.(
        controller?.signal.aborted
          ? `Re-discovery via discoveryUrl got no answer in ${timeoutMs} ms`
          : `Re-discovery via discoveryUrl failed: ${withoutSecret(
              error instanceof Error ? error.message : String(error),
              token,
            )}`,
      );
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };
}
