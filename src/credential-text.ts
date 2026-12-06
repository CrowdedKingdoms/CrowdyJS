/**
 * Keeping a credential out of text that may be shown: an error's message, an error's cause,
 * a log line, what a listener is told. Internal: nothing here is exported from the package.
 *
 * Two credentials reach text the SDK did not write:
 *
 * - **A Bearer token an HTTP client refuses.** `fetch` refuses a header value that holds a
 *   NUL or a line break, and says so with the whole value: `Headers.append: "Bearer <token>"
 *   is an invalid header value`. {@link bearerHeader} refuses such a token first, in words
 *   that never hold it.
 * - **A hub connection's connect token.** It travels in the connect URL's query, so whatever
 *   a gateway, a proxy or a socket library says about that URL can repeat it: a close
 *   reason, the body of a refused upgrade, a socket error. {@link shown} takes every copy
 *   out, however it is written.
 *
 * CrowdyPy holds the same rules in `crowdypy/_scrub.py`; change them together.
 */
import { CrowdyProtocolError } from './errors.js';

/** A credential shorter than this is not searched for: it would match ordinary text. */
export const SCRUB_MIN_CHARS = 8;

/** What stands where a credential was. */
export const SCRUBBED = '<token>';

/** HTTP whitespace, which `fetch` takes off both ends of a header value before it checks it. */
function isHttpWhitespace(code: number): boolean {
  return code === 0x09 || code === 0x0a || code === 0x0d || code === 0x20;
}

/** `text` without the HTTP whitespace at its ends. */
function trimHttpWhitespace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isHttpWhitespace(text.charCodeAt(start))) start += 1;
  while (end > start && isHttpWhitespace(text.charCodeAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

/**
 * Why `token` cannot be the Bearer token of a request, described and never shown, or `null`
 * when it can. The rule is the one `fetch` applies to a header's value, no wider. `fetch`
 * takes white space off both ends of the WHOLE value, which is `Bearer ` and then the
 * token: so the token's end is the value's end and is trimmed, and the token's start is
 * inside the value and is not. What is left may hold no NUL, no line break and no
 * character above U+00FF. Any other token is sent as it always was: a space or a tab at
 * its start travels, a line break there does not.
 *
 * A token read from a file or an environment variable often ends in a line break, which
 * `fetch` strips. One that starts with a line break (a template literal or a YAML block
 * that begins on a new line) or has one inside it is refused by `fetch`, with the whole
 * header in its error.
 */
export function bearerProblem(token: string): string | null {
  let end = token.length;
  while (end > 0 && isHttpWhitespace(token.charCodeAt(end - 1))) end -= 1;
  const found: string[] = [];
  let nul = false;
  let lineBreakAtStart = false;
  let lineBreakInside = false;
  let wide = false;
  let leading = true;
  for (let i = 0; i < end; i += 1) {
    const code = token.charCodeAt(i);
    if (code === 0x00) nul = true;
    else if (code === 0x0a || code === 0x0d) {
      if (leading) lineBreakAtStart = true;
      else lineBreakInside = true;
    } else if (code > 0xff) wide = true;
    if (!isHttpWhitespace(code)) leading = false;
  }
  if (nul) found.push('a NUL character');
  if (lineBreakAtStart) found.push('a line break at its start');
  if (lineBreakInside) found.push('a line break inside it');
  if (wide) found.push('a character an HTTP header cannot carry (above U+00FF)');
  if (found.length === 0) return null;
  return `a string of ${token.length} characters with ${found.join(' and ')}`;
}

/** The requests that never left this machine because their token could not travel. */
const notSent = new WeakSet<object>();

/**
 * True for the error {@link bearerHeader} throws. Such a request says nothing about the
 * endpoint: it is neither a request that got no answer nor an answer.
 */
export function wasNotSent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && notSent.has(error);
}

/**
 * The `Authorization` header's value for `token`, or a {@link CrowdyProtocolError} with a
 * fixed text and no cause when the token cannot travel in a header. The check is made here
 * because the HTTP client that refuses a header names its whole value.
 */
export function bearerHeader(token: string): string {
  const problem = bearerProblem(token);
  if (problem !== null) {
    const error = new CrowdyProtocolError({
      message:
        `the request was not sent: its Bearer token cannot travel in an HTTP header. It is ${problem}. ` +
        'Strip the token where it is read, then give it to the client again.',
    });
    notSent.add(error);
    throw error;
  }
  return `Bearer ${token}`;
}

function isHex(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function hexValue(code: number): number {
  if (code <= 0x39) return code - 0x30;
  return (code | 0x20) - 0x61 + 10;
}

/** How deep an escape of an escape is followed: `%2B`, `%252B`, and so on. */
const MAX_ESCAPE_DEPTH = 8;

/**
 * Where a percent-escape of the byte `want` can end when one starts at `text[at]`. The
 * escape may itself be escaped to any depth, in either case: `%2B`, `%252B`, `%25252B`.
 * More than one end is possible only for the byte `%` itself (`%2525` is `%` escaped twice,
 * and also `%` escaped once followed by `25`), so the caller keeps every one.
 */
function escapeEnds(text: string, at: number, want: number): number[] {
  const ends: number[] = [];
  if (text.charCodeAt(at) !== 0x25) return ends;
  let i = at + 1;
  for (let depth = 0; depth < MAX_ESCAPE_DEPTH; depth += 1) {
    const high = text.charCodeAt(i);
    const low = text.charCodeAt(i + 1);
    if (!isHex(high) || !isHex(low)) break;
    const value = hexValue(high) * 16 + hexValue(low);
    if (value === want) ends.push(i + 2);
    if (value !== 0x25) break;
    i += 2;
  }
  return ends;
}

/** The UTF-8 bytes of each character of `secret`, so a character matches its escapes. */
function bytesOfEach(chars: string[]): number[][] {
  const encoder = new TextEncoder();
  return chars.map((char) => Array.from(encoder.encode(char)));
}

/**
 * Where a copy of the secret ends when one starts at `text[at]`, or -1. Each character may
 * stand as itself or as its percent-escape, to any depth and in either case, and the two
 * may be mixed: a URL encoder escapes only some characters. Every reading is followed at
 * once (a set of positions for each character), so the work is bounded by the secret's
 * length times the depth, whatever the text holds.
 */
function copyEnd(text: string, at: number, chars: string[], bytes: number[][]): number {
  let positions = new Set<number>([at]);
  for (let c = 0; c < chars.length; c += 1) {
    const next = new Set<number>();
    for (const position of positions) {
      if (text.startsWith(chars[c], position)) next.add(position + chars[c].length);
      let afterBytes = new Set<number>([position]);
      for (const byte of bytes[c]) {
        const after = new Set<number>();
        for (const from of afterBytes) for (const end of escapeEnds(text, from, byte)) after.add(end);
        afterBytes = after;
        if (afterBytes.size === 0) break;
      }
      for (const end of afterBytes) if (end !== position) next.add(end);
    }
    if (next.size === 0) return -1;
    positions = next;
  }
  // The longest reading: nothing of an escaped copy is left behind.
  let longest = -1;
  for (const position of positions) if (position > longest) longest = position;
  return longest;
}

/** `text` with every copy of this one spelling of the secret replaced. */
function withoutCopies(text: string, secret: string): string {
  if (secret.length < SCRUB_MIN_CHARS || text.length < SCRUB_MIN_CHARS) return text;
  const chars = Array.from(secret);
  const bytes = bytesOfEach(chars);
  let out = '';
  let i = 0;
  while (i < text.length) {
    // A copy starts with the secret's first character or with an escape of it.
    if (text.charCodeAt(i) !== 0x25 && !text.startsWith(chars[0], i)) {
      out += text[i];
      i += 1;
      continue;
    }
    const end = copyEnd(text, i, chars, bytes);
    if (end > i) {
      out += SCRUBBED;
      i = end;
    } else {
      out += text[i];
      i += 1;
    }
  }
  return out;
}

/**
 * `text` with every copy of `secret` replaced by `<token>`: as it is, and percent-encoded
 * to any depth in either case. The secret is also looked for without the white space at
 * its ends: an HTTP client trims a header's value before it quotes it, so what it shows of
 * a token that ends in a line break is the token without it. No regular expression is
 * built from the secret. A secret shorter than {@link SCRUB_MIN_CHARS} is not searched for.
 */
export function withoutSecret(text: string, secret: string | null | undefined): string {
  if (!secret) return text;
  const whole = withoutCopies(text, secret);
  const trimmed = trimHttpWhitespace(secret);
  return trimmed === secret ? whole : withoutCopies(whole, trimmed);
}

/**
 * `text` with the start of `secret` taken off its end, when the text ends in
 * {@link SCRUB_MIN_CHARS} or more of the secret's first characters, as they are or
 * percent-encoded. For a text its sender cut: a close reason holds 123 bytes, and a
 * refused upgrade's body stops when its reader does, so either can end inside a token that
 * {@link withoutSecret}, which looks for the whole of it, does not find.
 */
export function withoutSecretStartAtEnd(text: string, secret: string | null | undefined): string {
  if (!secret) return text;
  const trimmed = trimHttpWhitespace(secret);
  if (trimmed.length < SCRUB_MIN_CHARS || text.length < SCRUB_MIN_CHARS) return text;
  const chars = Array.from(trimmed);
  const bytes = bytesOfEach(chars);
  for (let at = 0; at <= text.length - SCRUB_MIN_CHARS; at += 1) {
    if (text.charCodeAt(at) !== 0x25 && !text.startsWith(chars[0], at)) continue;
    // Every reading at once, as copyEnd does; a reading that reaches the text's end after
    // enough of the secret's characters is a cut copy.
    let positions = new Set<number>([at]);
    for (let c = 0; c < chars.length && positions.size > 0; c += 1) {
      if (c >= SCRUB_MIN_CHARS && positions.has(text.length)) return text.slice(0, at) + SCRUBBED;
      const next = new Set<number>();
      for (const position of positions) {
        if (text.startsWith(chars[c], position)) next.add(position + chars[c].length);
        let afterBytes = new Set<number>([position]);
        for (const byte of bytes[c]) {
          const after = new Set<number>();
          for (const from of afterBytes) for (const end of escapeEnds(text, from, byte)) after.add(end);
          afterBytes = after;
          if (afterBytes.size === 0) break;
        }
        for (const end of afterBytes) if (end !== position) next.add(end);
      }
      positions = next;
    }
  }
  return text;
}

/**
 * `text` with whatever follows a `token=` query parameter replaced by `<token>`, however
 * the parameter was written: `?token=`, `&token=`, the same percent-encoded to any depth
 * (`%3Ftoken%3D`, `%253Ftoken%253D`), as HTML entities (`&amp;token=`, `&#38;token&#61;`,
 * `&#x3F;token&#x3D;`) and as JSON escapes (`\u0026token\u003d`).
 */
export function withoutTokenQuery(text: string): string {
  return text.replace(
    /((?:[?&]|&amp;|&#(?:x0*(?:26|3F)|0*(?:38|63));|\\u00(?:26|3F)|%(?:25)*(?:3F|26))token(?:=|&#(?:x0*3D|0*61);|\\u003D|%(?:25)*3D))(?:<token>)?[^\s'"<>&#\\]*/gi,
    `$1${SCRUBBED}`,
  );
}

/**
 * A text a hub connection got from its gateway or its socket, without the connect token:
 * every copy of it, however it is written; the start of it where the text ends inside it;
 * and whatever follows `token=`. Nothing else of the text changes.
 */
export function withoutConnectToken(text: string, token: string | null | undefined): string {
  return withoutTokenQuery(withoutSecretStartAtEnd(withoutSecret(text, token), token));
}

/**
 * The one rule for showing such a text: {@link withoutConnectToken}, then the white space
 * is folded and the text is cut at `maxChars`. The cut comes last, so a token is never cut
 * in two and shown in part.
 */
export function shown(text: string, token: string | null | undefined, maxChars: number): string {
  return withoutConnectToken(text, token).replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

/**
 * A failure as an error's cause may keep it: the failure itself when its text holds no copy
 * of `secret`, and otherwise an `Error` with the secret taken out of that text. An HTTP
 * client's own error can quote a header it refused.
 */
export function causeWithout(failure: unknown, secret: string | null | undefined): unknown {
  if (!secret) return failure;
  const text = failure instanceof Error ? failure.message : String(failure);
  const clean = withoutSecret(text, secret);
  if (clean === text) return failure;
  return new Error(clean);
}
