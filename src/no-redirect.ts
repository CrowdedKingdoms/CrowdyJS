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
