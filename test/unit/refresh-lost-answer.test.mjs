/**
 * A refresh whose answer never arrives is sent again (18.42.0, Application API v2.95.0).
 *
 * From v2.95.0 the old app token stays valid for a minute after a refresh, and a refresh sent
 * again with it in that minute answers the same new token. So `portal.refresh` sends a
 * refresh again when no answer came (a network failure, a timeout, a gateway's 502, 503 or
 * 504), with the token it still holds, up to twice. A refusal is an answer and is sent once.
 * It is the one mutation the SDK sends again.
 *
 * A stub `fetch` stands in for the API, so each case reads the requests the SDK really sends.
 */
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'graphql';

const sdk = await import('../../dist/index.js');
const { createCrowdyClient, CrowdyGraphQLError, CrowdyHttpError, CrowdyNetworkError, CrowdyTimeoutError } = sdk;
const { APP_TOKEN_REFRESH_RESEND_WAITS_MS } = await import('../../dist/domains/portal.js');
const { gotNoAnswer, isDroppedRead } = await import('../../dist/dropped-read.js');

const OLD_TOKEN = 'o'.repeat(64);
const NEW_TOKEN = 'n'.repeat(64);

const ANSWER = {
  token: NEW_TOKEN,
  gameTokenId: '9002',
  userId: '4242',
  appId: '7',
  expiresAt: '2026-12-01T12:30:00.000Z',
  applicationApiUrl: null,
  applicationApiWsUrl: null,
  gameApiUrl: null,
  gameApiWsUrl: null,
  discoveryUrl: null,
  launchUrl: null,
  runtimeGate: { status: 'ACTIVE', reason: null },
};

const ok = (data) => new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
const refused = (code, extensions = {}) =>
  new Response(JSON.stringify({ errors: [{ message: 'refused', extensions: { code, ...extensions } }], data: null }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
const gateway = (status, body = '<html>Bad Gateway</html>') => new Response(body, { status });

/**
 * A game client holding the old token. `script` is what each request meets, in order: a
 * `Response`, an `Error` to throw (a network failure), or `'hang'` (no answer until the
 * client's timeout aborts the request).
 */
function gameClient(t, script, config = {}) {
  const requests = [];
  const client = createCrowdyClient({
    httpUrl: 'https://ck.example.test',
    wsUrl: 'wss://ck.example.test',
    ...config,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const op = parse(body.query).definitions.find((d) => d.kind === 'OperationDefinition');
      requests.push({
        authorization: new Headers(init.headers).get('authorization'),
        operation: op.name?.value,
        variables: body.variables,
      });
      const next = script.shift();
      if (next === 'hang') {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const aborted = new Error('This operation was aborted');
            aborted.name = 'AbortError';
            reject(aborted);
          });
        });
      }
      if (next instanceof Error) throw next;
      assert.ok(next instanceof Response, 'the script ran out');
      return next;
    },
  });
  client.setToken(OLD_TOKEN);
  t.after(() => client.close());
  return { client, requests };
}

/** Makes the waits between resends pass at once, and returns the waits that were asked for. */
function skipResendWaits(t) {
  const real = globalThis.setTimeout;
  const waits = [];
  const mocked = mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (APP_TOKEN_REFRESH_RESEND_WAITS_MS.includes(ms)) {
      waits.push(ms);
      return real(fn, 0, ...args);
    }
    return real(fn, ms, ...args);
  });
  t.after(() => mocked.mock.restore());
  return waits;
}

test('a refresh that got no answer is sent again with the same token, and the new token is stored', async (t) => {
  const waits = skipResendWaits(t);
  const { client, requests } = gameClient(t, [new TypeError('fetch failed'), ok({ refreshAppToken: ANSWER })]);

  const refreshed = await client.portal.refresh();
  assert.equal(refreshed.token, NEW_TOKEN);
  assert.equal(refreshed.gameTokenId, '9002');
  assert.equal(client.getToken(), NEW_TOKEN);

  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.operation, 'RefreshAppToken');
    assert.equal(request.authorization, `Bearer ${OLD_TOKEN}`, 'the resend carries the token still held');
  }
  assert.deepEqual(waits, [500]);
});

test('it is sent again after a timeout and after a gateway\u2019s 502, 503 or 504', async (t) => {
  const waits = skipResendWaits(t);
  for (const lost of ['hang', gateway(502), gateway(503, ''), gateway(504)]) {
    const { client, requests } = gameClient(t, [lost, ok({ refreshAppToken: ANSWER })], { timeout: 25 });
    const refreshed = await client.portal.refresh();
    assert.equal(refreshed.token, NEW_TOKEN);
    assert.equal(client.getToken(), NEW_TOKEN);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].authorization, `Bearer ${OLD_TOKEN}`);
  }
  assert.deepEqual(waits, [500, 500, 500, 500]);
});

test('it is sent again twice at most, 0.5 and 2 seconds apart, and then the last failure is thrown', async (t) => {
  assert.deepEqual([...APP_TOKEN_REFRESH_RESEND_WAITS_MS], [500, 2_000]);
  const waits = skipResendWaits(t);
  const { client, requests } = gameClient(
    t,
    [new TypeError('fetch failed'), gateway(503), 'hang', ok({ refreshAppToken: ANSWER })],
    { timeout: 25 },
  );

  const error = await client.portal.refresh().catch((e) => e);
  assert.ok(error instanceof CrowdyTimeoutError, 'the last failure');
  assert.equal(requests.length, 3);
  assert.deepEqual(waits, [500, 2_000]);
  // Nothing was stored: the old token is still the session's, and the caller may refresh again.
  assert.equal(client.getToken(), OLD_TOKEN);
  assert.equal((await client.portal.refresh()).token, NEW_TOKEN);
  assert.equal(requests[3].authorization, `Bearer ${OLD_TOKEN}`);
});

test('a native client\u2019s resend names the same server', async (t) => {
  skipResendWaits(t);
  const server = { ip4: '203.0.113.7', clientPort: 9091 };
  const { client, requests } = gameClient(t, [
    new TypeError('fetch failed'),
    ok({ refreshAppToken: { ...ANSWER, authorizedServer: server } }),
  ]);
  const refreshed = await client.portal.refresh(server);
  assert.deepEqual(refreshed.authorizedServer, server);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.operation, 'RefreshAppTokenOnServer');
    assert.deepEqual(request.variables, { currentServer: server });
    assert.equal(request.authorization, `Bearer ${OLD_TOKEN}`);
  }
});

test('a refusal is an answer: it is thrown at once and never sent again', async (t) => {
  const waits = skipResendWaits(t);
  const refusals = [
    refused('UNAUTHENTICATED'),
    refused('FORBIDDEN'),
    refused('LEGAL_ACCEPTANCE_REQUIRED', { missingDocuments: [] }),
    refused('EMAIL_CONFIRMATION_REQUIRED'),
    // The platform is busy: the wait is the caller's to make, with the hint it was given.
    refused('PLATFORM_BUSY', { blame: 'PLATFORM', retryable: true, retryAfterMs: 1_200 }),
    // A status that is the API's own, and a gateway status whose body carries the API's errors.
    new Response('Too Many Requests', { status: 429 }),
    new Response('Internal Server Error', { status: 500 }),
    new Response(JSON.stringify({ errors: [{ message: 'busy', extensions: { code: 'PLATFORM_BUSY' } }] }), { status: 503 }),
  ];
  for (const refusal of refusals) {
    const { client, requests } = gameClient(t, [refusal, ok({ refreshAppToken: ANSWER })]);
    const error = await client.portal.refresh().catch((e) => e);
    assert.ok(error instanceof CrowdyGraphQLError || error instanceof CrowdyHttpError, String(error));
    assert.equal(requests.length, 1, `sent once (${error.code ?? error.status})`);
    assert.equal(client.getToken(), OLD_TOKEN);
  }
  assert.deepEqual(waits, []);
});

test('a refusal of the resend is thrown: after the minute the old token is refused', async (t) => {
  skipResendWaits(t);
  const { client, requests } = gameClient(t, [new TypeError('fetch failed'), refused('UNAUTHENTICATED')]);
  const error = await client.portal.refresh().catch((e) => e);
  assert.ok(error instanceof CrowdyGraphQLError);
  assert.equal(error.code, 'UNAUTHENTICATED');
  assert.equal(requests.length, 2);
  assert.equal(client.getToken(), OLD_TOKEN);
});

test('it is not sent again once the session\u2019s token changed while it waited', async (t) => {
  // A sign-out, or another sign-in, during the wait: the resend would refresh another token.
  for (const next of [null, 'x'.repeat(64)]) {
    const real = globalThis.setTimeout;
    let client;
    const mocked = mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      if (ms === 500) client.setToken(next);
      return real(fn, ms === 500 ? 0 : ms, ...args);
    });
    try {
      const made = gameClient(t, [new TypeError('fetch failed'), ok({ refreshAppToken: ANSWER })]);
      client = made.client;
      const error = await client.portal.refresh().catch((e) => e);
      assert.ok(error instanceof CrowdyNetworkError, 'the first failure is thrown');
      assert.equal(made.requests.length, 1);
      assert.equal(client.getToken(), next);
    } finally {
      mocked.mock.restore();
    }
  }
});

test('refreshGameplayToken\u2019s refresh is sent again the same way', async (t) => {
  const waits = skipResendWaits(t);
  const { client, requests } = gameClient(t, [new TypeError('fetch failed'), ok({ refreshAppToken: ANSWER })]);
  // No UDP proxy to rotate around: the two ends of the rotation are stubbed.
  client.udp.waitForInFlightActorUpdates = async () => {};
  client.udp.disconnect = async () => true;
  client.udp.connect = async () => ({ connected: true });
  const refreshed = await client.refreshGameplayToken();
  assert.equal(refreshed.token, NEW_TOKEN);
  assert.equal(client.getToken(), NEW_TOKEN);
  assert.equal(requests.length, 2);
  assert.deepEqual(waits, [500]);
});

test('gotNoAnswer: a network failure, a timeout, a gateway\u2019s 502, 503 or 504 without GraphQL errors, and nothing else', () => {
  assert.equal(gotNoAnswer(new CrowdyNetworkError(new TypeError('fetch failed'))), true);
  assert.equal(gotNoAnswer(new CrowdyTimeoutError(60_000)), true);
  for (const status of [502, 503, 504]) {
    assert.equal(gotNoAnswer(new CrowdyHttpError(status, '<html>gateway</html>')), true, String(status));
    assert.equal(gotNoAnswer(new CrowdyHttpError(status, '')), true, `${status} with no body`);
    assert.equal(
      gotNoAnswer(new CrowdyHttpError(status, JSON.stringify({ errors: [{ message: 'x', extensions: { code: 'PLATFORM_BUSY' } }] }))),
      false,
      `${status} with the API's errors`,
    );
  }
  for (const status of [400, 401, 403, 404, 429, 500, 501]) {
    assert.equal(gotNoAnswer(new CrowdyHttpError(status, 'no')), false, String(status));
  }
  const busy = new sdk.CrowdyUserCodeFaultError([
    { message: 'busy', extensions: { code: 'PLATFORM_BUSY', blame: 'PLATFORM', retryable: true, retryAfterMs: 900 } },
  ]);
  // A dropped read reads again on PLATFORM_BUSY; a refresh does not send again on it.
  assert.equal(isDroppedRead(busy), true);
  assert.equal(gotNoAnswer(busy), false);
  assert.equal(gotNoAnswer(new CrowdyGraphQLError([{ message: 'no', extensions: { code: 'UNAUTHENTICATED' } }])), false);
  assert.equal(gotNoAnswer(new Error('x')), false);
  assert.equal(gotNoAnswer(null), false);
});
