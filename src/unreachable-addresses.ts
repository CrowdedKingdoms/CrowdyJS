/**
 * The addresses a client could not reach lately, so that an answer naming one of them is not
 * followed.
 *
 * The shared origin names the address it believes serves an app. The client is the one that
 * knows what it could not reach from where it runs: an instance whose name stopped resolving,
 * or one that accepts no connection, can still be the shared origin's answer for a while.
 * Following such an answer moves the client from one address that does not answer to another,
 * or leaves it where it is.
 *
 * Bounded and short-lived on purpose: an address that did not answer a few minutes ago may be
 * a restarted instance now. CrowdyCPP's `UnreachableAddresses` keeps the same two numbers.
 */

/** The most addresses {@link UnreachableAddresses} remembers at once. */
export const UNREACHABLE_ADDRESSES_MAX = 8;

/** How long {@link UnreachableAddresses} remembers an address after it was last reported, in milliseconds. */
export const UNREACHABLE_ADDRESS_FORGET_MS = 5 * 60 * 1000;

const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;

/**
 * The address a URL names, for telling two URLs of one server from two servers: the host in
 * lower case, with the port when it is not the scheme's own (80 for `http` and `ws`, 443 for
 * `https` and `wss`). The scheme, userinfo, path and query are dropped, so an instance's
 * `https://` and `wss://` URLs give one key. A value without a scheme is read as
 * `host[:port][/path]`. Empty when there is no host.
 */
export function addressKey(url: string | null | undefined): string {
  if (typeof url !== 'string') return '';
  const raw = url.trim();
  if (!raw) return '';
  const scheme = SCHEME.exec(raw)?.[1]?.toLowerCase() ?? '';
  let rest = scheme ? raw.slice(scheme.length + 3) : raw;
  const end = rest.search(/[/?#]/);
  if (end >= 0) rest = rest.slice(0, end);
  // Userinfo is no part of the address, and must not pass for the host.
  const at = rest.lastIndexOf('@');
  if (at >= 0) rest = rest.slice(at + 1);

  let host = rest;
  let port = '';
  if (host.startsWith('[')) {
    // An IPv6 literal keeps its brackets; a port follows the closing one.
    const close = host.indexOf(']');
    if (close < 0) return '';
    if (host[close + 1] === ':') port = host.slice(close + 2);
    host = host.slice(0, close + 1);
  } else {
    const colon = host.indexOf(':');
    if (colon >= 0) {
      port = host.slice(colon + 1);
      host = host.slice(0, colon);
    }
  }
  if (!host) return '';
  const secure = scheme === 'https' || scheme === 'wss';
  const plain = scheme === 'http' || scheme === 'ws';
  const key = host.toLowerCase();
  if (port && !(secure && port === '443') && !(plain && port === '80')) return `${key}:${port}`;
  return key;
}

/**
 * At most {@link UNREACHABLE_ADDRESSES_MAX} addresses, each forgotten
 * {@link UNREACHABLE_ADDRESS_FORGET_MS} after it was last reported. Times are milliseconds on
 * any clock that does not go back; the methods take `nowMs` so a test can move the clock.
 */
export class UnreachableAddresses {
  /** Address key to the time it was last reported, oldest report first. */
  private readonly entries = new Map<string, number>();

  /**
   * Remember the address `url` names, as of `nowMs`. Reported again, its time starts again.
   * When the list is full, the address reported longest ago makes room.
   */
  remember(url: string | null | undefined, nowMs: number = Date.now()): void {
    const key = addressKey(url);
    if (!key) return;
    this.prune(nowMs);
    this.entries.delete(key);
    if (this.entries.size >= UNREACHABLE_ADDRESSES_MAX) {
      let oldestKey: string | null = null;
      let oldestAt = Infinity;
      for (const [k, at] of this.entries) {
        if (at < oldestAt) {
          oldestAt = at;
          oldestKey = k;
        }
      }
      if (oldestKey !== null) this.entries.delete(oldestKey);
    }
    this.entries.set(key, nowMs);
  }

  /** Whether the address `url` names was reported within the last {@link UNREACHABLE_ADDRESS_FORGET_MS} before `nowMs`. */
  has(url: string | null | undefined, nowMs: number = Date.now()): boolean {
    const key = addressKey(url);
    if (!key) return false;
    const at = this.entries.get(key);
    return at !== undefined && nowMs - at < UNREACHABLE_ADDRESS_FORGET_MS;
  }

  /** Forget the address `url` names: it answered. */
  forget(url: string | null | undefined): void {
    const key = addressKey(url);
    if (key) this.entries.delete(key);
  }

  /** How many addresses are remembered as of `nowMs`. */
  size(nowMs: number = Date.now()): number {
    let count = 0;
    for (const at of this.entries.values()) {
      if (nowMs - at < UNREACHABLE_ADDRESS_FORGET_MS) count += 1;
    }
    return count;
  }

  private prune(nowMs: number): void {
    for (const [key, at] of this.entries) {
      if (nowMs - at >= UNREACHABLE_ADDRESS_FORGET_MS) this.entries.delete(key);
    }
  }
}
