/**
 * The client uses the address a token refresh answers (18.42.0, Application API v2.95.1).
 *
 * From v2.95.1 a refresh is answered with the address of the instance that answered it
 * while that instance stays in service. So the address in a refresh answer differs from the
 * endpoint in use in two cases only: the instance is about to be removed, or the client
 * called through the shared origin. A client that uses the address each refresh answers
 * leaves an instance before it is removed.
 *
 * What the client does with it: requests go to the answered address from the next request
 * on, and the realtime connection opens there next. A refresh closes nothing: while a
 * realtime connection is wanted, requests and the connection both stay.
 *
 * Also here, from the security review of the branch: every send of one refresh goes to the
 * endpoint its first send went to, and the answered address is used only once the answer is
 * in hand.
 */
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { parse } from 'graphql';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const sdk = await import('../../dist/index.js');
const { createCrowdyClient, CrowdyNetworkError } = sdk;
const { PortalAPI, APP_TOKEN_REFRESH_RESEND_WAITS_MS } = await import('../../dist/domains/portal.js');

const SHARED = 'https://ck.example.test';
const ONE = 'https://ck-api-1.example.test';
const TWO = 'https://ck-api-2.example.test';
const OLD_TOKEN = 'o'.repeat(64);
const NEW_TOKEN = 'n'.repeat(64);

const answer = (applicationApiUrl, applicationApiWsUrl = applicationApiUrl?.replace(/^http/, 'ws') ?? null) => ({
  token: NEW_TOKEN,
  gameTokenId: '9002',
  userId: '4242',
  appId: '7',
  expiresAt: '2026-12-01T12:30:00.000Z',
  applicationApiUrl,
  applicationApiWsUrl,
  gameApiUrl: applicationApiUrl,
  gameApiWsUrl: applicationApiWsUrl,
  discoveryUrl: SHARED,
  launchUrl: null,
  runtimeGate: { status: 'ACTIVE', reason: null },
});

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** A game client on instance ONE. `respond(request)` answers each request, or throws. */
function gameClient(t, respond, config = {}) {
  const requests = [];
  const logs = [];
  const say = (level) => (...args) => logs.push(`${level}: ${args.map(String).join(' ')}`);
  const client = createCrowdyClient({
    httpUrl: ONE,
    wsUrl: 'wss://ck-api-1.example.test',
    logger: { warn: say('warn'), info: say('info'), debug: say('debug'), error: say('error') },
    ...config,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      const op = parse(body.query).definitions.find((d) => d.kind === 'OperationDefinition');
      const request = {
        host: new URL(String(url)).host,
        url: String(url),
        field: op.selectionSet.selections[0].name.value,
        authorization: new Headers(init.headers).get('authorization'),
      };
      requests.push(request);
      const out = respond(request, requests.length);
      if (out instanceof Error) throw out;
      return json(out);
    },
  });
  client.setToken(OLD_TOKEN);
  t.after(() => client.close());
  return { client, requests, logs };
}

const refreshing = (applicationApiUrl, wsUrl) => (request) =>
  request.field === 'refreshAppToken' ? { data: { refreshAppToken: answer(applicationApiUrl, wsUrl) } } : { data: { ping: true } };

test('a refresh that names another address moves the requests to it, and the realtime address with them', async (t) => {
  const { client, requests, logs } = gameClient(t, refreshing(TWO, 'wss://ck-api-2.example.test'));

  const refreshed = await client.portal.refresh();
  assert.equal(refreshed.applicationApiUrl, TWO);
  assert.equal(client.getToken(), NEW_TOKEN);
  // The refresh itself went to the endpoint in use.
  assert.equal(requests[0].url, `${ONE}/graphql`);
  assert.equal(requests[0].authorization, `Bearer ${OLD_TOKEN}`);

  // The next request goes to the answered address, with the new token.
  assert.equal(client.graphql.getEndpoint(), `${TWO}/graphql`);
  await client.graphql.query('query Ping { ping }');
  assert.equal(requests[1].url, `${TWO}/graphql`);
  assert.equal(requests[1].authorization, `Bearer ${NEW_TOKEN}`);

  // Whatever the realtime connection opens next, it opens there.
  assert.equal(client.realtime.wsUrl, 'wss://ck-api-2.example.test/graphql');
  assert.equal(client.realtime.binaryRelayUrl, 'wss://ck-api-2.example.test/realtime');
  assert.ok(logs.some((l) => /The refresh named ck-api-2\.example\.test; requests go there/.test(l)), logs.join('\n'));
});

test('a client on the shared origin moves to the instance that answered its refresh', async (t) => {
  const { client } = gameClient(t, refreshing(TWO), { httpUrl: SHARED, wsUrl: 'wss://ck.example.test' });
  await client.portal.refresh();
  assert.equal(client.graphql.getEndpoint(), `${TWO}/graphql`);
  // No WebSocket address in the answer: the HTTP address's own.
  const bare = gameClient(t, refreshing(TWO, null), { httpUrl: SHARED, wsUrl: 'wss://ck.example.test' });
  await bare.client.portal.refresh();
  assert.equal(bare.client.realtime.wsUrl, 'wss://ck-api-2.example.test/graphql');
});

test('a refresh that names the address in use changes nothing', async (t) => {
  for (const same of [ONE, `${ONE}/`, `${ONE}/graphql`, 'https://CK-API-1.example.test:443']) {
    const { client, logs } = gameClient(t, refreshing(same));
    const epoch = client.realtime.sessionEpoch();
    await client.portal.refresh();
    assert.equal(client.getToken(), NEW_TOKEN);
    assert.equal(client.graphql.getEndpoint(), `${ONE}/graphql`, same);
    assert.equal(client.realtime.wsUrl, 'wss://ck-api-1.example.test/graphql', same);
    assert.equal(client.realtime.sessionEpoch(), epoch);
    assert.equal(logs.some((l) => /The refresh named/.test(l)), false);
  }
});

test('a refresh that names no address changes nothing', async (t) => {
  for (const none of [null, '', '   ', undefined]) {
    const { client } = gameClient(t, refreshing(none, null));
    await client.portal.refresh();
    assert.equal(client.getToken(), NEW_TOKEN);
    assert.equal(client.graphql.getEndpoint(), `${ONE}/graphql`);
    assert.equal(client.realtime.wsUrl, 'wss://ck-api-1.example.test/graphql');
  }
});

test('an address the client could not reach lately is not followed, and neither is one outside its estate', async (t) => {
  // The client was told TWO does not answer (it asked to re-discover, with nowhere to go).
  const { client, logs } = gameClient(t, refreshing(TWO));
  await client.rediscoverEndpoint({ unreachable: [TWO] });
  await client.portal.refresh();
  assert.equal(client.getToken(), NEW_TOKEN, 'the token is stored all the same');
  assert.equal(client.graphql.getEndpoint(), `${ONE}/graphql`);
  assert.ok(logs.some((l) => /could not reach lately/.test(l)), logs.join('\n'));

  const away = gameClient(t, refreshing('https://ck-api-2.elsewhere.example'));
  await away.client.portal.refresh();
  assert.equal(away.client.graphql.getEndpoint(), `${ONE}/graphql`);
  assert.ok(away.logs.some((l) => /outside this client's estate/.test(l)), away.logs.join('\n'));

  // Switched off in the configuration: the client stays on the endpoint it was given.
  const fixed = gameClient(t, refreshing(TWO), { followRefreshAddress: false });
  const refreshed = await fixed.client.portal.refresh();
  assert.equal(refreshed.applicationApiUrl, TWO, 'the answer still says where');
  assert.equal(fixed.client.graphql.getEndpoint(), `${ONE}/graphql`);
});

test('only a refresh moves the client: a token it is given names its app and nothing more', async (t) => {
  const { client } = gameClient(t, () => ({ data: { exchangeManagedPlayerAssertion: answer(TWO) } }));
  client.portal.adoptAppToken(answer(TWO));
  assert.equal(client.activeAppId(), '7');
  assert.equal(client.graphql.getEndpoint(), `${ONE}/graphql`);
  await client.portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: 'a.b.c' });
  assert.equal(client.graphql.getEndpoint(), `${ONE}/graphql`);
});

// ---------------------------------------------------------------------------
// A live realtime connection
// ---------------------------------------------------------------------------

class FakeWebSocket {
  static instances = [];
  static OPEN = 1;
  constructor(url, protocols) {
    this.url = String(url);
    this.protocols = protocols;
    this.readyState = 0;
    this.sent = [];
    this.closed = false;
    FakeWebSocket.instances.push(this);
  }
  send(data) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.closed = true;
  }
}

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
/** Where a relay socket was dialed: its URL without the query (the app id rides there). */
const dialed = (ws) => ws.url.split('?')[0];

function useFakeWebSocket(t) {
  FakeWebSocket.instances = [];
  const previous = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => (globalThis.WebSocket = previous));
}

/** Open the relay socket the client just dialed and complete its handshake. */
async function ready(ws) {
  ws.readyState = FakeWebSocket.OPEN;
  ws.onopen?.({});
  ws.onmessage?.({ data: JSON.stringify({ type: 'ready', gameTokenId: '5' }) });
  await settle();
}

test('a live relay is kept: a refresh that names another address closes nothing and moves nothing', async (t) => {
  useFakeWebSocket(t);
  const { client, requests, logs } = gameClient(t, refreshing(TWO), { realtime: { binaryTransport: true } });
  const off = client.realtime.subscribe({}, '7');
  t.after(off);
  await settle(5);
  const relay = FakeWebSocket.instances.at(-1);
  assert.equal(dialed(relay), 'wss://ck-api-1.example.test/realtime');
  await ready(relay);
  assert.equal(client.realtime.status(), 'connected');

  await client.portal.refresh();
  await settle();
  assert.equal(client.getToken(), NEW_TOKEN);

  // Requests and the realtime address stay together, on the instance the relay is on.
  assert.equal(client.graphql.getEndpoint(), `${ONE}/graphql`);
  assert.equal(client.realtime.wsUrl, 'wss://ck-api-1.example.test/graphql');
  assert.equal(client.realtime.binaryRelayUrl, 'wss://ck-api-1.example.test/realtime');
  await client.graphql.query('query Ping { ping }');
  assert.equal(requests.at(-1).url, `${ONE}/graphql`);
  // No socket was opened at the answered address. The relay reconnects where it was, with
  // the new token, as it does at every token change.
  assert.equal(FakeWebSocket.instances.some((ws) => ws.url.includes('ck-api-2')), false);
  for (const ws of FakeWebSocket.instances) assert.equal(dialed(ws), 'wss://ck-api-1.example.test/realtime');
  assert.ok(logs.some((l) => /a realtime connection is live, so the client stays on ck-api-1\.example\.test/.test(l)), logs.join('\n'));
});

test('refreshGameplayToken closes the relay itself, so its refresh is followed and the relay reopens there', async (t) => {
  useFakeWebSocket(t);
  const { client, requests } = gameClient(t, refreshing(TWO), { realtime: { binaryTransport: true } });
  const off = client.realtime.subscribe({}, '7');
  t.after(off);
  await settle(5);
  await ready(FakeWebSocket.instances.at(-1));
  const before = FakeWebSocket.instances.length;

  // The rotation closes the relay, refreshes, and opens the relay again.
  const rotation = client.refreshGameplayToken();
  await settle(40);
  const reopened = FakeWebSocket.instances.at(-1);
  assert.ok(FakeWebSocket.instances.length > before, 'a relay was opened after the refresh');
  assert.equal(dialed(reopened), 'wss://ck-api-2.example.test/realtime', 'at the answered address');
  await ready(reopened);
  const refreshed = await rotation;
  assert.equal(refreshed.token, NEW_TOKEN);

  assert.equal(client.graphql.getEndpoint(), `${TWO}/graphql`);
  assert.equal(client.realtime.wsUrl, 'wss://ck-api-2.example.test/graphql');
  assert.equal(requests[0].url, `${ONE}/graphql`, 'the refresh went to the instance in use');
});

test('a live GraphQL-transport subscription is kept too: its sends use the instance it is on', async (t) => {
  const { client } = gameClient(t, refreshing(TWO));
  // Wanted, without opening a socket: what matters is that the client wants a connection.
  client.realtime.desired = true;
  await client.portal.refresh().catch(() => {});
  assert.equal(client.graphql.getEndpoint(), `${ONE}/graphql`);
  assert.equal(client.realtime.wsUrl, 'wss://ck-api-1.example.test/graphql');
  client.realtime.desired = false;
});

test('followEndpoint takes an address only while no realtime connection is wanted', async (t) => {
  const { client } = gameClient(t, refreshing(TWO), { realtime: { binaryTransport: true } });
  const realtime = client.realtime;
  assert.equal(realtime.followEndpoint('wss://ck-api-2.example.test/graphql'), true);
  assert.equal(realtime.wsUrl, 'wss://ck-api-2.example.test/graphql');
  assert.equal(realtime.binaryRelayUrl, 'wss://ck-api-2.example.test/realtime');
  // The same address again is taken, and changes nothing.
  const epoch = realtime.sessionEpoch();
  assert.equal(realtime.followEndpoint('wss://ck-api-2.example.test/graphql'), true);
  assert.equal(realtime.sessionEpoch(), epoch);
  realtime.desired = true;
  assert.equal(realtime.followEndpoint('wss://ck-api-3.example.test/graphql'), false);
  assert.equal(realtime.wsUrl, 'wss://ck-api-2.example.test/graphql');
  realtime.desired = false;
});

// ---------------------------------------------------------------------------
// Every send of one refresh goes to one address
// ---------------------------------------------------------------------------

test('a resend goes to the address the first send went to, whatever moved the client meanwhile', async (t) => {
  const real = globalThis.setTimeout;
  let client;
  // Something moves the client's endpoint while the refresh waits to send again.
  const mocked = mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (APP_TOKEN_REFRESH_RESEND_WAITS_MS.includes(ms)) {
      client.graphql.setEndpoint(`${TWO}/graphql`);
      return real(fn, 0, ...args);
    }
    return real(fn, ms, ...args);
  });
  t.after(() => mocked.mock.restore());

  const made = gameClient(t, (request, n) =>
    n === 1 ? new TypeError('fetch failed') : request.field === 'refreshAppToken' ? { data: { refreshAppToken: answer(ONE) } } : { data: { ping: true } },
  );
  client = made.client;
  const refreshed = await client.portal.refresh();
  assert.equal(refreshed.token, NEW_TOKEN);

  const sends = made.requests.filter((r) => r.field === 'refreshAppToken');
  assert.equal(sends.length, 2);
  for (const send of sends) {
    assert.equal(send.url, `${ONE}/graphql`, 'the old token went only where the first send went');
    assert.equal(send.authorization, `Bearer ${OLD_TOKEN}`);
  }
  assert.equal(made.requests.some((r) => r.host === 'ck-api-2.example.test'), false);
});

test('the answered address is used only once the answer is in hand', async (t) => {
  const waits = [];
  const real = globalThis.setTimeout;
  const mocked = mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (APP_TOKEN_REFRESH_RESEND_WAITS_MS.includes(ms)) {
      waits.push(ms);
      return real(fn, 0, ...args);
    }
    return real(fn, ms, ...args);
  });
  t.after(() => mocked.mock.restore());

  // Two sends get no answer; the third is answered and names TWO.
  const { client, requests } = gameClient(t, (request, n) =>
    n <= 2 ? new TypeError('fetch failed') : request.field === 'refreshAppToken' ? { data: { refreshAppToken: answer(TWO) } } : { data: { ping: true } },
  );
  await client.portal.refresh();
  assert.deepEqual(waits, [500, 2_000]);
  assert.deepEqual(requests.map((r) => r.url), [`${ONE}/graphql`, `${ONE}/graphql`, `${ONE}/graphql`]);
  assert.equal(client.graphql.getEndpoint(), `${TWO}/graphql`);
  await client.graphql.query('query Ping { ping }');
  assert.equal(requests.at(-1).url, `${TWO}/graphql`);

  // A refresh that fails names nothing, so nothing moves.
  const failing = gameClient(t, () => new TypeError('fetch failed'));
  const error = await failing.client.portal.refresh().catch((e) => e);
  assert.ok(error instanceof CrowdyNetworkError);
  assert.equal(failing.client.graphql.getEndpoint(), `${ONE}/graphql`);
  assert.equal(failing.client.getToken(), OLD_TOKEN);
});

test('PortalAPI tells its listener of each stored token before it stores it, and a listener that throws changes nothing', async () => {
  const order = [];
  const session = {
    getToken: () => OLD_TOKEN,
    setToken: (token) => order.push(`stored:${token === NEW_TOKEN ? 'new' : 'other'}`),
  };
  const api = {
    getEndpoint: () => `${ONE}/graphql`,
    request: async (_document, _variables, options) => {
      order.push(`sent:${options?.endpoint}`);
      return { refreshAppToken: answer(TWO), exchangePortalCode: answer(TWO) };
    },
  };
  const told = [];
  const portal = new PortalAPI(api, session, undefined, null, (stored, refreshed) => {
    told.push([stored.appId, refreshed]);
    order.push('told');
    throw new Error('listener broke');
  });
  const refreshed = await portal.refresh();
  assert.equal(refreshed.token, NEW_TOKEN);
  await portal.exchangeCode('code', 'verifier');
  portal.adoptAppToken(answer(TWO));
  assert.deepEqual(told, [['7', true], ['7', false], ['7', false]]);
  assert.deepEqual(order.slice(0, 3), [`sent:${ONE}/graphql`, 'told', 'stored:new']);
});
