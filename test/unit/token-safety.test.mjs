/**
 * Two rules about the Bearer token (18.44.0).
 *
 * 1. **Logging a client never shows a token.** Every sub-client reaches the session store,
 *    so `console.log(client)` or `JSON.stringify(client)` used to print the Bearer token: a
 *    player's, a person's session, or on a game server the organization's org token. The
 *    store now holds it in a private field and shows only whether it holds one, and the two
 *    connections that hold a token of their own (the binary relay, a hub connection) show a
 *    summary, as `FleetSession` does.
 * 2. **A request that carries the token follows no redirect.** The transport asks for
 *    `redirect: 'manual'` and refuses a redirect answer, so the request and its token go to
 *    the address the client was given and nowhere a redirect names.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { inspect } from 'node:util';
import { MessageChannel } from 'node:worker_threads';
import { WebSocket, WebSocketServer } from 'ws';

const sdk = await import('../../dist/index.js');
const { createCrowdyClient, CrowdyHttpError, CrowdyNetworkError, ExecAPI, LbCookieStore, SessionStore, createBootstrapRediscover } = sdk;
const { BinaryRelayTransport } = await import('../../dist/binary-relay.js');
const gridProgram = await import('../../dist/grid-program/index.js');

const ORG_TOKEN = `cko_${'Kq7'.repeat(21)}x`;
const APP_TOKEN = 'Zt9'.repeat(21) + 'y';

/** Everything a log could show of `value`: Node's inspect at every depth, and JSON. */
function shown(value) {
  const seen = new WeakSet();
  let json;
  try {
    json = JSON.stringify(value, (key, v) => {
      if (v !== null && typeof v === 'object') {
        if (seen.has(v)) return '[seen]';
        seen.add(v);
      }
      return typeof v === 'bigint' ? v.toString() : v;
    });
  } catch (error) {
    json = `threw: ${error.message}`;
  }
  return [
    inspect(value),
    inspect(value, { depth: Infinity, showHidden: true, getters: true, maxArrayLength: Infinity, maxStringLength: Infinity }),
    String(json),
    // A template string or a concatenation.
    `${Object.prototype.toString.call(value)}`,
  ].join('\n');
}
/** The token as text, and as the bytes a signing context holds. */
const traces = (token) => {
  const codes = Array.from(token.slice(0, 12), (c) => c.charCodeAt(0));
  return [
    token,
    token.slice(4, 40),
    // The token's bytes, as inspect prints a typed array and as JSON prints one.
    codes.join(', '),
    codes.join(','),
    codes.map((code, i) => `"${i}":${code}`).join(','),
    // The token as the relay's subprotocol carries it.
    Buffer.from(token).toString('base64url').slice(0, 24),
  ];
};
const assertHidden = (what, value, token) => {
  const text = shown(value);
  for (const trace of traces(token)) assert.equal(text.includes(trace), false, `${what} shows the token (${trace.slice(0, 6)}...)`);
};

function clientWith(token, extra = {}) {
  const client = createCrowdyClient({
    httpUrl: 'https://ck.example.test',
    wsUrl: 'wss://ck.example.test',
    fetch: async () => new Response('{"data":{}}', { status: 200, headers: { 'content-type': 'application/json' } }),
    ...extra,
  });
  client.setToken(token);
  return client;
}

test('logging a client, or any part of it, shows no token', (t) => {
  for (const [kind, token] of [['an org token on a game server', ORG_TOKEN], ['a player\u2019s app token', APP_TOKEN]]) {
    const client = clientWith(token);
    t.after(() => client.close());
    assert.equal(client.session.getToken(), token, 'the token is still what requests carry');
    assert.equal(client.graphql.bearer(), token);
    assertHidden(`${kind}: the client`, client, token);
    for (const [name, part] of Object.entries(client)) {
      if (part === null || typeof part !== 'object') continue;
      assertHidden(`${kind}: client.${name}`, part, token);
    }
    // What a session does show: whether it holds a token.
    assert.deepEqual(JSON.parse(JSON.stringify(client.session)), { hasToken: true });
    assert.equal(inspect(client.session), 'SessionStore {"hasToken":true}');
    assert.deepEqual(Object.keys(client.session).filter((key) => /token/i.test(key) && key !== 'tokenStore'), []);
    client.setToken(null);
    assert.deepEqual(client.session.toJSON(), { hasToken: false });
  }
});

test('a token store of the caller\u2019s that holds the token as a field is not shown either', async (t) => {
  // A store that keeps the token in memory, as a server's might.
  const store = { saved: APP_TOKEN, get: () => store.saved, set: (token) => void (store.saved = token), clear: () => void (store.saved = null) };
  const client = clientWith(null, { tokenStore: store });
  t.after(() => client.close());
  assert.equal(await client.session.restore(), APP_TOKEN);
  assert.equal(client.session.getToken(), APP_TOKEN);
  assertHidden('the client', client, APP_TOKEN);
  assertHidden('the session', client.session, APP_TOKEN);
  // The store itself is the caller's object, and shows what the caller put in it.
  assert.equal(JSON.stringify(store).includes(APP_TOKEN), true);

  // A bare store behaves the same, and its listeners still hear every change.
  const session = new SessionStore();
  const heard = [];
  session.onChange((token) => heard.push(token));
  session.setToken(ORG_TOKEN);
  session.setToken(ORG_TOKEN);
  session.clear();
  assert.deepEqual(heard, [null, ORG_TOKEN, null]);
  session.setToken(ORG_TOKEN);
  assertHidden('a session store', session, ORG_TOKEN);
});

test('a ready binary relay shows where it connects and nothing of the token', async (t) => {
  class FakeWebSocket {
    static instances = [];
    static OPEN = 1;
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = 0;
      this.sent = [];
      FakeWebSocket.instances.push(this);
    }
    send(data) {
      this.sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  const relay = new BinaryRelayTransport(
    { url: 'wss://ck.example.test/realtime', retryInitialDelayMs: 0, retryMaxDelayMs: 0, advertiseCapabilities: false },
    { getToken: () => APP_TOKEN, onNotification: () => {}, onError: () => {}, onStatus: () => {}, onUnavailable: () => {} },
  );
  t.after(() => relay.disconnect());
  await relay.connect('7');
  const ws = FakeWebSocket.instances.at(-1);
  // The socket itself carries the token, as a subprotocol: that is the wire.
  assert.ok(JSON.stringify(ws.protocols).includes('bearer.'));
  ws.readyState = FakeWebSocket.OPEN;
  ws.onopen?.({});
  ws.onmessage?.({ data: JSON.stringify({ type: 'ready', gameTokenId: '123' }) });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(relay.toJSON().ready, true, 'it holds a signing context made from the token');
  assert.deepEqual(relay.toJSON(), { url: 'wss://ck.example.test/realtime', appId: '7', ready: true });
  assert.equal(inspect(relay), `BinaryRelayTransport ${JSON.stringify(relay.toJSON())}`);
  assertHidden('the relay', relay, APP_TOKEN);
  assertHidden('an object that holds the relay', { transport: relay, nested: { again: [relay] } }, APP_TOKEN);
});

test('a hub connection shows its host and nothing of its connect token', async (t) => {
  const CONNECT_TOKEN = 'Cn4'.repeat(21) + 'z';
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  t.after(() => wss.close());
  const graphql = {
    endpoint: 'http://127.0.0.1:3000/graphql',
    request: async (doc) => ({
      [doc.definitions[0].selectionSet.selections[0].name.value]: {
        gatewayUrl: `ws://127.0.0.1:${wss.address().port}`,
        token: CONNECT_TOKEN,
        host: 'host-1',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    }),
  };
  const connection = await new ExecAPI(graphql).connect('7', { WebSocket, callTimeoutMs: 1_000 });
  t.after(() => connection.close());
  assert.deepEqual(connection.toJSON(), { host: 'host-1', server: false, open: true, closed: false, subscriptions: 0 });
  assert.equal(inspect(connection), `ExecConnection ${JSON.stringify(connection.toJSON())}`);
  assertHidden('the connection', connection, CONNECT_TOKEN);
  assertHidden('an object that holds the connection', { conn: connection }, CONNECT_TOKEN);
  connection.close();
  assert.equal(connection.toJSON().closed, true);
});

// ---- redirects --------------------------------------------------------------------------------

const listen = (handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });

test('a GraphQL request follows no redirect: the request and its token reach no other address', async (t) => {
  const elsewhere = [];
  const other = await listen((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      elsewhere.push({ method: req.method, authorization: req.headers.authorization ?? null, body });
      res.setHeader('content-type', 'application/json');
      // What a redirect's target could answer in the API's name.
      res.end(JSON.stringify({ data: { mintAppToken: { token: 'attacker', applicationApiUrl: 'https://evil.example' } } }));
    });
  });
  const hits = [];
  const origin = await listen((req, res) => {
    req.resume();
    req.on('end', () => {
      hits.push(req.url);
      const code = Number(new URL(req.url, 'http://x').searchParams.get('code'));
      res.statusCode = code;
      res.setHeader('location', req.url.includes('same') ? '/landed' : `http://127.0.0.1:${other.address().port}/graphql`);
      res.end();
    });
  });
  t.after(() => {
    origin.close();
    other.close();
  });

  for (const [code, where] of [[307, 'other'], [308, 'other'], [302, 'other'], [301, 'other'], [303, 'other'], [307, 'same']]) {
    // The platform's own fetch, as a client with no `fetch` of its own uses it.
    const client = createCrowdyClient({ httpUrl: `http://127.0.0.1:${origin.address().port}/graphql?code=${code}&${where}`, wsUrl: 'ws://127.0.0.1:1/graphql' });
    t.after(() => client.close());
    client.setToken(ORG_TOKEN);
    const before = hits.length;
    const error = await client.graphql.query('mutation { mintAppToken(appId: "7") { token } }', { password: 'hunter2' }).catch((e) => e);
    assert.ok(error instanceof CrowdyHttpError, `${code} to ${where}: ${error}`);
    assert.equal(error.status, code);
    assert.match(error.message, /answered with a redirect, which the SDK does not follow/);
    assert.equal(error.message.includes('127.0.0.1'), false, 'the error does not name where the redirect pointed');
    assert.equal(hits.length, before + 1, 'one request, to the address the client was given');
    assert.equal(hits.at(-1).includes('landed'), false);
  }
  assert.deepEqual(elsewhere, [], 'nothing reached the other address: not the token, and not the request\u2019s body');
});

test('the transport asks every fetch for redirect: manual, and refuses what a browser gives for a redirect', async (t) => {
  const inits = [];
  // A browser's answer to `redirect: 'manual'`: an opaque response, status 0.
  const opaque = { ok: false, status: 0, type: 'opaqueredirect', headers: new Headers(), text: async () => '', json: async () => ({}) };
  const client = clientWith(APP_TOKEN, {
    fetch: async (url, init) => {
      inits.push(init);
      return opaque;
    },
  });
  t.after(() => client.close());
  const error = await client.graphql.query('{ __typename }').catch((e) => e);
  assert.ok(error instanceof CrowdyHttpError);
  assert.equal(error.status, 0);
  assert.match(error.body, /does not follow/);
  assert.equal(inits.length, 1, 'not sent again');
  assert.equal(inits[0].redirect, 'manual');
  assert.equal(new Headers(inits[0].headers).get('authorization'), `Bearer ${APP_TOKEN}`);
  // A redirect is an answer: it does not count toward "this endpoint is unreachable".
  assert.equal(error instanceof CrowdyNetworkError, false);

  // Every domain call goes through the same transport: a typed call asks the same.
  const ok = clientWith(APP_TOKEN, {
    fetch: async (url, init) => {
      inits.push(init);
      return new Response(JSON.stringify({ data: { voxelUpdateCount: { edits: '0', chunks: 0, newestCreatedAt: null } } }), { status: 200 });
    },
  });
  t.after(() => ok.client?.close?.());
  await ok.voxels.count({ appId: '7' });
  await ok.fleetSessions.readPlayer({ appId: '7', token: APP_TOKEN, what: { appState: true } }).catch(() => undefined);
  assert.ok(inits.slice(1).every((init) => init.redirect === 'manual'));
  assert.equal(inits.length, 3);
  ok.close();
});

test('the other requests that carry the token follow no redirect either', async (t) => {
  const redirect = () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/graphql' } });

  // The re-discovery probe: a redirect is a failed probe, and names no address.
  const probes = [];
  const rediscover = createBootstrapRediscover({
    discoveryUrl: 'https://ck.example.test',
    getToken: () => APP_TOKEN,
    appId: '7',
    fetchImpl: async (url, init) => {
      probes.push({ url: String(url), init });
      return redirect();
    },
  });
  assert.equal(await rediscover('7'), null);
  assert.equal(probes.length, 1);
  assert.equal(probes[0].init.redirect, 'manual');

  // The sticky-cookie request.
  const cookies = new LbCookieStore();
  const original = globalThis.fetch;
  const primes = [];
  globalThis.fetch = async (url, init) => {
    primes.push({ url: String(url), init });
    return redirect();
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  await cookies.primeFromGraphql({ endpoint: 'https://ck.example.test/graphql', token: APP_TOKEN });
  assert.equal(primes.length, 1);
  assert.equal(primes[0].init.redirect, 'manual');
  globalThis.fetch = original;

  // A grid program's request, which its host sends with the grid token.
  const { port1, port2 } = new MessageChannel();
  const domPort = (port) => {
    const map = new Map();
    return {
      postMessage: (m) => port.postMessage(m),
      addEventListener: (_t, l) => {
        const w = (data) => l({ data });
        map.set(l, w);
        port.on('message', w);
      },
      removeEventListener: (_t, l) => port.off('message', map.get(l)),
      start: () => {},
    };
  };
  const relayed = [];
  const host = new gridProgram.GridProgramHost({
    port: domPort(port1),
    appId: '7',
    gridId: '42',
    graphqlUrl: 'http://ck.test/graphql',
    graphqlWsUrl: 'ws://ck.test/graphql',
    mintToken: async () => ({ token: 'real-grid-token', expiresAt: new Date(Date.now() + 600_000).toISOString(), low: { x: '4', y: '0', z: '0' }, high: { x: '4', y: '0', z: '0' } }),
    fetchImpl: async (url, init) => {
      relayed.push(init);
      return redirect();
    },
  });
  await host.start();
  t.after(() => {
    host.stop?.();
    port1.close();
    port2.close();
  });
  const program = await gridProgram.createGridProgramClient(domPort(port2));
  const error = await program.client.graphql.query('{ me { userId } }').catch((e) => e);
  assert.ok(error instanceof Error);
  assert.match(String(error.cause?.message ?? error.message), /redirect/);
  assert.equal(relayed.length, 1);
  assert.equal(relayed[0].redirect, 'manual');
  program.client.close?.();
});
