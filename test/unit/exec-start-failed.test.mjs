/**
 * A hub whose own start failed (18.44.0, ck-exec 0.28.0). Its callers are answered
 * `Unavailable` with a message that starts `START_FAILED: `: the platform holds the hub back,
 * and calling again before the hold ends starts nothing.
 *
 * - `CrowdyExecError.startFailed` is true for that reply alone: status `Unavailable`, the
 *   code at the START of the message.
 * - The SDK never sends a call again for it. `ExecConnection` sends a call again only when no
 *   reply came (a closed connection, a `Moved` reply); `KitRuntime` sends a call with an
 *   action id again after an `Unavailable`, and must not for this one.
 *
 * ck-exec's shared frame fixture (`fixtures/exec-client-frames.json`) gained no case for it:
 * the reply is an ordinary `Unavailable` reply whose payload is text. So the frames here are
 * this test's own, with the message ck-exec 0.28.0's manager writes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket, WebSocketServer } from 'ws';
import { decode, encode } from '@msgpack/msgpack';

import { CrowdyExecError, EXEC_START_FAILED, EXEC_STATUSES, ExecAPI, KitRuntime, decodeExecFrame } from '../../dist/index.js';

const STATUS = Object.fromEntries(EXEC_STATUSES.map((name, value) => [name, value]));
/** As ck-exec 0.28.0's manager answers a call to a held-back hub. */
const MESSAGE =
  'START_FAILED: app 7, type `arena`, key "index": wasm trap: all fuel consumed by WebAssembly; start failures in a row: 1; the next start is tried in 5 s';

function readClientFrame(buf) {
  const b = new Uint8Array(buf);
  let at = 0;
  const u8 = () => b[at++];
  const u16 = () => (at += 2, b[at - 2] | (b[at - 1] << 8));
  const u32 = () => (at += 4, (b[at - 4] | (b[at - 3] << 8) | (b[at - 2] << 16) | (b[at - 1] << 24)) >>> 0);
  const str = (n) => Buffer.from(b.subarray(at, (at += n))).toString('utf8');
  const tag = u8();
  if (tag === 0x04) return { kind: 'ping', nonce: u32() };
  const rid = u32();
  const nodeType = str(u8());
  const key = str(u16());
  if (tag === 0x01) return { kind: 'call', rid, nodeType, key, method: str(u8()), payload: b.slice(at) };
  return { kind: tag === 0x02 ? 'subscribe' : 'unsubscribe', rid, nodeType, key, topic: str(u8()) };
}
const u32le = (v) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v);
  return b;
};
const reply = (rid, status, payload = new Uint8Array()) =>
  Buffer.concat([Buffer.from([0x81]), u32le(rid), Buffer.from([status]), Buffer.from(payload)]);

/** A gateway a test scripts frame by frame; it counts the calls and subscriptions it was sent. */
async function gateway(onFrame) {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const gw = { wss, url: `ws://127.0.0.1:${wss.address().port}`, calls: [], subscribes: [], sockets: [] };
  wss.on('connection', (ws) => {
    gw.sockets.push(ws);
    ws.on('message', (data) => {
      const f = readClientFrame(data);
      if (f.kind === 'call') gw.calls.push({ ...f, args: f.payload.length ? decode(f.payload) : null });
      if (f.kind === 'subscribe') gw.subscribes.push(f);
      const out = onFrame(f, gw, ws);
      if (out) ws.send(out);
    });
  });
  return gw;
}
function execFor(gw) {
  let dials = 0;
  const graphql = {
    endpoint: 'http://127.0.0.1:3000/graphql',
    request: async (doc) => {
      const field = doc.definitions[0].selectionSet.selections[0].name.value;
      dials += 1;
      return { [field]: { gatewayUrl: gw.url, token: `token-${dials}`, host: `host-${dials}`, expiresAt: new Date(Date.now() + 60_000).toISOString() } };
    },
  };
  return { exec: new ExecAPI(graphql), dials: () => dials };
}
const opts = { WebSocket, callTimeoutMs: 2_000 };

test('startFailed is true only for Unavailable with START_FAILED at the start of the message', () => {
  assert.equal(EXEC_START_FAILED, 'START_FAILED');
  const failed = new CrowdyExecError('Unavailable', MESSAGE);
  assert.equal(failed.startFailed, true);
  assert.equal(failed.status, 'Unavailable');
  // As every Unavailable: a later call can succeed. Calling again at once does not help.
  assert.equal(failed.retryable, true);
  assert.equal(failed.rateLimited, false);
  assert.equal(failed.retryAfterMs, undefined, 'the wait is in the sentence, which may change: nothing is read from it');
  assert.equal(failed.passRequired, false);
  assert.equal(failed.passInvalid, false);
  assert.equal(failed.message, `Unavailable: ${MESSAGE}`);

  const no = [
    // The platform's own Unavailable: a hub being placed, an app at its limit, no host.
    ['Unavailable', 'no host could take the instance'],
    ['Unavailable', 'the connection to the execution host closed'],
    ['Unavailable', ''],
    // The code anywhere but the start, or not followed by the colon and a space.
    ['Unavailable', ` ${MESSAGE}`],
    ['Unavailable', `\n${MESSAGE}`],
    ['Unavailable', `the hub said: ${MESSAGE}`],
    ['Unavailable', 'START_FAILED'],
    ['Unavailable', 'START_FAILED:no space'],
    ['Unavailable', 'START_FAILEDX: app 7'],
    ['Unavailable', 'start_failed: app 7'],
    // The code under another status: an app's own error text, a denial.
    ['AppError', MESSAGE],
    ['Denied', MESSAGE],
    ['Busy', MESSAGE],
    ['Internal', MESSAGE],
    ['Trapped', MESSAGE],
    ['DeadlineExceeded', MESSAGE],
    ['Moved', MESSAGE],
  ];
  for (const [status, message] of no) {
    assert.equal(new CrowdyExecError(status, message).startFailed, false, `${status}: ${JSON.stringify(message.slice(0, 30))}`);
  }
  // The other codes at the start of a message are not this one, and this one is not them.
  assert.equal(new CrowdyExecError('Denied', 'PASS_REQUIRED: no pass').startFailed, false);
  assert.equal(new CrowdyExecError('Unavailable', 'PASS_REQUIRED: no pass').passRequired, false);
  // Whatever the hub's own code said comes after the code: the code is the platform's.
  const nested = new CrowdyExecError('Unavailable', 'START_FAILED: app 7, type `arena`, key "k": PASS_REQUIRED: x; start failures in a row: 1');
  assert.deepEqual([nested.startFailed, nested.passRequired], [true, false]);
});

test('the reply is an Unavailable reply frame whose payload is the message', () => {
  const frame = reply(7, STATUS.Unavailable, Buffer.from(MESSAGE));
  const read = decodeExecFrame(new Uint8Array(frame));
  assert.equal(read.kind, 'reply');
  assert.equal(read.rid, 7);
  assert.equal(EXEC_STATUSES[read.status], 'Unavailable');
  assert.equal(new TextDecoder().decode(read.payload), MESSAGE);
});

test('a call to a hub whose start failed is refused startFailed, and the connection does not send it again', async (t) => {
  const gw = await gateway((f) => (f.kind === 'call' ? reply(f.rid, STATUS.Unavailable, Buffer.from(MESSAGE)) : reply(f.rid, 0)));
  t.after(() => gw.wss.close());
  const { exec, dials } = execFor(gw);
  const c = await exec.connect('7', opts);
  t.after(() => c.close());

  const error = await c.call('arena', 'index', 'join', { n: 1 }).catch((e) => e);
  assert.ok(error instanceof CrowdyExecError);
  assert.equal(error.status, 'Unavailable');
  assert.equal(error.startFailed, true);
  assert.equal(error.message, `Unavailable: ${MESSAGE}`);
  assert.equal(gw.calls.length, 1, 'sent once');
  assert.equal(gw.sockets.length, 1, 'on the same connection: nothing was redialed');
  assert.equal(dials(), 1);

  // callRaw the same, and each further call is the caller's own decision.
  await assert.rejects(c.callRaw('arena', 'index', 'join'), (e) => e.startFailed === true);
  assert.equal(gw.calls.length, 2);
});

test('a subscription to a hub whose start failed is refused startFailed, once', async (t) => {
  const gw = await gateway((f) => (f.kind === 'subscribe' ? reply(f.rid, STATUS.Unavailable, Buffer.from(MESSAGE)) : reply(f.rid, 0)));
  t.after(() => gw.wss.close());
  const c = await execFor(gw).exec.connect('7', opts);
  t.after(() => c.close());
  const error = await c.subscribe('arena', 'index', 'state', () => {}).catch((e) => e);
  assert.ok(error instanceof CrowdyExecError);
  assert.equal(error.startFailed, true);
  assert.equal(gw.subscribes.length, 1);
});

test('a call that got no reply is still sent once more; only a hub\u2019s failed start is not', async (t) => {
  // The first connection is closed under the call: no reply came, so it is sent again on a
  // fresh connection, as before. There the hub's start has failed: that is the answer.
  const gw = await gateway((f, g, ws) => {
    if (f.kind !== 'call') return reply(f.rid, 0);
    if (g.calls.length === 1) {
      ws.close();
      return null;
    }
    return reply(f.rid, STATUS.Unavailable, Buffer.from(MESSAGE));
  });
  t.after(() => gw.wss.close());
  const c = await execFor(gw).exec.connect('7', opts);
  t.after(() => c.close());
  const error = await c.call('arena', 'index', 'join').catch((e) => e);
  assert.equal(error.startFailed, true);
  assert.equal(gw.calls.length, 2, 'once more after the closed connection, and not again after the refusal');
});

const runtimeFor = (gw, options = {}) => new KitRuntime('7', execFor(gw).exec, { connect: { WebSocket, callTimeoutMs: 400 }, ...options });

test('the kit sends a call with an action id again after an Unavailable, and never after a failed start', async (t) => {
  // An ordinary Unavailable, the platform's: the outcome is unknown, and the action id makes
  // sending it again safe. As before.
  const placing = await gateway((f, g) => {
    if (f.kind !== 'call') return reply(f.rid, 0);
    return g.calls.length === 1 ? reply(f.rid, STATUS.Unavailable, Buffer.from('the instance is being placed')) : reply(f.rid, 0, encode(decode(f.payload)));
  });
  t.after(() => placing.wss.close());
  const rt = runtimeFor(placing);
  t.after(() => rt.close());
  const out = await rt.call('market', 'town', 'buy', { item: 'potion' }, { action: true });
  assert.equal(out.item, 'potion');
  assert.equal(placing.calls.length, 2);
  assert.equal(placing.calls[0].args.action_id, placing.calls[1].args.action_id);

  // A hub whose start failed: told at once, sent once, with or without an action id, and
  // whatever `retries` allows.
  const held = await gateway((f) => (f.kind === 'call' ? reply(f.rid, STATUS.Unavailable, Buffer.from(MESSAGE)) : reply(f.rid, 0)));
  t.after(() => held.wss.close());
  const rt2 = runtimeFor(held, { retries: 5 });
  t.after(() => rt2.close());
  const started = Date.now();
  const error = await rt2.call('arena', 'index', 'join', { n: 1 }, { action: true }).catch((e) => e);
  assert.ok(error instanceof CrowdyExecError);
  assert.equal(error.startFailed, true);
  assert.equal(held.calls.length, 1, 'not sent again');
  assert.ok(Date.now() - started < 150, 'and not waited on: no backoff ran');
  await assert.rejects(rt2.call('arena', 'index', 'join', { n: 1 }), (e) => e.startFailed === true);
  assert.equal(held.calls.length, 2, 'without an action id: once, as every Unavailable');
});
