/**
 * A credential stays out of everything that may be shown (18.44.1).
 *
 * 1. **A Bearer token the HTTP client refuses.** `fetch` refuses a header that holds a NUL
 *    or a line break and names the whole value. The SDK refuses such a token first, in words
 *    that never hold it, sends nothing, and does not count the request as one the endpoint
 *    did not answer.
 * 2. **A hub connection's connect token.** A close reason, the body of a refused upgrade and
 *    a socket's error are shown without it, however it was written, and a listener is told
 *    the reason without it.
 * 3. **A WebSocket that opened somewhere else.** Nothing is sent on it.
 *
 * Each rule is held by a test that fails when the rule is taken out.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { inspect } from 'node:util';
import { WebSocket, WebSocketServer } from 'ws';

const sdk = await import('../../dist/index.js');
const {
  createCrowdyClient,
  CrowdyError,
  CrowdyExecError,
  CrowdyNetworkError,
  CrowdyProtocolError,
  ExecConnection,
  LbCookieStore,
  createBootstrapRediscover,
} = sdk;
const { gotNoAnswer } = await import('../../dist/dropped-read.js');
const text = await import('../../dist/credential-text.js');
const { socketWentElsewhere, SOCKET_WENT_ELSEWHERE } = await import('../../dist/no-redirect.js');
const { RealtimeClient } = await import('../../dist/realtime.js');

const APP_TOKEN = 'Zt9'.repeat(21) + 'y';
/** A connect token with every kind of character a URL encoder escapes. */
const CONNECT_TOKEN = 'cK+7/9=aB%2q zQ~' + 'Rw5'.repeat(12);

/** Everything a log could show of an error: its text, its cause chain, Node's inspect. */
function everythingShown(error) {
  const parts = [];
  for (let e = error, depth = 0; e != null && depth < 8; e = e.cause, depth += 1) {
    parts.push(String(e), e?.message ?? '', e?.stack ?? '');
  }
  parts.push(inspect(error, { depth: Infinity, showHidden: true, getters: true, maxStringLength: Infinity }));
  try {
    parts.push(JSON.stringify(error, Object.getOwnPropertyNames(error ?? {})));
  } catch {
    /* not serializable */
  }
  return parts.join('\n');
}

/** No run of 6 characters of `secret` is in `shownText`, raw or percent-encoded. */
function assertGone(what, shownText, secret) {
  const forms = [secret, encodeURIComponent(secret), encodeURIComponent(encodeURIComponent(secret))];
  forms.push(...forms.map((f) => f.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())));
  for (const form of forms) {
    for (let i = 0; i + 6 <= form.length; i += 3) {
      const piece = form.slice(i, i + 6);
      assert.equal(shownText.includes(piece), false, `${what} shows part of the secret (${piece.slice(0, 2)}...)`);
    }
  }
}

// ---- 1. the Bearer token ------------------------------------------------------------------------

test('bearerProblem refuses exactly what a header cannot carry, and never shows the token', () => {
  for (const fine of [
    APP_TOKEN,
    `${APP_TOKEN}\n`, // a token read from a file: fetch strips the line break
    `  ${APP_TOKEN}\t`,
    'eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiI0MiJ9.c2ln',
    `${APP_TOKEN}\u00e9`, // Latin-1 travels in a header
    'x',
  ]) {
    assert.equal(text.bearerProblem(fine), null, JSON.stringify(fine.slice(-4)));
    assert.equal(text.bearerHeader(fine), `Bearer ${fine}`);
  }
  for (const [bad, says] of [
    [`${APP_TOKEN}\u0000tail`, /a NUL character/],
    [`${APP_TOKEN}\nsecond-value-read-as-one`, /a line break inside it/],
    [`${APP_TOKEN}\r\nX-Injected: 1`, /a line break inside it/],
    [`\ufeff${APP_TOKEN}`, /above U\+00FF/],
    [`${APP_TOKEN}\u2028x`, /above U\+00FF/],
  ]) {
    const problem = text.bearerProblem(bad);
    assert.match(problem, says);
    assertGone('the problem', problem, APP_TOKEN);
    assert.throws(
      () => text.bearerHeader(bad),
      (error) => {
        assert.ok(error instanceof CrowdyProtocolError);
        assert.equal(error.cause, undefined, 'no cause: nothing else was asked');
        assert.equal(text.wasNotSent(error), true);
        assertGone('the error', everythingShown(error), APP_TOKEN);
        assert.match(error.message, /^the request was not sent: its Bearer token cannot travel in an HTTP header\./);
        return true;
      },
    );
  }
  assert.equal(text.wasNotSent(new CrowdyProtocolError({ message: 'another' })), false);
  assert.equal(text.wasNotSent(null), false);
});

function clientWithFetch(fetchImpl, extra = {}) {
  const logged = [];
  const log = (...args) => logged.push(args.map((a) => (a instanceof Error ? everythingShown(a) : inspect(a))).join(' '));
  const client = createCrowdyClient({
    httpUrl: 'https://ck.example.test',
    wsUrl: 'wss://ck.example.test',
    fetch: fetchImpl,
    logger: { debug: log, info: log, warn: log, error: log },
    ...extra,
  });
  return { client, logged };
}

test('a client whose token cannot travel in a header sends nothing, shows nothing, and counts nothing', async (t) => {
  const calls = [];
  const { client, logged } = clientWithFetch(async (url, init) => {
    calls.push(init.headers);
    return new Response('{"data":{"__typename":"Query"}}', { status: 200, headers: { 'content-type': 'application/json' } });
  });
  t.after(() => client.close());
  const unreachable = [];
  client.graphql.setUnreachableHandler(1, (gone) => void unreachable.push(gone));

  const bad = `${APP_TOKEN}\nX-Second: line`;
  client.setToken(bad);
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(client.graphql.query('{ __typename }'), (error) => {
      assert.ok(error instanceof CrowdyProtocolError, 'a request that was never sent is no network error');
      assert.ok(error instanceof CrowdyError);
      assert.equal(error instanceof CrowdyNetworkError, false);
      assert.equal(gotNoAnswer(error), false, 'it says nothing about the endpoint');
      assertGone('the error', everythingShown(error), APP_TOKEN);
      return true;
    });
  }
  assert.equal(calls.length, 0, 'fetch was never called');
  assert.deepEqual(unreachable, [], 'five such requests are not five requests the endpoint did not answer');
  assertGone('the log', logged.join('\n'), APP_TOKEN);

  // A request's own bearer is held to the same rule.
  client.setToken(APP_TOKEN);
  await assert.rejects(client.graphql.query('{ __typename }', {}, { bearer: `${APP_TOKEN}\u0000` }), CrowdyProtocolError);
  assert.equal(calls.length, 0);

  // And the count was left as it was: one real failure after them still calls the handler.
  const { client: failing } = clientWithFetch(async () => {
    throw new TypeError('fetch failed');
  });
  t.after(() => failing.close());
  const gone = [];
  failing.graphql.setUnreachableHandler(2, (g) => void gone.push(g));
  failing.setToken(APP_TOKEN);
  await assert.rejects(failing.graphql.query('{ __typename }'), CrowdyNetworkError);
  failing.setToken(bad);
  await assert.rejects(failing.graphql.query('{ __typename }'), CrowdyProtocolError);
  failing.setToken(APP_TOKEN);
  await assert.rejects(failing.graphql.query('{ __typename }'), CrowdyNetworkError);
  assert.equal(gone.length, 1, 'the request that was not sent neither added to the count nor started it again');
  assert.equal(gone[0].failures, 2);
});

test('a token fetch accepts is sent exactly as it was', async (t) => {
  const sent = [];
  const { client } = clientWithFetch(async (url, init) => {
    sent.push(init.headers.Authorization);
    return new Response('{"data":{"__typename":"Query"}}', { status: 200, headers: { 'content-type': 'application/json' } });
  });
  t.after(() => client.close());
  for (const token of [APP_TOKEN, `${APP_TOKEN}\n`, ` ${APP_TOKEN}`]) {
    client.setToken(token);
    await client.graphql.query('{ __typename }');
    assert.equal(sent.at(-1), `Bearer ${token}`, 'the header is the one 18.44.0 built');
  }
});

test('what an HTTP client says of a request it refused is kept without the token', async (t) => {
  // A fetch a caller supplies can refuse a header for its own reasons, and quote it.
  const { client, logged } = clientWithFetch(async (url, init) => {
    throw new TypeError(`Headers.append: "${init.headers.Authorization}" is an invalid header value.`);
  });
  t.after(() => client.close());
  client.setToken(APP_TOKEN);
  await assert.rejects(client.graphql.query('{ __typename }'), (error) => {
    assert.ok(error instanceof CrowdyNetworkError, 'still a network error: the client did not answer');
    assert.match(error.message, /is an invalid header value/);
    assert.match(error.message, /<token>/);
    assertGone('the error and its cause', everythingShown(error), APP_TOKEN);
    return true;
  });
  assertGone('the log', logged.join('\n'), APP_TOKEN);

  // An ordinary failure keeps its cause as it was: the same object.
  const failure = new TypeError('fetch failed');
  const { client: plain } = clientWithFetch(async () => {
    throw failure;
  });
  t.after(() => plain.close());
  plain.setToken(APP_TOKEN);
  await assert.rejects(plain.graphql.query('{ __typename }'), (error) => {
    assert.equal(error.cause, failure);
    assert.equal(error.message, 'Network error: TypeError: fetch failed');
    return true;
  });
});

test('the balancer-cookie request and the re-discovery question hold the same rule', async (t) => {
  const bad = `${APP_TOKEN}\r\nmore`;
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (...args) => {
    calls.push(args);
    return new Response('{}', { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  await assert.rejects(
    new LbCookieStore().primeFromGraphql({ endpoint: 'https://ck.example.test/graphql', token: bad }),
    (error) => {
      assert.ok(error instanceof CrowdyProtocolError);
      assertGone('the error', everythingShown(error), APP_TOKEN);
      return true;
    },
  );
  assert.equal(calls.length, 0);

  const warned = [];
  const rediscover = createBootstrapRediscover({
    discoveryUrl: 'https://ck.example.test',
    getToken: () => bad,
    appId: '7',
    fetchImpl: async (...args) => {
      calls.push(args);
      return new Response('{}', { status: 200 });
    },
    logger: { warn: (message) => warned.push(String(message)) },
  });
  assert.equal(await rediscover(), null, 'never fatal: the client stays where it is');
  assert.equal(calls.length, 0);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /the request was not sent/);
  assertGone('the warning', warned.join('\n'), APP_TOKEN);

  // A fetch that quotes the header in its own error: the warning is the error without the token.
  const quoted = [];
  const quoting = createBootstrapRediscover({
    discoveryUrl: 'https://ck.example.test',
    getToken: () => APP_TOKEN,
    appId: '7',
    fetchImpl: async (url, init) => {
      throw new TypeError(`invalid header "${init.headers.authorization}"`);
    },
    logger: { warn: (message) => quoted.push(String(message)) },
  });
  assert.equal(await quoting(), null);
  assert.match(quoted[0], /invalid header "Bearer <token>"/);
  assertGone('the warning', quoted.join('\n'), APP_TOKEN);
});

// ---- 2. the connect token ------------------------------------------------------------------------

test('withoutSecret finds the secret as it is and percent-encoded to any depth, in either case', () => {
  const once = encodeURIComponent(CONNECT_TOKEN);
  const twice = encodeURIComponent(once);
  const thrice = encodeURIComponent(twice);
  const lower = (s) => s.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
  // What a stricter encoder writes: every character that is not a letter or a digit.
  const strict = Array.from(CONNECT_TOKEN, (c) => (/[A-Za-z0-9]/.test(c) ? c : `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)).join('');
  // Half as it is, half encoded: what a log that cut and joined two forms holds.
  const mixed = CONNECT_TOKEN.slice(0, 9) + encodeURIComponent(CONNECT_TOKEN.slice(9));
  for (const [name, form] of Object.entries({ raw: CONNECT_TOKEN, once, twice, thrice, 'lower-case once': lower(once), 'lower-case twice': lower(twice), strict, 'strict lower': lower(strict), mixed })) {
    const said = `GET /v1/connect?token=${form} refused; saw "${form}" twice`;
    const clean = text.withoutSecret(said, CONNECT_TOKEN);
    assert.equal(clean, 'GET /v1/connect?token=<token> refused; saw "<token>" twice', name);
    assertGone(name, clean, CONNECT_TOKEN);
  }
  // Text without the secret is returned as it is, the same string.
  const plain = 'access ended: app access suspended for user 42 (100% sure)';
  assert.equal(text.withoutSecret(plain, CONNECT_TOKEN), plain);
  // A short secret is not searched for: it would match ordinary text.
  assert.equal(text.withoutSecret('the cat sat', 'cat'), 'the cat sat');
  assert.equal(text.withoutSecret('abc', null), 'abc');
  assert.equal(text.withoutSecret('abc', ''), 'abc');
  // A secret next to text that looks like the start of it.
  assert.equal(text.withoutSecret(`cK+7${CONNECT_TOKEN}cK+7`, CONNECT_TOKEN), 'cK+7<token>cK+7');
  // Bounded work on text made to be read many ways.
  const hostile = '%25'.repeat(4000) + '25'.repeat(2000);
  const started = Date.now();
  text.withoutSecret(hostile, '%'.repeat(40));
  assert.ok(Date.now() - started < 2_000, 'a hostile text does not make the scrub run away');
});

test('withoutTokenQuery takes out what follows token= however the parameter was written', () => {
  for (const [said, clean] of [
    ['wss://h/v1/connect?token=abcDEF123 refused', 'wss://h/v1/connect?token=<token> refused'],
    ['x?a=1&token=abcDEF123&b=2', 'x?a=1&token=<token>&b=2'],
    ['x?a=1&amp;token=abcDEF123"', 'x?a=1&amp;token=<token>"'],
    ['u=wss%3A%2F%2Fh%2Fv1%2Fconnect%3Ftoken%3DabcDEF123 end', 'u=wss%3A%2F%2Fh%2Fv1%2Fconnect%3Ftoken%3D<token> end'],
    ['u=%253Ftoken%253DabcDEF123', 'u=%253Ftoken%253D<token>'],
    ['u=%3ftoken%3dabcDEF123', 'u=%3ftoken%3d<token>'],
    ['a%26token%3DabcDEF123', 'a%26token%3D<token>'],
    ['?TOKEN=abcDEF123', '?TOKEN=<token>'],
    ['no parameter here: token count 3', 'no parameter here: token count 3'],
  ]) {
    assert.equal(text.withoutTokenQuery(said), clean);
  }
});

test('shown scrubs before it cuts, so a token at the cut is not shown in part', () => {
  const body = `${'x'.repeat(480)} ${CONNECT_TOKEN} and more`;
  const cut = text.shown(body, CONNECT_TOKEN, 500);
  assert.equal(cut.length <= 500, true);
  assertGone('the cut text', cut, CONNECT_TOKEN);
  assert.equal(cut.endsWith('<token> and more'), true);
  // The mutation this guards against: cut first, then scrub.
  const cutFirst = text.withoutSecret(body.slice(0, 500), CONNECT_TOKEN);
  assert.equal(cutFirst.includes(CONNECT_TOKEN.slice(0, 12)), true, 'cutting first shows the start of the token');
});

/** An HTTP server that refuses every upgrade with `status` and `body`. */
async function refusingGateway(status, body) {
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    const bytes = Buffer.from(body(req));
    socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Type: text/plain\r\nContent-Length: ${bytes.length}\r\nConnection: close\r\n\r\n${bytes}`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `ws://127.0.0.1:${server.address().port}` };
}

test('a refused upgrade whose body quotes the connect URL is reported without the token', async (t) => {
  for (const quote of [
    (req) => `no session for ${req.url}`, // the request line, as the socket sent it (encoded once)
    () => `no session for /v1/connect?token=${CONNECT_TOKEN}`,
    () => `no session for ${encodeURIComponent(`/v1/connect?token=${encodeURIComponent(CONNECT_TOKEN)}`)}`,
    // The token starts just before the 500th character: cutting first would show its start.
    () => `${'p'.repeat(470)} token ${CONNECT_TOKEN} trailing words`,
    () => `${'p'.repeat(470)} ${encodeURIComponent(CONNECT_TOKEN).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())} trailing words`,
  ]) {
    const gw = await refusingGateway(401, quote);
    t.after(() => gw.server.close());
    await assert.rejects(ExecConnection.open(gw.url, CONNECT_TOKEN, { WebSocket }), (error) => {
      assert.ok(error instanceof CrowdyExecError);
      assert.equal(error.status, 'Denied');
      assert.match(error.message, /^Denied: the gateway refused the connection \(HTTP 401: /);
      assertGone('the refusal', everythingShown(error), CONNECT_TOKEN);
      return true;
    });
  }
  // A body that arrives in two pieces, the first ending inside the token and past the 500
  // characters that are shown: the rest is read before anything is scrubbed or cut.
  const slow = http.createServer();
  slow.on('upgrade', (req, socket) => {
    const body = `${'p'.repeat(480)} ${CONNECT_TOKEN} trailing words`;
    socket.write(`HTTP/1.1 401 Refused\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body.slice(0, 505)}`);
    setTimeout(() => socket.end(body.slice(505)), 60);
  });
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));
  t.after(() => slow.close());
  await assert.rejects(ExecConnection.open(`ws://127.0.0.1:${slow.address().port}`, CONNECT_TOKEN, { WebSocket }), (error) => {
    assert.match(error.message, /^Denied: the gateway refused the connection \(HTTP 401: p+ <token>/);
    assertGone('the refusal in two pieces', everythingShown(error), CONNECT_TOKEN);
    return true;
  });

  // A body that quotes nothing is reported as it was.
  const plain = await refusingGateway(429, () => 'too many sessions for this player (16)');
  t.after(() => plain.server.close());
  await assert.rejects(ExecConnection.open(plain.url, CONNECT_TOKEN, { WebSocket }), (error) => {
    assert.equal(error.message, 'Unavailable: the gateway refused the connection (HTTP 429: too many sessions for this player (16))');
    return true;
  });
});

async function closingGateway() {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const sockets = [];
  wss.on('connection', (ws) => sockets.push(ws));
  return { wss, sockets, url: `ws://127.0.0.1:${wss.address().port}` };
}
const until = async (what, done) => {
  for (let i = 0; i < 200; i += 1) {
    if (done()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
};

test('a close reason that quotes the connect token reaches no error and no listener with it', async (t) => {
  // A close reason holds 123 bytes at most, so a short token is quoted here.
  const token = 'q+R/7=' + 'Lm2'.repeat(6);
  for (const [code, reason] of [
    [4403, `access ended for ?token=${token}`],
    [4403, `ended ${encodeURIComponent(token)} now`],
    [4403, `ended ${encodeURIComponent(encodeURIComponent(token)).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())}`],
    [4401, `bad token ${token}`],
  ]) {
    const gw = await closingGateway();
    t.after(() => gw.wss.close());
    const connection = await ExecConnection.open(gw.url, token, { WebSocket, callTimeoutMs: 2_000 });
    t.after(() => connection.close());
    const heard = [];
    connection.onAccessEnded((r) => heard.push(r));
    await until('the socket', () => gw.sockets.length === 1);
    const call = connection.call('arena', 'm1', 'state', {});
    gw.sockets[0].close(code, reason);
    await assert.rejects(call, (error) => {
      assert.ok(error instanceof CrowdyExecError);
      assert.equal(error.status, 'Denied');
      assert.match(error.message, new RegExp(`^Denied: the gateway closed the connection \\(${code}: `));
      assert.match(error.message, /<token>/);
      assertGone('the error', everythingShown(error), token);
      return true;
    });
    if (code === 4403) {
      await until('the listener', () => heard.length === 1);
      assert.match(heard[0], /<token>/);
      assertGone('what the listener was told', heard.join('\n'), token);
    }
  }

  // A reason that quotes nothing reaches the listener and the error exactly as it was sent.
  const gw = await closingGateway();
  t.after(() => gw.wss.close());
  const connection = await ExecConnection.open(gw.url, token, { WebSocket, callTimeoutMs: 2_000 });
  const heard = [];
  connection.onAccessEnded((r) => heard.push(r));
  await until('the socket', () => gw.sockets.length === 1);
  const call = connection.call('arena', 'm1', 'state', {});
  gw.sockets[0].close(4403, 'access ended:  app access suspended for user 42');
  await assert.rejects(call, (error) => {
    assert.equal(error.message, 'Denied: the gateway closed the connection (4403: access ended:  app access suspended for user 42)');
    return true;
  });
  await until('the listener', () => heard.length === 1);
  assert.deepEqual(heard, ['access ended:  app access suspended for user 42']);
});

test('a failed send keeps its exception unless that quotes the connect token', async (t) => {
  const token = 'h+T/4=' + 'Vx8'.repeat(8);
  let failWith = null;
  class FailingSend extends WebSocket {
    send(...args) {
      if (failWith) throw failWith;
      return super.send(...args);
    }
  }
  const gw = await closingGateway();
  t.after(() => gw.wss.close());
  const connection = await ExecConnection.open(gw.url, token, { WebSocket: FailingSend, callTimeoutMs: 1_000 });
  t.after(() => connection.close());

  failWith = new Error('socket is not open');
  await assert.rejects(connection.call('arena', 'm1', 'state', {}), (error) => {
    assert.equal(error.message, 'Unavailable: sending to the execution host failed');
    assert.equal(error.cause, failWith, 'the exception itself, as before');
    return true;
  });
  failWith = new Error(`cannot write to ${gw.url}/v1/connect?token=${encodeURIComponent(token)}`);
  await assert.rejects(connection.call('arena', 'm1', 'state', {}), (error) => {
    assert.notEqual(error.cause, failWith);
    assert.match(error.cause.message, /token=<token>/);
    assertGone('the error', everythingShown(error), token);
    return true;
  });
});

// ---- 3. a socket that opened somewhere else ------------------------------------------------------

test('socketWentElsewhere compares scheme, host and path, and judges nothing it cannot read', () => {
  const asked = 'wss://gw.example.test/v1/connect?token=abc';
  for (const [url, elsewhere] of [
    [asked, false],
    ['wss://gw.example.test/v1/connect?token=other', false], // the query is not compared
    ['wss://GW.example.test:443/v1/connect', false],
    ['wss://gw.example.test/v1/connect/', true],
    ['wss://other.example.test/v1/connect?token=abc', true],
    ['ws://gw.example.test/v1/connect?token=abc', true],
    ['wss://gw.example.test:8443/v1/connect', true],
    ['wss://gw.example.test/elsewhere', true],
    ['', false],
    ['not a url', false],
    [undefined, false],
  ]) {
    assert.equal(socketWentElsewhere({ url }, asked), elsewhere, String(url));
  }
  assert.equal(socketWentElsewhere(null, asked), false);
  assert.equal(socketWentElsewhere({}, asked), false);
  assertGone('the text', SOCKET_WENT_ELSEWHERE, 'elsewhere.example');
});

/** A gateway that answers every upgrade with a redirect to `target`. */
async function redirectingGateway(target) {
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    socket.end(`HTTP/1.1 302 Found\r\nLocation: ${target()}${req.url}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `ws://127.0.0.1:${server.address().port}` };
}

test('a hub connection sends nothing on a socket whose class followed a redirect', async (t) => {
  const other = await closingGateway();
  t.after(() => other.wss.close());
  const frames = [];
  other.wss.on('connection', (ws) => ws.on('message', (data) => frames.push(data)));
  const gw = await redirectingGateway(() => other.url);
  t.after(() => gw.server.close());

  // The default socket follows nothing: the connection fails, as before.
  await assert.rejects(ExecConnection.open(gw.url, CONNECT_TOKEN, { WebSocket }), CrowdyExecError);
  assert.equal(other.sockets.length, 0);

  // A class a caller supplies that does follow.
  class Following extends WebSocket {
    constructor(url) {
      super(url, { followRedirects: true });
    }
  }
  await assert.rejects(ExecConnection.open(gw.url, CONNECT_TOKEN, { WebSocket: Following }), (error) => {
    assert.ok(error instanceof CrowdyExecError);
    assert.equal(error.status, 'Unavailable');
    assert.equal(error.message, `Unavailable: ${SOCKET_WENT_ELSEWHERE}`);
    assert.equal(error.message.includes(String(other.wss.address().port)), false, 'it never names where');
    return true;
  });
  await until('the other server to see the socket', () => other.sockets.length === 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(frames.length, 0, 'no frame was sent to the address the redirect named');
});

test('a subscription sends no connection_init on a socket that opened somewhere else', async (t) => {
  class Elsewhere {
    static instances = [];
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url, protocol) {
      // What a class that followed a redirect reports.
      this.url = Elsewhere.goes ? 'wss://elsewhere.example.test/graphql' : url;
      this.protocol = typeof protocol === 'string' ? protocol : protocol?.[0];
      this.readyState = 0;
      this.sent = [];
      this.closedWith = null;
      Elsewhere.instances.push(this);
      setTimeout(() => {
        this.readyState = 1;
        this.onopen?.({});
      }, 0);
    }
    send(data) {
      const message = JSON.parse(data);
      this.sent.push(message);
      if (message.type === 'connection_init') this.onmessage?.({ data: JSON.stringify({ type: 'connection_ack' }) });
    }
    close(code = 1000, reason = '') {
      this.readyState = 3;
      this.closedWith = code;
      this.onclose?.({ code, reason, wasClean: true });
    }
  }
  const warned = [];
  const errors = [];
  const make = () =>
    new RealtimeClient(
      {
        wsUrl: 'wss://ck-api.example.test/graphql',
        webSocketImpl: Elsewhere,
        retryAttempts: 0,
        binaryTransport: false,
        logger: { warn: (m) => warned.push(String(m)), error: () => {}, info: () => {}, debug: () => {} },
      },
      { getToken: () => APP_TOKEN, onChange: () => () => {} },
    );

  Elsewhere.goes = true;
  const realtime = make();
  const off = realtime.subscribe({ error: (e) => errors.push(e) }, '7');
  t.after(() => {
    off();
    realtime.close();
  });
  await until('the socket to open and be closed', () => Elsewhere.instances.some((s) => s.closedWith !== null));
  await new Promise((r) => setTimeout(r, 50));
  for (const socket of Elsewhere.instances) {
    assert.deepEqual(socket.sent, [], 'nothing was sent: the token stays here');
    assert.equal(socket.closedWith, 4499);
  }
  assert.equal(warned.includes(SOCKET_WENT_ELSEWHERE), true);
  assertGone('the warnings', warned.join('\n'), APP_TOKEN);

  // The same class reporting the address it was given is used as before.
  Elsewhere.goes = false;
  Elsewhere.instances = [];
  const fine = make();
  const offFine = fine.subscribe({}, '7');
  t.after(() => {
    offFine();
    fine.close();
  });
  await until('connection_init', () => Elsewhere.instances.at(-1)?.sent.some((m) => m.type === 'connection_init'));
  const init = Elsewhere.instances.at(-1).sent.find((m) => m.type === 'connection_init');
  assert.equal(init.payload.Authorization, `Bearer ${APP_TOKEN}`);
});
