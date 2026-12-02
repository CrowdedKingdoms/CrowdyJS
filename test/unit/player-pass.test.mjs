/**
 * The player pass (18.43.0; Application API v2.96.0, ck-exec 0.27.0).
 *
 * An organization's game server holds one hub connection and makes hub calls for the players
 * it names (call-as). An app can require a player's pass for that: a signed statement from
 * Crowded Kingdoms that the player is signed in to the app. The server shows it on its
 * connection with `vouch`, client frame 0x06.
 *
 * What the SDK carries: `playerPass` on every app-token answer, `portal.playerPass()` for a
 * token in hand, `ExecConnection.vouch`, the two refusals as fields of `CrowdyExecError`,
 * and the app's setting (`exec.callAsPolicy`, `exec.setCallAsPolicy`).
 *
 * The frames are ck-exec's shared cases (`fixtures/exec-client-frames.json`, a copy of
 * `crates/ckx-proto/tests/client-frames.json`), so the gateway here answers with those bytes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { encode } from '@msgpack/msgpack';
import { buildSchema, parse, validate } from 'graphql';

const sdk = await import('../../dist/index.js');
const { createCrowdyClient, CrowdyExecError, CrowdyGraphQLError, ExecAPI, ExecConnection, encodeExecFrame, decodeExecFrame } = sdk;
const { PortalAPI } = await import('../../dist/domains/portal.js');
const generated = await import('../../dist/generated/graphql.js');

const repo = fileURLToPath(new URL('../../', import.meta.url));
const schema = buildSchema(readFileSync(`${repo}schema.gql`, 'utf8'));
const fixture = JSON.parse(readFileSync(new URL('./fixtures/exec-client-frames.json', import.meta.url)));
const hex = (b) => Buffer.from(b).toString('hex');
const bytes = (h) => new Uint8Array(Buffer.from(h, 'hex'));

/** A shared case by its name. */
const shared = (list, name) => {
  const found = fixture[list].find((e) => e.name === name);
  assert.ok(found, `the copy of ck-exec's frames has "${name}"`);
  return found;
};
const VOUCH = shared('client', "vouch: a server shows a player's pass");
const VOUCH_BIG = shared('client', 'vouch with a player id past 2^53');
const REPLY_OK = shared('server', 'reply ok to a vouch, empty payload');
const REPLY_PASS_INVALID = shared('server', 'reply denied: a vouch whose pass was not taken');
const REPLY_PASS_REQUIRED = shared('server', 'reply denied: a call-as that needs a pass');
/** A stand-in of a pass's shape, as the shared cases carry: three base64url parts. */
const PASS = VOUCH.frame.pass;

// ---------------------------------------------------------------------------
// The frame
// ---------------------------------------------------------------------------

test('vouch is client frame 0x06: rid, player, and the pass with a 16-bit length, nothing after it', () => {
  for (const e of [VOUCH, VOUCH_BIG]) {
    assert.equal(hex(encodeExecFrame(e.frame)), e.hex, e.name);
    assert.ok(e.hex.startsWith('06'), e.name);
  }
  assert.ok(BigInt(VOUCH_BIG.frame.player) > BigInt(Number.MAX_SAFE_INTEGER));
  // rid:u32 player:u64 pass:str16, little endian.
  assert.equal(
    hex(encodeExecFrame({ kind: 'vouch', rid: 1, player: 258n, pass: 'ab' })),
    '06' + '01000000' + '0201000000000000' + '0200' + '6162',
  );
});

test('a pass that is no pass is refused before anything is encoded, and never shown', () => {
  assert.equal(sdk.EXEC_PASS_MAX_BYTES, 2_048);
  const frame = (pass) => () => encodeExecFrame({ kind: 'vouch', rid: 1, player: 42, pass });
  // 2,048 bytes is taken, one more is refused: a host does not read a longer one.
  assert.equal(encodeExecFrame({ kind: 'vouch', rid: 1, player: 42, pass: 'p'.repeat(2_048) }).length, 1 + 4 + 8 + 2 + 2_048);
  const secret = `secret-${'x'.repeat(2_048)}`;
  assert.throws(frame(secret), (error) => {
    assert.ok(error instanceof RangeError);
    assert.match(error.message, /^pass is 2055 bytes, and a pass is 2048 bytes at most$/);
    assert.ok(!error.message.includes('secret'));
    return true;
  });
  // Bytes are counted, not characters.
  assert.throws(frame('\u00e9'.repeat(1_025)), /pass is 2050 bytes/);
  for (const [bad, said] of [['', 'an empty string'], [null, 'null'], [undefined, 'a value of type undefined'], [42, 'a value of type number'], [{ pass: PASS }, 'a value of type object']]) {
    assert.throws(frame(bad), (error) => error instanceof TypeError && error.message.endsWith(`was ${said}`), said);
  }
  assert.throws(() => encodeExecFrame({ kind: 'vouch', rid: 1, player: -1, pass: PASS }), RangeError);
});

test('the three replies of the shared cases decode, and their refusals are read by their code', () => {
  const ok = decodeExecFrame(bytes(REPLY_OK.hex));
  assert.deepEqual({ kind: ok.kind, rid: ok.rid, status: ok.status, length: ok.payload.length }, { kind: 'reply', rid: 7, status: 0, length: 0 });

  const text = (e) => new TextDecoder().decode(decodeExecFrame(bytes(e.hex)).payload);
  const required = new CrowdyExecError('Denied', text(REPLY_PASS_REQUIRED));
  assert.equal(required.passRequired, true);
  assert.equal(required.passInvalid, false);
  assert.equal(required.retryable, false);
  const invalid = new CrowdyExecError('Denied', text(REPLY_PASS_INVALID));
  assert.equal(invalid.passInvalid, true);
  assert.equal(invalid.passRequired, false);

  assert.equal(sdk.EXEC_PASS_REQUIRED, 'PASS_REQUIRED');
  assert.equal(sdk.EXEC_PASS_INVALID, 'PASS_INVALID');
  // The code before the colon is matched; the sentence after it may change.
  assert.equal(new CrowdyExecError('Denied', 'PASS_REQUIRED: another wording entirely').passRequired, true);
  // Another status, another refusal, or the code anywhere but the start is neither.
  for (const other of [
    new CrowdyExecError('Denied', 'not a server connection'),
    new CrowdyExecError('AppError', 'PASS_REQUIRED: a handler said so'),
    new CrowdyExecError('Denied', 'see PASS_REQUIRED: in the docs'),
    new CrowdyExecError('Denied', 'PASS_REQUIRED'),
    new CrowdyExecError('Busy', 'rate limited: retry in 40 ms'),
  ]) {
    assert.equal(other.passRequired, false, other.message);
    assert.equal(other.passInvalid, false, other.message);
  }
});

// ---------------------------------------------------------------------------
// The connection
// ---------------------------------------------------------------------------

/** A gateway that records each frame's bytes and answers with what `respond` gives. */
async function gateway(respond) {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const gw = { wss, frames: [], sockets: 0, url: `ws://127.0.0.1:${wss.address().port}` };
  wss.on('connection', (ws) => {
    const n = gw.sockets++;
    ws.on('message', (data) => {
      const b = Buffer.from(data);
      const frame = { socket: n, tag: b[0], rid: b.readUInt32LE(1), hex: b.toString('hex') };
      gw.frames.push(frame);
      const answer = respond(frame, ws);
      if (answer) ws.send(answer);
    });
  });
  return gw;
}

/** A reply frame for `rid` with the status and payload of a shared reply case. */
function replyAs(sharedReply, rid) {
  const b = Buffer.from(sharedReply.hex, 'hex');
  b.writeUInt32LE(rid, 1);
  return b;
}

const opts = { WebSocket, callTimeoutMs: 2_000 };

test('vouch sends frame 0x06 with the pass as it was given, and resolves ok', async (t) => {
  const gw = await gateway((f) => replyAs(REPLY_OK, f.rid));
  t.after(() => gw.wss.close());
  const c = await ExecConnection.openAsServer(gw.url, 'server-token', opts);
  t.after(() => c.close());

  assert.deepEqual(await c.vouch(42, PASS), { ok: true });
  assert.deepEqual(await c.vouch('18446744073709551614', PASS), { ok: true });
  assert.deepEqual(await c.vouch(42n, PASS), { ok: true });
  // The bytes are the shared cases' with this connection's rid.
  const withRid = (e, rid) => {
    const b = Buffer.from(e.hex, 'hex');
    b.writeUInt32LE(rid, 1);
    return b.toString('hex');
  };
  assert.equal(gw.frames[0].hex, withRid(VOUCH, gw.frames[0].rid));
  assert.equal(gw.frames[1].hex, withRid(VOUCH_BIG, gw.frames[1].rid));
  assert.equal(gw.frames.every((f) => f.tag === 0x06), true);
});

test('a vouch the gateway refuses resolves with the refusal, readable as PASS_INVALID', async (t) => {
  let answer = REPLY_PASS_INVALID;
  const gw = await gateway((f) => (typeof answer === 'function' ? answer(f) : replyAs(answer, f.rid)));
  t.after(() => gw.wss.close());
  const c = await ExecConnection.openAsServer(gw.url, 'server-token', opts);
  t.after(() => c.close());

  const refused = await c.vouch(42, PASS);
  assert.equal(refused.ok, false);
  assert.ok(refused.error instanceof CrowdyExecError);
  assert.equal(refused.error.status, 'Denied');
  assert.equal(refused.error.passInvalid, true);
  assert.equal(refused.error.passRequired, false);
  assert.match(refused.error.message, /^Denied: PASS_INVALID: the pass has expired$/);
  assert.ok(!refused.error.message.includes(PASS), 'the pass is in no message');

  // Any other reply that is not Ok is a refusal too, with its own readers: the vouch was
  // over the connection's call budget.
  answer = (f) => Buffer.concat([Buffer.from([0x81]), Buffer.from(f.hex.slice(2, 10), 'hex'), Buffer.from([2]), Buffer.from('rate limited: retry in 250 ms')]);
  const busy = await c.vouch(42, PASS);
  assert.equal(busy.ok, false);
  assert.equal(busy.error.status, 'Busy');
  assert.equal(busy.error.rateLimited, true);
  assert.equal(busy.error.retryAfterMs, 250);
  assert.equal(busy.error.passInvalid, false);
  assert.equal(gw.frames.length, 2, 'a refused vouch is not sent again');
});

test('a call-as an app refuses for want of a pass is Denied with passRequired, and works after a vouch', async (t) => {
  const vouched = new Set();
  const gw = await gateway((f) => {
    if (f.tag === 0x06) {
      vouched.add(f.hex.slice(10, 26));
      return replyAs(REPLY_OK, f.rid);
    }
    // A call-as: taken only for a player this connection vouched for.
    return vouched.has(f.hex.slice(10, 26))
      ? Buffer.concat([Buffer.from([0x81]), Buffer.from(f.hex.slice(2, 10), 'hex'), Buffer.from([0]), Buffer.from(encode({ gold: 10 }))])
      : replyAs(REPLY_PASS_REQUIRED, f.rid);
  });
  t.after(() => gw.wss.close());
  const c = await ExecConnection.openAsServer(gw.url, 'server-token', opts);
  t.after(() => c.close());

  const refused = await c.callAs(42, 'player', 'p-42', 'grant', { gold: 10 }).catch((e) => e);
  assert.ok(refused instanceof CrowdyExecError);
  assert.equal(refused.status, 'Denied');
  assert.equal(refused.passRequired, true);
  assert.equal(refused.passInvalid, false);
  // callAsRaw raises the same refusal.
  assert.equal((await c.callAsRaw(42, 'player', 'p-42', 'grant').catch((e) => e)).passRequired, true);

  // The SDK did not vouch by itself and did not call again: two call-as frames, no 0x06.
  assert.deepEqual(gw.frames.map((f) => f.tag), [0x05, 0x05]);

  assert.deepEqual(await c.vouch(42, PASS), { ok: true });
  assert.deepEqual(await c.callAs(42, 'player', 'p-42', 'grant', { gold: 10 }), { gold: 10 });
  // Another player still needs their own pass.
  assert.equal((await c.callAs(43, 'player', 'p-43', 'grant').catch((e) => e)).passRequired, true);
});

test('the SDK never vouches by itself: connecting, calling and reconnecting send no frame 0x06', async (t) => {
  const gw = await gateway((f, ws) => {
    if (f.tag === 0x06) return replyAs(REPLY_OK, f.rid);
    return Buffer.concat([Buffer.from([0x81]), Buffer.from(f.hex.slice(2, 10), 'hex'), Buffer.from([0]), Buffer.from(encode(null))]);
  });
  t.after(() => gw.wss.close());
  let dials = 0;
  const exec = new ExecAPI({
    endpoint: 'http://127.0.0.1:3000/graphql',
    request: async () => ({
      execConnectAsServer: { gatewayUrl: gw.url, token: `token-${++dials}`, host: `host-${dials}`, expiresAt: new Date(Date.now() + 60_000).toISOString() },
    }),
  });
  const c = await exec.connectAsServer('7', opts);
  t.after(() => c.close());
  assert.deepEqual(await c.vouch(42, PASS), { ok: true });
  await c.callAs(42, 'player', 'p-42', 'state');

  // The host goes away. The connection comes back, and its passes are the server's to show
  // again: onReconnect is where.
  let reconnected = 0;
  c.onReconnect(() => (reconnected += 1));
  for (const ws of gw.wss.clients) ws.terminate();
  await c.callAs(42, 'player', 'p-42', 'state');
  assert.equal(reconnected, 1);
  assert.equal(gw.sockets, 2);
  assert.deepEqual(
    gw.frames.filter((f) => f.socket === 1).map((f) => f.tag),
    [0x05],
    'nothing but the call went to the new connection',
  );
  assert.equal(gw.frames.filter((f) => f.tag === 0x06).length, 1, 'only the vouch the server made');
});

test('vouch is refused locally on a connection that is not a server\u2019s, and nothing is sent', async (t) => {
  const gw = await gateway(() => assert.fail('nothing is sent'));
  t.after(() => gw.wss.close());
  const c = await ExecConnection.open(gw.url, 'player-token', opts);
  t.after(() => c.close());
  assert.equal(c.isServer, false);
  await assert.rejects(c.vouch(42, PASS), (error) => {
    assert.ok(error instanceof CrowdyExecError);
    assert.equal(error.status, 'Denied');
    assert.match(error.message, /vouch is for an organization's game server/);
    return true;
  });
  // On a server connection a pass that is no pass is refused before anything is sent.
  const server = await ExecConnection.openAsServer(gw.url, 'server-token', opts);
  t.after(() => server.close());
  await assert.rejects(server.vouch(42, ''), TypeError);
  await assert.rejects(server.vouch(42, 'p'.repeat(2_049)), RangeError);
  await assert.rejects(server.vouch('not-a-player', PASS), RangeError);
  assert.equal(gw.frames.length, 0);
});

// ---------------------------------------------------------------------------
// The Application API's part
// ---------------------------------------------------------------------------

const APP_TOKEN = 'a'.repeat(64);

/** A client and the requests it sent to a stub that answers by root field. */
function client(t, answers) {
  const requests = [];
  const made = createCrowdyClient({
    httpUrl: 'https://ck.example.test',
    wsUrl: 'wss://ck.example.test',
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body);
      const op = parse(body.query).definitions.find((d) => d.kind === 'OperationDefinition');
      const field = op.selectionSet.selections[0];
      const request = {
        operation: op.name?.value,
        kind: op.operation,
        field: field.name.value,
        selected: field.selectionSet?.selections.map((s) => s.alias?.value ?? s.name.value) ?? [],
        variables: body.variables,
        authorization: new Headers(init.headers).get('authorization'),
        document: parse(body.query),
      };
      requests.push(request);
      const answer = answers[request.field];
      return new Response(JSON.stringify(typeof answer === 'function' ? answer(request) : { data: { [request.field]: answer } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  made.setToken(APP_TOKEN);
  t.after(() => made.close());
  return { client: made, requests };
}

test('portal.playerPass asks playerPass with the token the client holds, and stores nothing', async (t) => {
  const { client: c, requests } = client(t, { playerPass: { pass: PASS, expiresAt: '2026-12-02T06:40:00.000Z' } });
  assert.deepEqual(await c.portal.playerPass(), { pass: PASS, expiresAt: '2026-12-02T06:40:00.000Z' });
  const [request] = requests;
  assert.equal(request.kind, 'query');
  assert.equal(request.field, 'playerPass');
  assert.deepEqual(request.selected, ['pass', 'expiresAt']);
  assert.deepEqual(request.variables, {});
  assert.equal(request.authorization, `Bearer ${APP_TOKEN}`);
  assert.deepEqual(validate(schema, request.document), []);
  assert.equal(c.getToken(), APP_TOKEN);
});

test('with another kind of token the API refuses, and the refusal is readable', async (t) => {
  const refuse = (code) => () => ({ errors: [{ message: 'refused', extensions: { code } }], data: null });
  // A session token: APP_TOKEN_REQUIRED. The SDK sent the request and judged nothing itself.
  const session = client(t, { playerPass: refuse('APP_TOKEN_REQUIRED') });
  session.client.setToken('s'.repeat(64));
  const error = await session.client.portal.playerPass().catch((e) => e);
  assert.ok(error instanceof CrowdyGraphQLError);
  assert.equal(error.code, 'APP_TOKEN_REQUIRED');
  assert.equal(sdk.APP_TOKEN_REQUIRED_CODE, 'APP_TOKEN_REQUIRED');
  assert.equal(sdk.appTokenRequiredOf(error), true);
  assert.equal(sdk.orgTokenRequiredOf(error), false);
  assert.equal(session.requests.length, 1);

  // An org token: ORG_TOKEN_NOT_ALLOWED, which has no reader of its own.
  const org = client(t, { playerPass: refuse('ORG_TOKEN_NOT_ALLOWED') });
  org.client.setToken(`cko_${'k'.repeat(64)}`);
  const refused = await org.client.portal.playerPass().catch((e) => e);
  assert.equal(refused.code, 'ORG_TOKEN_NOT_ALLOWED');
  assert.equal(sdk.appTokenRequiredOf(refused), false);
});

test('every app-token answer selects playerPass and hands it back', async () => {
  const answer = {
    token: 't'.repeat(64),
    gameTokenId: '9001',
    userId: '4242',
    appId: '7',
    expiresAt: '2026-12-02T06:40:00.000Z',
    applicationApiUrl: null,
    applicationApiWsUrl: null,
    gameApiUrl: null,
    gameApiWsUrl: null,
    discoveryUrl: null,
    launchUrl: null,
    playerPass: PASS,
    runtimeGate: { status: 'ACTIVE', reason: null },
    authorizedServer: null,
  };
  const calls = [];
  const gql = {
    getEndpoint: () => 'https://ck.example.test/graphql',
    request: async (document) => {
      const operation = document.definitions.find((d) => d.kind === 'OperationDefinition');
      const field = operation.selectionSet.selections[0];
      calls.push({ document, field: field.name.value, selected: field.selectionSet.selections.map((s) => s.alias?.value ?? s.name.value) });
      return { [field.name.value]: answer };
    },
  };
  const portal = new PortalAPI(gql, { setToken() {}, getToken: () => 'session' });
  const answers = [
    await portal.mintAppToken('7'),
    await portal.exchangeCode('code', 'verifier'),
    await portal.refresh(),
    await portal.refresh({ ip4: '203.0.113.7', clientPort: 9091 }),
    await portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: 'a.b.c' }),
    await portal.signInWithMinecraft({ appId: '7', username: 'Steve', serverId: 'a'.repeat(40), birthDate: '2000-01-01', country: 'US', acceptedDocuments: [] }),
  ];
  for (const got of answers) assert.equal(got.playerPass, PASS);
  assert.deepEqual(
    calls.map((c) => c.field),
    ['mintAppToken', 'exchangePortalCode', 'refreshAppToken', 'refreshAppToken', 'exchangeManagedPlayerAssertion', 'signInWithMinecraft'],
  );
  for (const call of calls) {
    assert.ok(call.selected.includes('playerPass'), `${call.field} selects playerPass`);
    assert.deepEqual(validate(schema, call.document), [], `${call.field} is valid against the release's schema`);
  }
  // Null where hubs are not set up on the tier, and a string otherwise.
  assert.equal(String(schema.getType('AppTokenResponse').getFields().playerPass.type), 'String');
  // A token the device was given without a pass is stored as before.
  const { playerPass: _, ...without } = answer;
  assert.equal(portal.adoptAppToken(without).playerPass, undefined);
});

test('exec.callAsPolicy and exec.setCallAsPolicy pass their arguments through and drop __typename', async (t) => {
  let requiresPass = false;
  const { client: c, requests } = client(t, {
    execCallAsPolicy: () => ({ data: { execCallAsPolicy: { __typename: 'ExecCallAsPolicy', appId: '7', requiresPass } } }),
    setExecCallAsPolicy: (request) => {
      requiresPass = request.variables.input.requiresPass;
      return { data: { setExecCallAsPolicy: { __typename: 'ExecCallAsPolicy', appId: '7', requiresPass } } };
    },
  });
  assert.deepEqual(await c.exec.callAsPolicy('7'), { appId: '7', requiresPass: false });
  assert.deepEqual(await c.exec.setCallAsPolicy({ appId: '7', requiresPass: true }), { appId: '7', requiresPass: true });
  assert.deepEqual(await c.exec.callAsPolicy('7'), { appId: '7', requiresPass: true });

  assert.deepEqual(requests.map((r) => [r.kind, r.field]), [['query', 'execCallAsPolicy'], ['mutation', 'setExecCallAsPolicy'], ['query', 'execCallAsPolicy']]);
  assert.deepEqual(requests[0].variables, { appId: '7' });
  assert.deepEqual(requests[1].variables, { input: { appId: '7', requiresPass: true } });
  assert.deepEqual(requests[0].selected, ['appId', 'requiresPass']);
  assert.deepEqual(validate(schema, generated.ExecCallAsPolicyDocument), []);
  assert.deepEqual(validate(schema, generated.SetExecCallAsPolicyDocument), []);
  assert.deepEqual(Object.keys(schema.getType('SetExecCallAsPolicyInput').getFields()).sort(), ['appId', 'requiresPass']);
});

test('the setting\u2019s refusals are the API\u2019s: no hubs deployed, and a tier whose hubs do not check passes yet', async (t) => {
  for (const code of ['NOT_FOUND', 'FEATURE_DISABLED', 'FORBIDDEN']) {
    const { client: c, requests } = client(t, {
      setExecCallAsPolicy: () => ({ errors: [{ message: 'refused', extensions: { code } }], data: null }),
    });
    const error = await c.exec.setCallAsPolicy({ appId: '7', requiresPass: true }).catch((e) => e);
    assert.ok(error instanceof CrowdyGraphQLError, code);
    assert.equal(error.code, code);
    assert.equal(requests.length, 1, 'not sent again');
  }
});
