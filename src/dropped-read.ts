import {
  CrowdyHttpError,
  CrowdyNetworkError,
  CrowdyTimeoutError,
  playerFaultOf,
  retryAfterMsOf,
  retryWaitMs,
  type CrowdyGraphQLErrorPayload,
} from './errors.js';

/**
 * Whether a failed read is worth reading again: nothing came back (a network failure, a body
 * that does not parse, or a timeout), what came back is not the API's answer (an HTTP 5xx or
 * 429 without GraphQL errors), or the API said it was busy (a refusal it marks retryable and
 * blames on the platform, `PLATFORM_BUSY`). A GraphQL refusal, any other HTTP status, a
 * `CrowdyProtocolError` (the SDK refused what came back) and the caller's own abort are
 * answers, and reading again would only repeat them.
 *
 * Not exported from the package. CrowdyCPP and CrowdyPy apply the same rule; change all three
 * together.
 */
export function isDroppedRead(error: unknown): boolean {
  if (error instanceof CrowdyNetworkError || error instanceof CrowdyTimeoutError) return true;
  if (error instanceof CrowdyHttpError) {
    if (error.status < 500 && error.status !== 429) return false;
    const errors = graphqlErrorsIn(error.body);
    return errors === null || isBusy(errors[0]);
  }
  return isBusy(error);
}

/**
 * Whether a failed request got no answer from the Application API at all: the request failed
 * on the network (a connection refused or dropped, or a body that does not parse), it timed
 * out, or a gateway in front of the API answered 502, 503 or 504 with no GraphQL errors in
 * the body. Narrower than {@link isDroppedRead}: a refusal is an answer, `PLATFORM_BUSY`
 * included, and so is any other HTTP status.
 *
 * It is the rule for the one mutation the SDK sends again, `refreshAppToken`
 * (`PortalAPI.refresh`): from Application API v2.95.0 a refresh sent again with the token
 * still held answers the same new token for a minute, so sending it again is safe. Every
 * other mutation is still sent once.
 */
export function gotNoAnswer(error: unknown): boolean {
  if (error instanceof CrowdyNetworkError || error instanceof CrowdyTimeoutError) return true;
  if (error instanceof CrowdyHttpError) {
    return (error.status === 502 || error.status === 503 || error.status === 504) && graphqlErrorsIn(error.body) === null;
  }
  return false;
}

/** The wait the API asked for before the next read (`extensions.retryAfterMs`), or 0. */
export { retryAfterMsOf };

/**
 * How long to wait before reading again after a dropped read: the API's `retryAfterMs`, never
 * below `floorMs` (the caller's own poll interval) and never more than the SDK waits on a
 * server's hint (`MAX_RETRY_AFTER_WAIT_MS`, or `floorMs` when that is longer).
 */
export function droppedReadWaitMs(error: unknown, floorMs: number): number {
  return Math.max(floorMs, retryWaitMs(retryAfterMsOf(error)));
}

function isBusy(value: unknown): boolean {
  const fault = playerFaultOf(value);
  return fault !== null && fault.blame === 'PLATFORM' && fault.retryable;
}

function graphqlErrorsIn(body: string): CrowdyGraphQLErrorPayload[] | null {
  try {
    const parsed = JSON.parse(body) as { errors?: unknown } | null;
    const errors = parsed?.errors;
    return Array.isArray(errors) && errors.length > 0 ? (errors as CrowdyGraphQLErrorPayload[]) : null;
  } catch {
    return null;
  }
}
