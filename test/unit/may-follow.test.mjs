/**
 * One rule for every address a server names (18.42.0, from the second security review).
 *
 * A client is told where to go by a `WRONG_DATACENTER` refusal (over HTTP and over the
 * websocket), by the binary relay's reconnect directive, by the shared origin's answer to a
 * re-discovery, and by the address a token refresh answers. Each move takes the client's
 * Bearer token with it. `whyNotFollow(current, candidate)` (`src/estate.ts`) is asked on
 * every one of those paths, so they cannot drift:
 *
 *   - the estate rule: the address is on the site the client is on;
 *   - the IP rule: when either host is an IP literal, the two are the same host;
 *   - the scheme rule: a client on https or wss is not moved to http or ws.
 *
 * The first half is the rule itself. The second half is each path refusing by it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'graphql';

const sdk = await import('../../dist/index.js');
const { createCrowdyClient, GraphQLClient, SessionStore, CrowdyGraphQLError } = sdk;
const { isSameEstate, mayFollow, whyNotFollow } = await import('../../dist/estate.js');
const relayModule = await import('../../dist/binary-relay.js');
const { RealtimeClient } = await import('../../dist/realtime.js');

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------

test('the estate rule: a sibling and the shared origin are followed, another site and a look-alike are not', () => {
  const on = 'https://ck-api-1.prod.crowdedkingdoms.com/graphql';
  for (const allowed of [
    'https://ck-api-2.prod.crowdedkingdoms.com',
    'wss://ck-api-2.prod.crowdedkingdoms.com/realtime',
    'https://ck.prod.crowdedkingdoms.com',
    'https://ck-api-1.prod.crowdedkingdoms.com:8443/graphql',
    on,
  ]) {
    assert.equal(whyNotFollow(on, allowed), null, allowed);
    assert.equal(mayFollow(on, allowed), true, allowed);
  }
  for (const refused of [
    'https://evil.example.com',
    // Look-alikes: the estate only as a prefix, as a label further left, or as userinfo.
    'https://ck.prod.crowdedkingdoms.com.evil.example',
    'https://crowdedkingdoms.com.evil.example/graphql',
    'https://crowdedkingdoms.com@evil.example/graphql',
    'https://notcrowdedkingdoms.com',
    'https://crowdedkingdoms.co',
  ]) {
    assert.equal(whyNotFollow(on, refused), "it is outside this client's estate", refused);
    assert.equal(mayFollow(on, refused), false, refused);
  }
  // A bare host is on an estate with itself only.
  assert.equal(mayFollow('http://localhost:3000/graphql', 'http://localhost:3001'), true);
  assert.equal(mayFollow('http://localhost:3000/graphql', 'http://otherhost:3000'), false);
});

test('the IP rule: an IP literal is followed only to itself', () => {
  // "The last two labels" of both are `113.1`: they are two machines.
  assert.equal(isSameEstate('https://203.0.113.1/graphql', 'https://192.168.113.1/graphql'), false);
  assert.equal(
    whyNotFollow('https://203.0.113.1/graphql', 'https://192.168.113.1'),
    'it is another host, and an IP address is followed only to itself',
  );
  assert.equal(mayFollow('https://203.0.113.1/graphql', 'https://203.0.113.2'), false);
  assert.equal(mayFollow('https://10.0.113.1', 'https://203.0.113.1'), false);
  // The same address is the same host, whatever the port, the path or the scheme class.
  assert.equal(mayFollow('https://203.0.113.1/graphql', 'https://203.0.113.1:8443/graphql'), true);
  assert.equal(mayFollow('https://203.0.113.1/graphql', 'wss://203.0.113.1/realtime'), true);
  assert.equal(isSameEstate('wss://203.0.113.1/realtime', 'wss://203.0.113.1'), true);
  // An IPv4 address written another way is the address it is.
  assert.equal(mayFollow('http://127.0.0.1:3000', 'http://0x7f.0.0.1:3000'), true);

  // IPv6 literals, in brackets.
  assert.equal(mayFollow('https://[2001:db8::7]/graphql', 'https://[2001:db8::8]/graphql'), false);
  assert.equal(mayFollow('https://[2001:db8::7]/graphql', 'wss://[2001:db8::7]:8443/realtime'), true);
  assert.equal(isSameEstate('https://[2001:db8::7]', 'https://[2001:db8::8]'), false);

  // A name and an address are never one estate, either way round.
  assert.equal(mayFollow('https://ck.example.com', 'https://203.0.113.1'), false);
  assert.equal(mayFollow('https://203.0.113.1', 'https://ck.example.com'), false);
  // A name whose last labels are numbers is a name.
  assert.equal(mayFollow('https://a.1.example.com', 'https://b.1.example.com'), true);
});

test('the scheme rule: https and wss are never left for http or ws', () => {
  const refusal = 'it is not https or wss, and the endpoint in use is';
  assert.equal(whyNotFollow('https://ck-api-1.example.com/graphql', 'http://ck-api-2.example.com'), refusal);
  assert.equal(whyNotFollow('https://ck-api-1.example.com/graphql', 'ws://ck-api-2.example.com/graphql'), refusal);
  assert.equal(whyNotFollow('wss://ck-api-1.example.com/realtime', 'http://ck-api-2.example.com'), refusal);
  assert.equal(whyNotFollow('wss://ck-api-1.example.com/realtime', 'ws://ck-api-1.example.com/realtime'), refusal);
  // The same host by http is a downgrade too.
  assert.equal(mayFollow('https://ck.example.com/graphql', 'http://ck.example.com/graphql'), false);

  // Secure to secure, in either form.
  assert.equal(mayFollow('https://ck-api-1.example.com/graphql', 'wss://ck-api-2.example.com/graphql'), true);
  assert.equal(mayFollow('wss://ck-api-1.example.com/realtime', 'https://ck-api-2.example.com'), true);
  // Local development: http to http is followed, and so is an upgrade.
  assert.equal(mayFollow('http://localhost:3000/graphql', 'http://localhost:3000'), true);
  assert.equal(mayFollow('http://localhost:3000/graphql', 'ws://localhost:3000/graphql'), true);
  assert.equal(mayFollow('ws://localhost:3000/graphql', 'http://localhost:3001'), true);
  assert.equal(mayFollow('http://ck-api-1.example.com', 'https://ck-api-2.example.com'), true);
});

test('anything that is not an http or WebSocket URL is refused', () => {
  const on = 'https://ck.example.com/graphql';
  assert.equal(whyNotFollow(on, 'not a url'), 'it is not an absolute URL');
  assert.equal(whyNotFollow(on, ''), 'it is not an absolute URL');
  assert.equal(whyNotFollow(on, 'ck-api-2.example.com'), 'it is not an absolute URL');
  assert.equal(whyNotFollow('not a url', on), 'the endpoint in use is not an absolute URL');
  assert.equal(whyNotFollow(on, 'ftp://ck.example.com/graphql'), 'it is not an http or WebSocket address');
  assert.equal(whyNotFollow(on, 'javascript://ck.example.com/%0Aalert(1)'), 'it is not an http or WebSocket address');
  assert.equal(mayFollow(on, 'file:///etc/passwd'), false);
  // No phrase names a URL: the caller's log line does.
  for (const candidate of ['https://evil.example.org/x?token=abc', 'http://ck.example.com/?token=abc', 'https://203.0.113.9/?token=abc']) {
    assert.doesNotMatch(String(whyNotFollow(on, candidate)), /token|evil|203\.0/);
  }
});

test('isSameEstate is one function wherever it is imported from', () => {
  assert.equal(relayModule.isSameEstate, isSameEstate);
});

// ---------------------------------------------------------------------------
// Each path refuses by the rule
// ---------------------------------------------------------------------------

const ONE = 'https://ck-api-1.example.test';
const TWO = 'https://ck-api-2.example.test';
const SHARED = 'https://ck.example.test';
const APP_TOKEN = 'a'.repeat(64);

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const wrongDatacenter = (httpUrl, wsUrl) => ({
  message: "App 7 is served from datacenter 'or', not 'va'.",
  extensions: {
    code: 'WRONG_DATACENTER',
    appId: '7',
    appDatacenter: 'or',
    applicationApiUrl: httpUrl,
    ...(wsUrl ? { applicationApiWsUrl: wsUrl } : {}),
    gameApiUrl: httpUrl,
    ...(wsUrl ? { gameApiWsUrl: wsUrl } : {}),
  },
});

/** A client on `httpUrl`; `respond(request)` answers each request by host and field. */
function client(t, respond, config = {}) {
  const requests = [];
  const warnings = [];
  const { realtime, ...rest } = config;
  const made = createCrowdyClient({
    httpUrl: ONE,
    wsUrl: 'wss://ck-api-1.example.test',
    logger: { warn: (...args) => warnings.push(args.map(String).join(' ')), info() {}, debug() {}, error() {} },
    ...rest,
    realtime: { ...realtime },
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      const op = parse(body.query).definitions.find((d) => d.kind === 'OperationDefinition');
      const request = {
        url: String(url),
        host: new URL(String(url)).host,
        field: op.selectionSet.selections[0].name.value,
        authorization: new Headers(init.headers).get('authorization'),
      };
      requests.push(request);
      const out = respond(request, requests.length);
      if (out instanceof Error) throw out;
      return json(out);
    },
  });
  made.setToken(APP_TOKEN);
  t.after(() => made.close());
  return { client: made, requests, warnings };
}

const ping = (c) => c.graphql.query('query Ping { ping }');

test('WRONG_DATACENTER over HTTP: an address on the estate is followed and the request retried', async (t) => {
  const { client: c, requests } = client(t, (request) =>
    request.host === 'ck-api-1.example.test'
      ? { errors: [wrongDatacenter(TWO, 'wss://ck-api-2.example.test')], data: null }
      : { data: { ping: true } },
  );
  assert.deepEqual(await ping(c), { ping: true });
  assert.deepEqual(requests.map((r) => r.url), [`${ONE}/graphql`, `${TWO}/graphql`]);
  assert.equal(c.graphql.getEndpoint(), `${TWO}/graphql`);
  assert.equal(c.realtime.wsUrl, 'wss://ck-api-2.example.test/graphql');
});

test('WRONG_DATACENTER over HTTP: an address outside the estate is not followed, not retried, and logged once', async (t) => {
  const cases = [
    ['another estate', 'https://ck-or.elsewhere.example', 'wss://ck-or.elsewhere.example', /outside this client's estate/],
    ['a look-alike', 'https://ck-api-2.example.test.evil.example', undefined, /outside this client's estate/],
    ['http, from https', 'http://ck-api-2.example.test', 'ws://ck-api-2.example.test', /not https or wss/],
    ['an IP address', 'https://203.0.113.9', undefined, /another host/],
    // The HTTP address passes and the websocket one does not: neither is followed.
    ['a websocket address on another estate', TWO, 'wss://ck-api-2.elsewhere.example', /outside this client's estate/],
    ['a websocket address by ws', TWO, 'ws://ck-api-2.example.test', /not https or wss/],
  ];
  for (const [name, httpUrl, wsUrl, why] of cases) {
    const { client: c, requests, warnings } = client(t, () => ({ errors: [wrongDatacenter(httpUrl, wsUrl)], data: null }));
    for (let i = 0; i < 3; i++) {
      const error = await ping(c).catch((e) => e);
      // The refusal comes back as it is.
      assert.ok(error instanceof CrowdyGraphQLError, name);
      assert.equal(error.code, 'WRONG_DATACENTER', name);
      assert.equal(sdk.moveFromErrors(error.graphqlErrors).applicationApiUrl, httpUrl, name);
    }
    // One send for each call: no retry, and nothing went to the named address.
    assert.equal(requests.length, 3, name);
    for (const request of requests) assert.equal(request.url, `${ONE}/graphql`, name);
    assert.equal(c.graphql.getEndpoint(), `${ONE}/graphql`, name);
    assert.equal(c.realtime.wsUrl, 'wss://ck-api-1.example.test/graphql', name);
    const said = warnings.filter((w) => /WRONG_DATACENTER refusal named/.test(w));
    assert.equal(said.length, 1, `${name}: logged once, not at every refusal`);
    assert.match(said[0], why, name);
  }
});

test('WRONG_DATACENTER over HTTP: a bare GraphQLClient never calls its handler for an address outside the estate', async () => {
  const session = new SessionStore();
  let asked = 0;
  const sent = [];
  const graphql = new GraphQLClient(
    {
      graphqlEndpoint: `${ONE}/graphql`,
      fetch: async (url) => {
        sent.push(String(url));
        return json({ errors: [wrongDatacenter('https://ck-or.elsewhere.example')], data: null });
      },
      onWrongDatacenter: (move) => {
        asked += 1;
        graphql.setEndpoint(`${move.applicationApiUrl}/graphql`);
        return true;
      },
    },
    session,
  );
  await assert.rejects(graphql.query('{ ping }'), (error) => error.code === 'WRONG_DATACENTER');
  assert.equal(asked, 0, 'a handler of the caller\u2019s own is not asked to move there');
  assert.deepEqual(sent, [`${ONE}/graphql`]);
  assert.equal(graphql.getEndpoint(), `${ONE}/graphql`);
});

test('WRONG_DATACENTER on the subscription: an address on the estate moves the socket, one outside does not', () => {
  const warnings = [];
  const moves = [];
  const manager = new RealtimeClient(
    {
      wsUrl: 'wss://ck-api-1.example.test/graphql',
      logger: { warn: (...args) => warnings.push(args.map(String).join(' ')), debug() {}, error() {}, info() {} },
      onEndpointMove: (target) => moves.push(target),
    },
    { getToken: () => APP_TOKEN, onChange: () => () => {} },
  );

  for (const [httpUrl, wsUrl] of [
    ['https://ck-or.elsewhere.example', 'wss://ck-or.elsewhere.example'],
    ['https://ck-api-2.example.test.evil.example', undefined],
    ['http://ck-api-2.example.test', 'ws://ck-api-2.example.test'],
    ['https://203.0.113.9', 'wss://203.0.113.9'],
    [TWO, 'wss://ck-api-2.elsewhere.example'],
  ]) {
    // False: not moved, so the caller reports the refusal as the failure it is.
    assert.equal(manager.applyDatacenterRedirect([wrongDatacenter(httpUrl, wsUrl)]), false, httpUrl);
    assert.equal(manager.wsUrl, 'wss://ck-api-1.example.test/graphql', httpUrl);
    assert.equal(manager.binaryRelayUrl, 'wss://ck-api-1.example.test/realtime', httpUrl);
  }
  assert.deepEqual(moves, [], 'the requests were not moved either');
  assert.equal(warnings.filter((w) => /WRONG_DATACENTER refusal named an address/.test(w)).length, 1, 'logged once');

  // On the estate: the socket moves, and the requests are told to follow.
  assert.equal(manager.applyDatacenterRedirect([wrongDatacenter(TWO, 'wss://ck-api-2.example.test/graphql')]), true);
  assert.equal(manager.wsUrl, 'wss://ck-api-2.example.test/graphql');
  assert.deepEqual(moves, [{ httpUrl: TWO, wsUrl: 'wss://ck-api-2.example.test/graphql' }]);
});

test('the relay\u2019s reconnect directive: both of its addresses pass the rule, or it is ignored', () => {
  const directed = [];
  const warnings = [];
  const relay = new relayModule.BinaryRelayTransport(
    {
      url: 'wss://ck-api-1.example.test/realtime',
      logger: { warn: (...args) => warnings.push(args.map(String).join(' ')), info() {}, debug() {}, error() {} },
    },
    {
      getToken: () => APP_TOKEN,
      onNotification() {},
      onError() {},
      onStatus() {},
      onReconnectDirective: (target) => directed.push(target),
    },
  );
  const ignored = [
    { gameApiUrl: 'https://ck-or.elsewhere.example', gameApiWsUrl: 'wss://ck-or.elsewhere.example/realtime' },
    // The websocket address is on the estate and the HTTP one is not: the requests would
    // have followed the HTTP one.
    { gameApiUrl: 'https://ck-or.elsewhere.example', gameApiWsUrl: 'wss://ck-api-2.example.test/realtime' },
    { gameApiUrl: 'http://ck-api-2.example.test', gameApiWsUrl: 'wss://ck-api-2.example.test/realtime' },
    { gameApiUrl: TWO, gameApiWsUrl: 'ws://ck-api-2.example.test/realtime' },
    { gameApiUrl: 'https://203.0.113.9', gameApiWsUrl: 'wss://203.0.113.9/realtime' },
  ];
  for (const frame of ignored) relay.handleReconnectDirective({ ...frame, reason: 'draining' });
  assert.deepEqual(directed, []);
  assert.equal(warnings.filter((w) => /Ignoring a reconnect directive/.test(w)).length, ignored.length);

  relay.handleReconnectDirective({ gameApiUrl: TWO, gameApiWsUrl: 'wss://ck-api-2.example.test/realtime', reason: 'draining' });
  assert.deepEqual(directed, [{ httpUrl: TWO, wsUrl: 'wss://ck-api-2.example.test/realtime', reason: 'draining' }]);
});

const refreshAnswer = (applicationApiUrl, applicationApiWsUrl = null) => ({
  token: 'n'.repeat(64),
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

test('a refresh answer: https is not left for http, an IP is not followed, and the websocket address passes too', async (t) => {
  for (const [name, httpUrl, wsUrl, why] of [
    ['http, from https', 'http://ck-api-2.example.test', null, /not https or wss/],
    ['an IP address', 'https://203.0.113.9', null, /another host/],
    ['a websocket address by ws', TWO, 'ws://ck-api-2.example.test', /not https or wss/],
    ['a websocket address on another estate', TWO, 'wss://ck-api-2.elsewhere.example', /outside this client's estate/],
  ]) {
    const { client: c, warnings } = client(t, () => ({ data: { refreshAppToken: refreshAnswer(httpUrl, wsUrl) } }));
    await c.portal.refresh();
    assert.equal(c.getToken(), 'n'.repeat(64), `${name}: the token is stored all the same`);
    assert.equal(c.graphql.getEndpoint(), `${ONE}/graphql`, name);
    assert.equal(c.realtime.wsUrl, 'wss://ck-api-1.example.test/graphql', name);
    assert.ok(warnings.some((w) => /The refresh named/.test(w) && why.test(w)), `${name}: ${warnings.join('\n')}`);
  }
});

test('local development: a client on http follows an http address', async (t) => {
  const { client: c } = client(
    t,
    () => ({ data: { refreshAppToken: refreshAnswer('http://localhost:3001', 'ws://localhost:3001') } }),
    { httpUrl: 'http://localhost:3000', wsUrl: 'ws://localhost:3000' },
  );
  await c.portal.refresh();
  assert.equal(c.graphql.getEndpoint(), 'http://localhost:3001/graphql');
  assert.equal(c.realtime.wsUrl, 'ws://localhost:3001/graphql');
});

test('re-discovery: the shared origin\u2019s answer and the fall back to it pass the rule', async (t) => {
  const bootstrap = (httpUrl, wsUrl) => ({
    data: { gameClientBootstrap: { applicationApiUrl: httpUrl, applicationApiWsUrl: wsUrl ?? null, discoveryUrl: SHARED } },
  });
  // The answer names http from a client on https.
  for (const [name, httpUrl, wsUrl, why] of [
    ['http, from https', 'http://ck-api-2.example.test', null, /not https or wss/],
    ['an IP address', 'https://203.0.113.9', null, /another host/],
    ['a websocket address by ws', TWO, 'ws://ck-api-2.example.test', /not https or wss/],
  ]) {
    const { client: c, warnings } = client(t, () => bootstrap(httpUrl, wsUrl), { appId: '7', realtime: { discoveryUrl: SHARED } });
    const result = await c.rediscoverEndpoint();
    assert.deepEqual(result, { moved: false, endpoint: `${ONE}/graphql`, onSharedOrigin: false, nowhereElse: true }, name);
    assert.ok(warnings.some((w) => /Re-discovery named/.test(w) && why.test(w)), `${name}: ${warnings.join('\n')}`);
  }

  // The fall back to the shared origin: one configured by http is not taken by a client
  // on https, even with nowhere else to go.
  const plain = client(t, () => bootstrap(ONE), { appId: '7', realtime: { discoveryUrl: 'http://ck.example.test' } });
  const stuck = await plain.client.rediscoverEndpoint();
  assert.deepEqual(stuck, { moved: false, endpoint: `${ONE}/graphql`, onSharedOrigin: false, nowhereElse: true });
  assert.ok(plain.warnings.some((w) => /there is nowhere else to go/.test(w)), plain.warnings.join('\n'));

  // A callback of the caller's own is the caller's word: followed as it is.
  const own = client(t, () => ({ data: { ping: true } }), {
    realtime: { rediscover: async () => ({ httpUrl: 'https://game.elsewhere.example', wsUrl: 'wss://game.elsewhere.example' }) },
  });
  assert.equal((await own.client.rediscoverEndpoint()).endpoint, 'https://game.elsewhere.example/graphql');
});
