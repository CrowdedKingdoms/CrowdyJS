/**
 * The request path re-discovers (18.42.0).
 *
 * Under direct connect an app token's `applicationApiUrl` names one API instance. Until
 * 18.42.0 only the realtime connection started a re-discovery, so a client that only makes
 * requests stayed on an instance that had gone, and every request failed. Now the GraphQL
 * client counts requests in a row that got no answer, and at the count the client asks the
 * shared origin (`realtime.discoveryUrl`) where its app is served.
 *
 * A stub `fetch` stands in for every address, so each case reads the requests the SDK really
 * sends and where it sends them. CrowdyCPP 0.96.0 has the same cases (`tests/`), with one
 * difference this file pins: here a gateway's 502, 503 or 504 with no GraphQL errors counts
 * as no answer, the rule `portal.refresh`'s resend uses.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'graphql';

const sdk = await import('../../dist/index.js');
const {
  createCrowdyClient,
  GraphQLClient,
  SessionStore,
  UnreachableAddresses,
  addressKey,
  CrowdyGraphQLError,
  CrowdyHttpError,
  CrowdyNetworkError,
} = sdk;

const SHARED = 'https://ck.example.test';
const ONE = 'https://ck-api-1.example.test';
const TWO = 'https://ck-api-2.example.test';
const THREE = 'https://ck-api-3.example.test';
const APP_TOKEN = 'a'.repeat(64);

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const data = (value) => json({ data: value });
const refused = (code) => json({ errors: [{ message: 'refused', extensions: { code } }], data: null });
const named = (httpUrl, wsUrl = httpUrl.replace(/^http/, 'ws')) =>
  data({ gameClientBootstrap: { applicationApiUrl: httpUrl, applicationApiWsUrl: wsUrl, discoveryUrl: SHARED } });

/**
 * A world of addresses. `hosts[host]` says what a request to that host meets: `'down'` (the
 * connection fails), a `Response`, or a function of the request that returns either.
 * `hosts[SHARED host]` answers the re-discovery question when it is a string (the address it
 * names).
 */
function world(hosts) {
  const requests = [];
  const fetch = async (url, init) => {
    const host = new URL(String(url)).host;
    const body = JSON.parse(init.body);
    const op = parse(body.query).definitions.find((d) => d.kind === 'OperationDefinition');
    const request = {
      host,
      url: String(url),
      operation: op.name?.value ?? null,
      field: op.selectionSet.selections[0].name.value,
      variables: body.variables,
      authorization: new Headers(init.headers).get('authorization'),
      cookie: new Headers(init.headers).get('cookie'),
    };
    requests.push(request);
    let meets = hosts[host];
    if (typeof meets === 'function') meets = meets(request);
    if (meets === 'down' || meets === undefined) throw new TypeError('fetch failed');
    if (typeof meets === 'string') return request.field === 'gameClientBootstrap' ? named(meets) : data({ ping: true });
    return meets.clone();
  };
  const to = (host) => requests.filter((r) => r.host === host);
  return { fetch, requests, to, probes: () => requests.filter((r) => r.operation === 'CrowdyJsRediscover') };
}

/** A client that only makes requests, on instance ONE, with the shared origin to ask. */
function requestOnlyClient(t, net, config = {}) {
  const warnings = [];
  const { realtime, ...rest } = config;
  const client = createCrowdyClient({
    httpUrl: ONE,
    wsUrl: 'wss://ck-api-1.example.test',
    fetch: net.fetch,
    logger: { warn: (...args) => warnings.push(args.map(String).join(' ')), debug() {}, info() {}, error() {} },
    ...rest,
    realtime: { discoveryUrl: SHARED, ...realtime },
  });
  client.setToken(APP_TOKEN);
  t.after(() => client.close());
  return { client, warnings };
}

const ping = (client) => client.graphql.query('query Ping { ping }');
const failed = (client) => ping(client).then(() => assert.fail('the request was answered'), (e) => e);

test('three requests in a row with no answer make the client ask the shared origin and move', async (t) => {
  const net = world({ 'ck-api-1.example.test': 'down', 'ck.example.test': TWO, 'ck-api-2.example.test': data({ ping: true }) });
  const { client, warnings } = requestOnlyClient(t, net, { appId: '7' });

  for (let i = 0; i < 2; i++) assert.ok((await failed(client)) instanceof CrowdyNetworkError);
  assert.equal(net.probes().length, 0, 'two failures ask nothing');
  assert.equal(client.graphql.getEndpoint(), `${ONE}/graphql`);

  const third = await failed(client);
  assert.ok(third instanceof CrowdyNetworkError, 'the request that reached the count still fails');
  assert.equal(net.probes().length, 1);
  const [probe] = net.probes();
  assert.equal(probe.url, `${SHARED}/graphql`);
  assert.deepEqual(probe.variables, { appId: '7' });
  assert.equal(probe.authorization, `Bearer ${APP_TOKEN}`);

  // Moved: requests, and the realtime address with them.
  assert.equal(client.graphql.getEndpoint(), `${TWO}/graphql`);
  assert.equal(client.realtime.wsUrl, 'wss://ck-api-2.example.test/graphql');
  assert.equal(client.realtime.binaryRelayUrl, 'wss://ck-api-2.example.test/realtime');

  // The request that failed was not sent again: three went to ONE, and none of them to TWO.
  assert.equal(net.to('ck-api-1.example.test').length, 3);
  assert.equal(net.to('ck-api-2.example.test').length, 0);
  // The next request goes to the new address and is answered.
  assert.deepEqual(await ping(client), { ping: true });
  assert.equal(net.to('ck-api-2.example.test').length, 1);
  assert.ok(warnings.some((w) => /3 requests in a row did not reach ck-api-1\.example\.test/.test(w)), warnings.join('\n'));
});

test('an answer starts the count again, whatever it says', async (t) => {
  let n = 0;
  const script = ['down', 'down', refused('FORBIDDEN'), 'down', 'down', new Response('no', { status: 500 }), 'down', 'down', data({ ping: true }), 'down', 'down'];
  const net = world({ 'ck-api-1.example.test': () => script[n++], 'ck.example.test': TWO });
  const { client } = requestOnlyClient(t, net, { appId: '7' });
  const outcomes = [];
  for (let i = 0; i < script.length; i++) {
    outcomes.push(await ping(client).then(() => 'answered', (e) => e.constructor.name));
  }
  assert.deepEqual(outcomes, [
    'CrowdyNetworkError', 'CrowdyNetworkError', 'CrowdyGraphQLError',
    'CrowdyNetworkError', 'CrowdyNetworkError', 'CrowdyHttpError',
    'CrowdyNetworkError', 'CrowdyNetworkError', 'answered',
    'CrowdyNetworkError', 'CrowdyNetworkError',
  ]);
  // Never three in a row: a refusal, an HTTP status of the API's own and a success each
  // started the count again.
  assert.equal(net.probes().length, 0);
  assert.equal(client.graphql.getEndpoint(), `${ONE}/graphql`);
});

test('no answer is a network failure, a timeout, or a gateway\u2019s 502, 503 or 504 without GraphQL errors', async (t) => {
  // The rule of the refresh resend (`gotNoAnswer`), so the two agree.
  for (const lost of [
    () => new Response('<html>Bad Gateway</html>', { status: 502 }),
    () => new Response('', { status: 503 }),
    () => new Response('Gateway Timeout', { status: 504 }),
  ]) {
    const net = world({ 'ck-api-1.example.test': lost, 'ck.example.test': TWO });
    const { client } = requestOnlyClient(t, net, { appId: '7' });
    for (let i = 0; i < 3; i++) assert.ok((await failed(client)) instanceof CrowdyHttpError);
    assert.equal(net.probes().length, 1);
    assert.equal(client.graphql.getEndpoint(), `${TWO}/graphql`);
  }
  // A timeout.
  const hang = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const aborted = new Error('This operation was aborted');
        aborted.name = 'AbortError';
        reject(aborted);
      });
    });
  const net = world({ 'ck.example.test': TWO });
  const fetch = (url, init) => (new URL(String(url)).host === 'ck-api-1.example.test' ? hang(url, init) : net.fetch(url, init));
  const { client } = requestOnlyClient(t, { ...net, fetch }, { appId: '7', timeout: 20 });
  for (let i = 0; i < 3; i++) assert.equal((await failed(client)).constructor.name, 'CrowdyTimeoutError');
  assert.equal(net.probes().length, 1);
  assert.equal(client.graphql.getEndpoint(), `${TWO}/graphql`);

  // A gateway status whose body carries the API's errors is an answer, and so is a 429.
  for (const answer of [
    () => json({ errors: [{ message: 'busy', extensions: { code: 'PLATFORM_BUSY' } }] }, 503),
    () => new Response('Too Many Requests', { status: 429 }),
  ]) {
    const quiet = world({ 'ck-api-1.example.test': answer, 'ck.example.test': TWO });
    const made = requestOnlyClient(t, quiet, { appId: '7' });
    for (let i = 0; i < 5; i++) await failed(made.client);
    assert.equal(quiet.probes().length, 0);
  }
});

test('a request the caller aborted counts for nothing', async (t) => {
  const net = world({ 'ck.example.test': TWO });
  const fetch = (url, init) =>
    new URL(String(url)).host === 'ck-api-1.example.test'
      ? new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
      : net.fetch(url, init);
  const { client } = requestOnlyClient(t, { ...net, fetch }, { appId: '7' });
  for (let i = 0; i < 5; i++) {
    const controller = new AbortController();
    const pending = client.graphql.query('query Ping { ping }', {}, { signal: controller.signal });
    controller.abort(new Error('the caller gave up'));
    await assert.rejects(pending, /the caller gave up/);
  }
  assert.equal(net.probes().length, 0);
});

test('an answer that names an address the client could not reach is not followed: the shared origin is used', async (t) => {
  // The shared origin still names the instance that went away.
  const net = world({ 'ck-api-1.example.test': 'down', 'ck.example.test': (r) => (r.field === 'gameClientBootstrap' ? named(ONE) : data({ ping: true })) });
  const lbCookieStore = new sdk.LbCookieStore();
  lbCookieStore.ingestSetCookie(new Headers({ 'set-cookie': 'cks_ga=instance-one; Path=/' }));
  const { client, warnings } = requestOnlyClient(t, net, { appId: '7', lbCookieStore });
  for (let i = 0; i < 3; i++) await failed(client);
  assert.equal(net.to('ck-api-1.example.test')[0].cookie, 'cks_ga=instance-one');

  assert.equal(net.probes().length, 1);
  assert.equal(client.graphql.getEndpoint(), `${SHARED}/graphql`, 'on the shared origin, which has just answered');
  assert.equal(client.realtime.wsUrl, 'wss://ck.example.test/graphql');
  assert.deepEqual(await ping(client), { ping: true });
  // The balancer's affinity cookie named the instance that went away: it was dropped, so
  // the shared origin places the next request afresh.
  assert.equal(net.requests.at(-1).cookie, null);
  assert.ok(warnings.some((w) => /which this client could not reach; using the shared origin/.test(w)), warnings.join('\n'));

  // Another address the client was told is unreachable is not followed either.
  const other = world({ 'ck-api-1.example.test': 'down', 'ck.example.test': THREE });
  const second = requestOnlyClient(t, other, { appId: '7' });
  const result = await second.client.rediscoverEndpoint({ unreachable: [THREE, 'wss://ck-api-2.example.test/realtime'] });
  assert.deepEqual(result, { moved: true, endpoint: `${SHARED}/graphql`, onSharedOrigin: true, nowhereElse: false });
});

test('rediscoverEndpoint says what happened: moved, the endpoint, on the shared origin, or nowhere else', async (t) => {
  // Followed: another instance.
  const net = world({ 'ck.example.test': TWO });
  const { client } = requestOnlyClient(t, net, { appId: '7' });
  assert.deepEqual(await client.rediscoverEndpoint(), {
    moved: true,
    endpoint: `${TWO}/graphql`,
    onSharedOrigin: false,
    nowhereElse: false,
  });
  assert.equal(client.realtime.wsUrl, 'wss://ck-api-2.example.test/graphql');

  // The address in use counts as one the caller could not reach: an answer that names it
  // sends the client to the shared origin.
  const same = world({ 'ck.example.test': ONE });
  const stuck = requestOnlyClient(t, same, { appId: '7' });
  assert.deepEqual(await stuck.client.rediscoverEndpoint(), {
    moved: true,
    endpoint: `${SHARED}/graphql`,
    onSharedOrigin: true,
    nowhereElse: false,
  });
  // On the shared origin already, and the answer names only what could not be reached:
  // nowhere else, said plainly.
  const again = await stuck.client.rediscoverEndpoint({ unreachable: [ONE] });
  assert.deepEqual(again, { moved: false, endpoint: `${SHARED}/graphql`, onSharedOrigin: true, nowhereElse: true });
  assert.ok(stuck.warnings.some((w) => /there is nowhere else to go/.test(w)), stuck.warnings.join('\n'));

  // The shared origin does not answer: nowhere else.
  const silent = world({ 'ck.example.test': 'down' });
  const alone = requestOnlyClient(t, silent, { appId: '7' });
  assert.deepEqual(await alone.client.rediscoverEndpoint(), {
    moved: false,
    endpoint: `${ONE}/graphql`,
    onSharedOrigin: false,
    nowhereElse: true,
  });

  // The app to ask about can be given with the call.
  const asked = world({ 'ck.example.test': TWO });
  const noApp = requestOnlyClient(t, asked);
  assert.equal((await noApp.client.rediscoverEndpoint({ appId: '99' })).moved, true);
  assert.deepEqual(asked.probes()[0].variables, { appId: '99' });
});

test('a client with no way to re-discover never asks, and says there is nowhere else', async (t) => {
  const net = world({ 'ck-api-1.example.test': 'down', 'ck.example.test': TWO });
  const client = createCrowdyClient({ httpUrl: ONE, wsUrl: 'wss://ck-api-1.example.test', fetch: net.fetch, appId: '7' });
  t.after(() => client.close());
  client.setToken(APP_TOKEN);
  for (let i = 0; i < 6; i++) await failed(client);
  assert.equal(net.to('ck.example.test').length, 0);
  assert.equal(client.graphql.getEndpoint(), `${ONE}/graphql`);
  assert.deepEqual(await client.rediscoverEndpoint({ unreachable: [ONE] }), {
    moved: false,
    endpoint: `${ONE}/graphql`,
    onSharedOrigin: false,
    nowhereElse: true,
  });
});

test('a client that knows no app id says so once and stays; an app token it stores tells it the app', async (t) => {
  const net = world({ 'ck-api-1.example.test': 'down', 'ck.example.test': TWO });
  const { client, warnings } = requestOnlyClient(t, net);
  assert.equal(client.activeAppId(), null);
  for (let i = 0; i < 9; i++) await failed(client);
  assert.equal(net.probes().length, 0, 'nothing to ask about');
  assert.equal(client.graphql.getEndpoint(), `${ONE}/graphql`);
  const said = warnings.filter((w) => /knows no app id/.test(w));
  assert.equal(said.length, 1, 'said once, not every third failure');
  assert.equal(warnings.some((w) => /requests in a row did not reach/.test(w)), false);

  // The game server gives the client the app token it minted for the player.
  client.portal.adoptAppToken({ token: APP_TOKEN, gameTokenId: '9001', userId: '42', appId: '7' });
  assert.equal(client.activeAppId(), '7');
  for (let i = 0; i < 3; i++) await failed(client);
  assert.equal(net.probes().length, 1);
  assert.deepEqual(net.probes()[0].variables, { appId: '7' });
  assert.equal(client.graphql.getEndpoint(), `${TWO}/graphql`);
});

test('the app is the subscription\u2019s, else the last stored token\u2019s, else the configuration\u2019s', async (t) => {
  const net = world({});
  const { client } = requestOnlyClient(t, net, { appId: '1' });
  assert.equal(client.activeAppId(), '1');
  client.portal.adoptAppToken({ token: APP_TOKEN, gameTokenId: '9001', userId: '42', appId: '2' });
  assert.equal(client.activeAppId(), '2');
  // The realtime subscription's app is the app being played.
  client.realtime.subscribedAppId = '3';
  assert.equal(client.activeAppId(), '3');
});

test('requests that fail together ask once', async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const net = world({
    'ck-api-1.example.test': 'down',
    'ck.example.test': (r) => (r.field === 'gameClientBootstrap' ? named(TWO) : data({ ping: true })),
    'ck-api-2.example.test': data({ ping: true }),
  });
  const fetch = async (url, init) => {
    if (new URL(String(url)).host === 'ck.example.test') await gate;
    return net.fetch(url, init);
  };
  const { client } = requestOnlyClient(t, { ...net, fetch }, { appId: '7' });
  const all = Array.from({ length: 12 }, () => failed(client));
  // A caller's own question while one is in flight shares its answer.
  const mine = client.rediscoverEndpoint();
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  await Promise.all(all);
  const result = await mine;
  assert.equal(net.probes().length, 1);
  assert.equal(client.graphql.getEndpoint(), `${TWO}/graphql`);
  assert.equal(result.endpoint, `${TWO}/graphql`);
  assert.equal(result.moved, true);
});

test('rediscoverAfterFailures sets the count, and 0 switches the requests\u2019 count off', async (t) => {
  const two = world({ 'ck-api-1.example.test': 'down', 'ck.example.test': TWO });
  const early = requestOnlyClient(t, two, { appId: '7', realtime: { rediscoverAfterFailures: 2 } });
  await failed(early.client);
  assert.equal(two.probes().length, 0);
  await failed(early.client);
  assert.equal(two.probes().length, 1);

  const off = world({ 'ck-api-1.example.test': 'down', 'ck.example.test': TWO });
  const never = requestOnlyClient(t, off, { appId: '7', realtime: { rediscoverAfterFailures: 0 } });
  for (let i = 0; i < 6; i++) await failed(never.client);
  assert.equal(off.probes().length, 0);
  // The call of the application's own still works.
  assert.equal((await never.client.rediscoverEndpoint()).moved, true);
});

test('the shared origin\u2019s answer is followed only inside the estate the client is on', async (t) => {
  const net = world({ 'ck-api-1.example.test': 'down', 'ck.example.test': 'https://ck-api-9.elsewhere.example' });
  const { client, warnings } = requestOnlyClient(t, net, { appId: '7' });
  for (let i = 0; i < 3; i++) await failed(client);
  assert.equal(net.probes().length, 1);
  assert.equal(client.graphql.getEndpoint(), `${ONE}/graphql`);
  assert.ok(warnings.some((w) => /outside this client's estate/.test(w)), warnings.join('\n'));
});

test('a callback of the caller\u2019s own is asked the same way, and needs no app id', async (t) => {
  const net = world({ 'ck-api-1.example.test': 'down', 'ck-api-2.example.test': data({ ping: true }) });
  const asked = [];
  const client = createCrowdyClient({
    httpUrl: ONE,
    wsUrl: 'wss://ck-api-1.example.test',
    fetch: net.fetch,
    realtime: {
      rediscover: async (appId) => {
        asked.push(appId);
        return { httpUrl: TWO, wsUrl: 'wss://ck-api-2.example.test' };
      },
    },
  });
  t.after(() => client.close());
  client.setToken(APP_TOKEN);
  for (let i = 0; i < 3; i++) await failed(client);
  assert.deepEqual(asked, [null]);
  assert.equal(client.graphql.getEndpoint(), `${TWO}/graphql`);
  assert.equal(client.realtime.wsUrl, 'wss://ck-api-2.example.test/graphql');
  assert.deepEqual(await ping(client), { ping: true });
});

test('the realtime connection\u2019s own re-discovery avoids what requests could not reach', async (t) => {
  // Requests found ONE unreachable and the client moved to TWO. Later the realtime
  // connection asks (its instance is draining), and the shared origin names ONE again.
  let names = TWO;
  const net = world({ 'ck-api-1.example.test': 'down', 'ck.example.test': (r) => (r.field === 'gameClientBootstrap' ? named(names) : data({ ping: true })) });
  const { client } = requestOnlyClient(t, net, { appId: '7' });
  for (let i = 0; i < 3; i++) await failed(client);
  assert.equal(client.graphql.getEndpoint(), `${TWO}/graphql`);

  names = ONE;
  await client.realtime.rediscoverEndpoint('server draining');
  assert.equal(client.graphql.getEndpoint(), `${SHARED}/graphql`, 'not back onto the address that did not answer');
  assert.equal(client.realtime.wsUrl, 'wss://ck.example.test/graphql');

  // An answer that names the address in use is no move for the realtime path: a draining
  // instance still answers, so the address in use does not count there.
  names = SHARED;
  await client.realtime.rediscoverEndpoint('server draining');
  assert.equal(client.graphql.getEndpoint(), `${SHARED}/graphql`);
});

test('a bare GraphQLClient tells its handler once the count is reached, and the handler may move it', async () => {
  const session = new SessionStore();
  session.setToken(APP_TOKEN);
  const sent = [];
  const graphql = new GraphQLClient(
    {
      graphqlEndpoint: `${ONE}/graphql`,
      fetch: async (url) => {
        sent.push(String(url));
        if (String(url).startsWith(ONE)) throw new TypeError('fetch failed');
        return data({ ping: true });
      },
    },
    session,
  );
  assert.equal(graphql.bearer(), APP_TOKEN);
  const told = [];
  graphql.setUnreachableHandler(2, (gone) => {
    told.push(gone);
    graphql.setEndpoint(`${TWO}/graphql`);
  });
  await assert.rejects(graphql.query('{ ping }'));
  assert.equal(told.length, 0);
  await assert.rejects(graphql.query('{ ping }'));
  assert.equal(told.length, 1);
  assert.equal(told[0].endpoint, `${ONE}/graphql`);
  assert.equal(told[0].failures, 2);
  assert.match(told[0].lastError, /fetch failed/);
  assert.deepEqual(await graphql.query('{ ping }'), { ping: true });
  assert.deepEqual(sent, [`${ONE}/graphql`, `${ONE}/graphql`, `${TWO}/graphql`]);

  // A handler that throws is contained, and null switches it off.
  graphql.setEndpoint(`${ONE}/graphql`);
  graphql.setUnreachableHandler(1, () => {
    throw new Error('handler broke');
  });
  await assert.rejects(graphql.query('{ ping }'), CrowdyNetworkError);
  graphql.setUnreachableHandler(1, null);
  await assert.rejects(graphql.query('{ ping }'), CrowdyNetworkError);
});

test('a request that names its endpoint goes there, and its failure says nothing of the client\u2019s own', async () => {
  const session = new SessionStore();
  const sent = [];
  const graphql = new GraphQLClient(
    {
      graphqlEndpoint: `${ONE}/graphql`,
      fetch: async (url) => {
        sent.push(String(url));
        if (String(url).startsWith(TWO)) throw new TypeError('fetch failed');
        return data({ ping: true });
      },
    },
    session,
  );
  let told = 0;
  graphql.setUnreachableHandler(1, () => (told += 1));
  await assert.rejects(graphql.query('{ ping }', {}, { endpoint: `${TWO}/graphql` }), CrowdyNetworkError);
  assert.equal(told, 0, 'TWO is not the endpoint the client uses');
  assert.deepEqual(await graphql.query('{ ping }'), { ping: true });
  assert.deepEqual(sent, [`${TWO}/graphql`, `${ONE}/graphql`]);
  assert.equal(graphql.getEndpoint(), `${ONE}/graphql`);
});

test('addressKey names the server a URL is on', () => {
  assert.equal(addressKey('https://CK-API-1.Example.Test/graphql'), 'ck-api-1.example.test');
  assert.equal(addressKey('wss://ck-api-1.example.test/realtime?x=1'), 'ck-api-1.example.test');
  assert.equal(addressKey('https://ck-api-1.example.test:443'), 'ck-api-1.example.test');
  assert.equal(addressKey('http://ck-api-1.example.test:80/'), 'ck-api-1.example.test');
  assert.equal(addressKey('https://ck-api-1.example.test:8443/graphql'), 'ck-api-1.example.test:8443');
  assert.equal(addressKey('http://localhost:3000'), 'localhost:3000');
  assert.equal(addressKey('ws://localhost:3000/graphql'), 'localhost:3000');
  assert.equal(addressKey('ck-api-1.example.test'), 'ck-api-1.example.test');
  assert.equal(addressKey('ck-api-1.example.test:443/graphql'), 'ck-api-1.example.test:443');
  assert.equal(addressKey('https://user:secret@ck-api-1.example.test/graphql'), 'ck-api-1.example.test');
  assert.equal(addressKey('https://[2001:db8::7]:8443/graphql'), '[2001:db8::7]:8443');
  assert.equal(addressKey('https://[2001:db8::7]/'), '[2001:db8::7]');
  assert.equal(addressKey(''), '');
  assert.equal(addressKey(null), '');
  assert.equal(addressKey('https:///graphql'), '');
});

test('UnreachableAddresses remembers eight addresses at most, five minutes each', () => {
  assert.equal(sdk.UNREACHABLE_ADDRESSES_MAX, 8);
  assert.equal(sdk.UNREACHABLE_ADDRESS_FORGET_MS, 300_000);
  const memory = new UnreachableAddresses();
  memory.remember('https://ck-api-1.example.test/graphql', 0);
  // The same server by another URL.
  assert.equal(memory.has('wss://ck-api-1.example.test/realtime', 1_000), true);
  assert.equal(memory.has('https://ck-api-2.example.test', 1_000), false);
  assert.equal(memory.has('https://ck-api-1.example.test', 299_999), true);
  assert.equal(memory.has('https://ck-api-1.example.test', 300_000), false, 'forgotten after five minutes');
  // Reported again, its time starts again.
  memory.remember('https://ck-api-1.example.test', 200_000);
  assert.equal(memory.has('https://ck-api-1.example.test', 400_000), true);

  // The ninth makes the one reported longest ago leave.
  const full = new UnreachableAddresses();
  for (let i = 1; i <= 8; i++) full.remember(`https://ck-api-${i}.example.test`, i);
  assert.equal(full.size(10), 8);
  full.remember('https://ck-api-1.example.test', 9); // reported again: no longer the oldest
  full.remember('https://ck-api-9.example.test', 10);
  assert.equal(full.size(10), 8);
  assert.equal(full.has('https://ck-api-2.example.test', 10), false);
  assert.equal(full.has('https://ck-api-1.example.test', 10), true);
  assert.equal(full.has('https://ck-api-9.example.test', 10), true);

  // An address that answered is forgotten, and a value that names no host is not kept.
  full.forget('wss://ck-api-9.example.test/graphql');
  assert.equal(full.has('https://ck-api-9.example.test', 10), false);
  full.remember('', 10);
  full.remember(null, 10);
  assert.equal(full.size(10), 7);
});

test('the errors a failed request raises are unchanged', async (t) => {
  const net = world({ 'ck-api-1.example.test': refused('UNAUTHENTICATED') });
  const { client } = requestOnlyClient(t, net, { appId: '7' });
  const error = await failed(client);
  assert.ok(error instanceof CrowdyGraphQLError);
  assert.equal(error.code, 'UNAUTHENTICATED');
});
