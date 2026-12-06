/**
 * Waiting in the sign-in line (18.45.0, Application API v2.99.0).
 *
 * When more players sign in than the platform can take, a managed player's sign-in is
 * refused `PLATFORM_BUSY` with its place in a line, its estimated wait, and a ticket
 * (`signInQueueOf`). The sign-in is let in when its turn comes. {@link waitInSignInLine}
 * is the loop every caller would write: try, show the place, wait as long as the platform
 * asked, try again with the ticket.
 *
 * The line is switched on or off for a whole environment. While it is off no place arrives,
 * and the helper waits on a busy answer as the platform asks, which is what a caller did
 * before the line.
 */
import {
  platformBusyOf,
  retryWaitMs,
  signInQueueOf,
  type SignInLine,
} from './errors.js';

/** The wait after a busy answer that named none, in milliseconds. */
export const SIGN_IN_LINE_DEFAULT_WAIT_MS = 1_000;

/** How long {@link waitInSignInLine} waits in all when `maxWaitMs` is not given: ten minutes. */
export const SIGN_IN_LINE_DEFAULT_MAX_WAIT_MS = 10 * 60_000;

/** What one try of the sign-in is given ({@link waitInSignInLine}). */
export interface SignInLineTry {
  /**
   * The ticket to send with this try as `queueTicket`, or `undefined` on the first try and
   * whenever the platform has handed none.
   */
  queueTicket: string | undefined;
  /**
   * For `signInWithMinecraft`: whether this try needs a new server id from
   * `portal.minecraftChallenge`. `true` on the first try and whenever the last refusal
   * said so; `false` when the platform said the server id already sent is still good.
   * Other sign-ins ignore it.
   */
  newChallenge: boolean;
  /** 1 for the first try, 2 for the second, and so on. */
  attempt: number;
}

/** What {@link SignInLineOptions.onPlace} is told each time the platform says the sign-in must wait. */
export interface SignInLinePlace {
  /** How many sign-ins are ahead, or `null` when the platform is busy and named no place. */
  place: number | null;
  /** The wait until the sign-in's turn, in milliseconds, estimated now; `null` with no place. */
  estimatedWaitMs: number | null;
  /** Which line holds the sign-in, or `null` when the platform does not say. */
  line: SignInLine | (string & {}) | null;
  /** How long the helper now waits before the next try, in milliseconds. */
  retryAfterMs: number;
  /** The try that was refused: 1 for the first. */
  attempt: number;
}

/** Options of {@link waitInSignInLine}. */
export interface SignInLineOptions {
  /**
   * Called each time the platform says the sign-in must wait, before the wait: show the
   * player their place. An exception it throws stops the wait and is thrown to the caller.
   */
  onPlace?: (place: SignInLinePlace) => void;
  /** Stops the wait: the signal's reason is thrown, also in the middle of a wait. */
  signal?: AbortSignal;
  /**
   * The longest to wait in all, in milliseconds (default
   * {@link SIGN_IN_LINE_DEFAULT_MAX_WAIT_MS}). When the next wait would pass it, the last
   * busy refusal is thrown, so the caller still reads the place from it.
   */
  maxWaitMs?: number;
  /** @internal The wait itself, for tests: resolves after `ms`, or rejects when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** @internal The clock, for tests. */
  now?: () => number;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error('the wait in the sign-in line was aborted');
}

function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal as AbortSignal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Signs a player in, waiting in the sign-in line for as long as the platform asks.
 *
 * `signIn` makes ONE try of your sign-in and is called again after each wait:
 * `portal.exchangeManagedPlayerAssertion`, `portal.signInWithMinecraft`, or an
 * organization's server's own `mintManagedPlayerToken` request. Pass `queueTicket` on to
 * it. The helper:
 *
 * - returns what `signIn` returns, as soon as a try succeeds;
 * - on a refusal that carries a place (`signInQueueOf`), tells `onPlace`, waits the time
 *   the platform asked (`retryAfterMs`, 30 seconds at most), and tries again with the
 *   ticket of that refusal;
 * - on a `PLATFORM_BUSY` with no place (a full line, or the line switched off), tells
 *   `onPlace` with `place: null`, waits the same way (one second when no wait was named),
 *   and tries again;
 * - throws any other error as it is, at once: a refusal for the sign-in's own reason
 *   (`ASSERTION_REJECTED`, the player gate's, `RATE_LIMITED`) is not waited on;
 * - never tries sooner than the platform asked.
 *
 * It keeps one ticket, the newest, and gives it to no other sign-in. Start one call for
 * each player.
 *
 * @example
 * const token = await waitInSignInLine(
 *   ({ queueTicket }) => client.portal.exchangeManagedPlayerAssertion({ appId, assertion, queueTicket }),
 *   { onPlace: ({ place, estimatedWaitMs }) => showWait(place, estimatedWaitMs), signal },
 * );
 *
 * @throws The sign-in's own error; `signal`'s reason when it aborts; the last busy refusal
 *   when `maxWaitMs` would be passed.
 */
export async function waitInSignInLine<T>(
  signIn: (attempt: SignInLineTry) => Promise<T>,
  options: SignInLineOptions = {},
): Promise<T> {
  const sleep = options.sleep ?? sleepFor;
  const now = options.now ?? Date.now;
  const maxWaitMs =
    typeof options.maxWaitMs === 'number' && options.maxWaitMs >= 0
      ? options.maxWaitMs
      : SIGN_IN_LINE_DEFAULT_MAX_WAIT_MS;
  const started = now();
  let queueTicket: string | undefined;
  let newChallenge = true;
  for (let attempt = 1; ; attempt += 1) {
    if (options.signal?.aborted) throw abortReason(options.signal);
    let refusal: unknown;
    try {
      return await signIn({ queueTicket, newChallenge, attempt });
    } catch (error) {
      refusal = error;
    }
    const waiting = signInQueueOf(refusal);
    const busy = waiting ?? platformBusyOf(refusal);
    // Anything but "busy" is the sign-in's own answer.
    if (!busy) throw refusal;
    const waitMs = retryWaitMs(busy.retryAfterMs) || SIGN_IN_LINE_DEFAULT_WAIT_MS;
    if (now() - started + waitMs > maxWaitMs) throw refusal;
    if (waiting) {
      queueTicket = waiting.ticket;
      // A Minecraft sign-in is told whether its server id is still good; anything else,
      // and a refusal that does not say, asks for a new one, which is always right.
      newChallenge = waiting.newChallenge ?? true;
    } else {
      newChallenge = true;
    }
    options.onPlace?.({
      place: waiting ? waiting.place : null,
      estimatedWaitMs: waiting ? waiting.estimatedWaitMs : null,
      line: waiting ? waiting.line : null,
      retryAfterMs: waitMs,
      attempt,
    });
    await sleep(waitMs, options.signal);
  }
}
