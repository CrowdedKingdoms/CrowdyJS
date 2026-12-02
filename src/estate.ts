/**
 * Whether a client may follow an address a server names.
 *
 * A client is told where to go by several voices: a `WRONG_DATACENTER` refusal (over HTTP,
 * a websocket mutation or a subscription), the binary relay's reconnect directive, the
 * shared origin's answer to a re-discovery, and the address a token refresh answers. Each
 * arrives from a server the client already trusts, and each moves the client's requests,
 * its realtime connection, or both, with its Bearer token on them. {@link whyNotFollow} is
 * the one rule every one of those paths asks before it moves, so the paths cannot drift:
 *
 * 1. **The estate rule** ({@link isSameEstate}): the address is on the site the client is
 *    already on.
 * 2. **The IP rule**: when either host is an IP literal, the two hosts are the same host.
 * 3. **The scheme rule**: a client on `https:` or `wss:` is not moved to `http:` or `ws:`,
 *    where its token would travel in the clear.
 *
 * An address the caller's own code names (a `realtime.rediscover` callback, `setEndpoint`)
 * is the caller's word, and is not asked about here.
 */

/**
 * Would honouring `candidate` keep us on the same site as `current`?
 *
 * The directive arrives over an authenticated TLS socket, so the server saying
 * it is the server we already trust. This guards the next step instead: a
 * redirect must never be able to move a client onto an origin outside the
 * estate it is already talking to — otherwise one compromised instance could
 * walk an entire fleet's clients somewhere else, which is a much worse outcome
 * than an unbalanced fleet.
 *
 * Compares the last two labels, so `ck-api-or-4.prod.crowdedkingdoms.com` and
 * `ck.prod.crowdedkingdoms.com` match, and `evil.example.com` does not.
 *
 * TWO LABELS IS COARSER THAN IT LOOKS, AND IT GOT MORE VISIBLE RATHER THAN WORSE.
 * Every tier now sits under one brand root, so "the last two labels" is
 * `crowdedkingdoms.com` for all of them and a redirect could in principle move a prod
 * client onto a dev host. That was equally true before the 2026-08 root migration --
 * the tiers shared a single root then too -- so this is a long-standing property the
 * rename exposed, not one it introduced. It still does the job it was written for:
 * stopping a compromised instance walking clients to an unrelated domain. Narrowing
 * it to the tier is a deliberate change with its own blast radius (it would refuse
 * legitimate cross-datacenter redirects if a tier ever spans roots) and belongs in
 * its own reviewed diff, not in a rename.
 *
 * AN IP LITERAL HAS NO SITE. "The last two labels" of `203.0.113.1` and of `192.168.113.1`
 * are both `113.1`, which would put two unrelated machines on one estate. When either host
 * is an IP literal (an IPv4 address or a bracketed IPv6 one), the two must be the same host.
 */
export function isSameEstate(current: string, candidate: string): boolean {
  const a = hostOf(current);
  const b = hostOf(candidate);
  if (!a || !b) return false;
  if (a === b) return true;
  if (isIpLiteral(a) || isIpLiteral(b)) return false;
  const site = (h: string) => h.split('.').slice(-2).join('.');
  return site(a) === site(b) && site(a).includes('.');
}

/**
 * Why a client on `current` may not follow a server-named `candidate`, as a phrase for a
 * log, or `null` when it may. The one rule for every path that follows an address a server
 * names: see the top of this file.
 *
 * - Either value is not an absolute URL: refused.
 * - `candidate` is not `http:`, `https:`, `ws:` or `wss:`: refused.
 * - `candidate` is outside the estate of `current` ({@link isSameEstate}, which requires the
 *   same host when either is an IP literal): refused.
 * - `current` is `https:` or `wss:` and `candidate` is `http:` or `ws:`: refused. A client on
 *   `http:` (local development) may follow an `http:` address, and any client may follow an
 *   `https:` or `wss:` one.
 *
 * The phrase names no URL: the caller's log line names the addresses.
 */
export function whyNotFollow(current: string, candidate: string): string | null {
  const from = schemeOf(current);
  const to = schemeOf(candidate);
  if (!from || !hostOf(current)) return 'the endpoint in use is not an absolute URL';
  if (!to || !hostOf(candidate)) return 'it is not an absolute URL';
  if (!SECURE.has(to) && !PLAIN.has(to)) return 'it is not an http or WebSocket address';
  if (!isSameEstate(current, candidate)) {
    return isIpLiteral(hostOf(current)!) || isIpLiteral(hostOf(candidate)!)
      ? 'it is another host, and an IP address is followed only to itself'
      : "it is outside this client's estate";
  }
  if (SECURE.has(from) && !SECURE.has(to)) {
    return 'it is not https or wss, and the endpoint in use is';
  }
  return null;
}

/** Whether a client on `current` may follow a server-named `candidate`: {@link whyNotFollow} found nothing. */
export function mayFollow(current: string, candidate: string): boolean {
  return whyNotFollow(current, candidate) === null;
}

const SECURE = new Set(['https:', 'wss:']);
const PLAIN = new Set(['http:', 'ws:']);

/** The lower-case hostname of an absolute URL (an IPv6 literal keeps its brackets), or null. */
function hostOf(raw: string): string | null {
  try {
    return new URL(raw).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

function schemeOf(raw: string): string | null {
  try {
    return new URL(raw).protocol.toLowerCase();
  } catch {
    return null;
  }
}

/** An IPv4 address or a bracketed IPv6 one, as `URL.hostname` gives it. */
function isIpLiteral(host: string): boolean {
  return host.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}
