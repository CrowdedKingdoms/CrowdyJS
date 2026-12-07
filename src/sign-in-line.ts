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

/**
 * The wait after a busy answer that named none, in milliseconds. The helper adds up to a
 * tenth to it, so callers refused at the same moment do not come back in step.
 */
export const SIGN_IN_LINE_DEFAULT_WAIT_MS = 1_000;

/**
 * The shortest the helper waits between two tries, in milliseconds, whatever an answer
 * asked: the platform's own shortest wait for a sign-in in the line.
 */
export const SIGN_IN_LINE_MIN_WAIT_MS = 200;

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
  /**
   * Ends this try: it aborts when the caller's `signal` does, and when `maxWaitMs` has
   * passed. Hand it to the sign-in (`portal.exchangeManagedPlayerAssertion({ ..., signal })`),
   * so that a request in flight does not outlast the wait.
   */
  signal: AbortSignal;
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
   * player their place. It may be `async`: the helper waits for it. An exception it throws,
   * or a promise it rejects, stops the wait and is thrown to the caller. It is not called
   * once `signal` has aborted.
   */
  onPlace?: (place: SignInLinePlace) => void | Promise<void>;
  /** Stops the wait: the signal's reason is thrown, also in the middle of a wait or a try. */
  signal?: AbortSignal;
  /**
   * The longest to wait in all, in milliseconds (default
   * {@link SIGN_IN_LINE_DEFAULT_MAX_WAIT_MS}). When the next wait would pass it, the last
   * busy refusal is thrown, so the caller still reads the place from it. A try still in
   * flight when it passes is ended through {@link SignInLineTry.signal}. `Infinity` sets
   * no limit: give a `signal` then.
   */
  maxWaitMs?: number;
}

/**
 * @internal What the helper takes from the runtime, so that tests run without real time.
 * Not part of the package's API: it is not exported from the entry point.
 */
export interface SignInLineSeams {
  /** Resolves after `ms`, or rejects when `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Monotonic milliseconds. */
  now?: () => number;
  /** A number in [0, 1), for the spread on the default wait. */
  random?: () => number;
  /** Calls `fire` after `ms`; answers what cancels it. */
  timer?: (ms: number, fire: () => void) => () => void;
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

/** The longest delay a timer takes. */
const TIMER_MAX_MS = 2_147_483_647;

function timerFor(ms: number, fire: () => void): () => void {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
}

/**
 * Signs a player in, waiting in the sign-in line for as long as the platform asks.
 *
 * `signIn` makes ONE try of your sign-in and is called again after each wait:
 * `portal.exchangeManagedPlayerAssertion`, `portal.signInWithMinecraft`, or an
 * organization's server's own `mintManagedPlayerToken` request. Pass `queueTicket` and
 * `signal` on to it. The helper:
 *
 * - returns what `signIn` returns, as soon as a try succeeds;
 * - on a refusal that carries a place (`signInQueueOf`), tells `onPlace`, waits the time
 *   the platform asked (`retryAfterMs`), and tries again with the ticket of that refusal;
 * - on a `PLATFORM_BUSY` with no place (a full line, or the line switched off), tells
 *   `onPlace` with `place: null`, waits the same way (about one second when no wait was
 *   named), and tries again;
 * - throws any other error as it is, at once: a refusal for the sign-in's own reason
 *   (`ASSERTION_REJECTED`, the player gate's, `RATE_LIMITED`) is not waited on.
 *
 * **How long it waits on one answer:** what the platform asked, never less than
 * {@link SIGN_IN_LINE_MIN_WAIT_MS} (200 ms) and never more than 30 seconds. The platform's
 * longest hints are about 33 seconds, so a try can come back up to 3 seconds before the
 * platform asked; that try is told to wait again and keeps its place.
 *
 * It keeps one ticket, the newest, and gives it to no other sign-in. Start one call for
 * each player.
 *
 * @example
 * const token = await waitInSignInLine(
 *   ({ queueTicket, signal }) =>
 *     client.portal.exchangeManagedPlayerAssertion({ appId, assertion, queueTicket, signal }),
 *   { onPlace: ({ place, estimatedWaitMs }) => showWait(place, estimatedWaitMs), signal },
 * );
 *
 * @throws The sign-in's own error; `signal`'s reason when it aborts; the last busy refusal
 *   when `maxWaitMs` would be passed, or passes during a try.
 */
export function waitInSignInLine<T>(
  signIn: (attempt: SignInLineTry) => Promise<T>,
  options: SignInLineOptions = {},
): Promise<T> {
  return waitInSignInLineWith(signIn, options, {});
}

/**
 * @internal {@link waitInSignInLine} with the runtime given ({@link SignInLineSeams}), for
 * tests. Import it from the module, never from the package entry.
 */
export async function waitInSignInLineWith<T>(
  signIn: (attempt: SignInLineTry) => Promise<T>,
  options: SignInLineOptions,
  seams: SignInLineSeams,
): Promise<T> {
  const sleep = seams.sleep ?? sleepFor;
  const now = seams.now ?? Date.now;
  const random = seams.random ?? Math.random;
  const timer = seams.timer ?? timerFor;
  const caller = options.signal;
  const maxWaitMs =
    typeof options.maxWaitMs === 'number' && options.maxWaitMs >= 0
      ? options.maxWaitMs
      : SIGN_IN_LINE_DEFAULT_MAX_WAIT_MS;
  const started = now();
  let queueTicket: string | undefined;
  let newChallenge = true;
  /** The last busy refusal: what the caller is given when the time is up. */
  let lastBusy: { error: unknown } | null = null;
  for (let attempt = 1; ; attempt += 1) {
    if (caller?.aborted) throw abortReason(caller);

    // One signal for this try: the caller's, and the end of the whole wait.
    const ending = new AbortController();
    const onCallerAbort = () => ending.abort(abortReason(caller as AbortSignal));
    caller?.addEventListener('abort', onCallerAbort, { once: true });
    let timeUp = false;
    const left = maxWaitMs - (now() - started);
    const cancelTimer =
      Number.isFinite(left) && left > 0 && left <= TIMER_MAX_MS
        ? timer(left, () => {
            timeUp = true;
            ending.abort(new Error('the wait in the sign-in line reached maxWaitMs'));
          })
        : () => {};

    let refusal: unknown;
    try {
      return await signIn({ queueTicket, newChallenge, attempt, signal: ending.signal });
    } catch (error) {
      refusal = error;
    } finally {
      cancelTimer();
      caller?.removeEventListener('abort', onCallerAbort);
    }
    // An abort during the try is the caller's word, whatever the try then threw.
    if (caller?.aborted) throw abortReason(caller);

    const waiting = signInQueueOf(refusal);
    const busy = waiting ?? platformBusyOf(refusal);
    if (!busy) {
      // The time ran out while this try was away: the caller is given the place it had.
      if (timeUp && lastBusy) throw lastBusy.error;
      // Anything else that is not "busy" is the sign-in's own answer.
      throw refusal;
    }
    lastBusy = { error: refusal };

    // What the platform asked, 30 seconds at most; a little over a second when it named no
    // wait; and never under the floor, so no answer can make this loop spin.
    const asked = retryWaitMs(busy.retryAfterMs);
    const waitMs = Math.max(
      SIGN_IN_LINE_MIN_WAIT_MS,
      asked > 0 ? asked : Math.round(SIGN_IN_LINE_DEFAULT_WAIT_MS * (1 + random() / 10)),
    );
    if (now() - started + waitMs > maxWaitMs) throw refusal;
    if (waiting) {
      queueTicket = waiting.ticket;
      // A Minecraft sign-in is told whether its server id is still good; anything else,
      // and a refusal that does not say, asks for a new one, which is always right.
      newChallenge = waiting.newChallenge ?? true;
    } else {
      newChallenge = true;
    }
    if (options.onPlace) {
      await options.onPlace({
        place: waiting ? waiting.place : null,
        estimatedWaitMs: waiting ? waiting.estimatedWaitMs : null,
        line: waiting ? waiting.line : null,
        retryAfterMs: waitMs,
        attempt,
      });
      // The callback may have taken a while: the caller's word first.
      if (caller?.aborted) throw abortReason(caller);
    }
    await sleep(waitMs, caller);
  }
}
