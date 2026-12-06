/**
 * The SDK follows no HTTP redirect on a request that carries a Bearer token.
 *
 * The Application API answers a GraphQL request itself and never with a redirect: when an
 * app lives elsewhere it says so in a refusal the client reads (`WRONG_DATACENTER`), and the
 * client follows that address only inside its estate. A redirect therefore comes from
 * something between the client and the API. Followed, it sends the request's body (the
 * operation and its variables: a password at sign-in, an assertion, a code verifier) to
 * whatever address it names, and the answer from there is read as the API's. The platform's
 * own `fetch` drops the `Authorization` header when a redirect leaves the origin; a `fetch`
 * a caller supplies may not.
 *
 * So every such request asks for `redirect: 'manual'`, and an answer that is a redirect is
 * a failure. **A `fetch` you pass the SDK must honour `redirect: 'manual'`, or must itself
 * never follow a redirect to another origin.**
 */

/** The `fetch` option that leaves a redirect unfollowed. */
export const NO_REDIRECT = { redirect: 'manual' } as const;

/** What an error says of a redirect that was not followed. It never names where it pointed. */
export const REDIRECT_NOT_FOLLOWED =
  'the endpoint answered with a redirect, which the SDK does not follow: a request and its Bearer token go only to the address the client was given or one the Application API named. Check the URL the client was given (its scheme, host and path).';

/**
 * True when `response` is a redirect that `redirect: 'manual'` left unfollowed: a browser
 * gives an opaque response (status 0, type `opaqueredirect`), a server runtime the 3xx
 * itself.
 */
export function answeredWithRedirect(response: { status: number; type?: string }): boolean {
  return response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);
}

/**
 * What an error says of a WebSocket that opened somewhere other than the address it was
 * asked to open. It never names where.
 */
export const SOCKET_WENT_ELSEWHERE =
  'the WebSocket opened at another address than the one it was given, which means its implementation followed a redirect. The SDK sends nothing on such a socket and closes it: a token goes only to the address the client was given or one the Application API named. A WebSocket class you pass the SDK must not follow redirects.';

/**
 * True when `socket` says it is connected to another scheme, host or path than `asked`.
 *
 * A browser's WebSocket and a server runtime's built-in one never follow a redirect. A
 * WebSocket class a caller supplies can (the `ws` package does with `followRedirects`), and
 * such a class reports the address it ended at in `url`. The SDK sends its first frame
 * (the Bearer token of a subscription, a hub call's payload, a player's pass) only after
 * this check. The query is not compared: it holds the connect token. A socket that reports
 * no `url`, or one that does not parse, is not judged.
 *
 * An address given as `http:` or `https:` is one a WebSocket opens as `ws:` or `wss:`: a
 * browser's socket, Node's built-in one and the `ws` package all rewrite the scheme that
 * way and report the rewritten address, with no redirect. So each scheme is compared as
 * its WebSocket form. `wss:` and `ws:` stay different: a socket that went from one to the
 * other went elsewhere.
 */
export function socketWentElsewhere(socket: unknown, asked: string): boolean {
  const now = (socket as { url?: unknown } | null)?.url;
  if (typeof now !== 'string' || !now) return false;
  let a: URL;
  let b: URL;
  try {
    a = new URL(asked);
    b = new URL(now);
  } catch {
    return false;
  }
  return socketScheme(a.protocol) !== socketScheme(b.protocol) || a.host !== b.host || a.pathname !== b.pathname;
}

/** The scheme a WebSocket opens an address of this scheme with. */
function socketScheme(protocol: string): string {
  if (protocol === 'http:') return 'ws:';
  if (protocol === 'https:') return 'wss:';
  return protocol;
}
