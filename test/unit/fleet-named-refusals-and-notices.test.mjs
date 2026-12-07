/**
 * A fleet session with realtime servers v0.52.0 (18.44.0): the refusal that names its player
 * and the notice that something about a carried player changed.
 *
 * The session sets `FLEET_NAMED_REFUSAL` (16) and `FLEET_PLAYER_NOTICES` (32) in its
 * capabilities unless told not to. A v0.52.0 server then sends every refusal in 11 bytes,
 * `[3][sequence][errorCode][8B playerGameTokenId]`, and `FLEET_PLAYER_CHANGED` (61) when the
 * Application API says a carried player changed. The session must:
 *   - report a verified named refusal for its player (`sendRefused`), whatever its send
 *     rate, and a heartbeat refused `UNAUTHORIZED` once for the player, the actor and the
 *     place (`notPresent`), without the sequence-and-time guess;
 *   - take a refusal with id 0 as its own, and change no state on any refusal;
 *   - treat a three-byte refusal exactly as before (an older server, the bit off, or the
 *     moment before its capabilities arrive);
 *   - hand a notice to `playerChanged` and read nothing again by itself.
 *
 * An in-memory socket and a clock the test moves, as in fleet-session.test.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

import {
  FLEET_TOKEN,
  PLAYER_TOKEN,
  FLEET_ID,
  PLAYER_ID,
  OTHER_PLAYER_ID,
  USER_ID,
  UUID,
  CHUNK,
  rawHmac,
  carryResult,
  released,
  playerChanged,
  refusal,
  namedRefusal,
  withOwnHmac,
  bundle,
  signedBundle,
} from './fleet-frames.mjs';

const { FleetSession, KEEPALIVE_ANSWER_WAIT_MS } = await import('../../dist/fleet/index.js');

const START = 1795000000000;
const SERVER = { ip4: '203.0.113.7', ip6: '', clientPort: 9000 };
const OTHER_SERVER = { ip4: '203.0.113.9', ip6: '', clientPort: 9001 };
const ME = { token: PLAYER_TOKEN, gameTokenId: String(PLAYER_ID) };
const OTHER = { token: 'other-player-token-'.padEnd(64, 'y'), gameTokenId: String(OTHER_PLAYER_ID) };
const OTHER_USER = 78n;
const OTHER_UUID = 'fedcba9876543210fedcba9876543210';
const ELSEWHERE = { x: '40', y: '0', z: '-7' };
const STRANGER = 555_000n;
const UNAUTHORIZED = 7;
const TOKEN_EXPIRED = 32;
const APP_PAUSED = 33;

const grant = (over = {}) => ({
  token: FLEET_TOKEN,
  gameTokenId: String(FLEET_ID),
  appId: '7',
  expiresAt: new Date(START + 24 * 3600_000).toISOString(),
  maxPlayers: 256,
  server: SERVER,
  ...over,
});

function read(datagram) {
  const b = Buffer.from(datagram);
  return {
    type: b[0],
    tailId: b.readBigInt64LE(b.length - 9),
    seq: b[b.length - 1],
    uuid: b.subarray(36, 68).toString('latin1').replace(/\0+$/, ''),
    chunk: { x: String(b.readBigInt64LE(9)), y: String(b.readBigInt64LE(17)), z: String(b.readBigInt64LE(25)) },
    flags: b[0] === 29 ? b.readUInt32LE(68) : null,
  };
}

function harness(config = {}) {
  let now = START;
  const sockets = [];
  const events = {
    errors: [],
    refused: [],
    changed: [],
    notPresent: [],
    ended: [],
    statuses: [],
    carryResults: [],
    released: [],
    moves: 0,
    sessionReleased: [],
    failures: [],
  };
  const fleet = new FleetSession({
    session: grant(),
    tickIntervalMs: 0,
    silenceTimeoutMs: 0,
    now: () => now,
    socket: (server, on) => {
      const socket = { server, on, sent: [], closed: false };
      sockets.push(socket);
      return { send: (d) => socket.sent.push(Buffer.from(d)), close: () => (socket.closed = true) };
    },
    handlers: {
      // Every argument the handler was called with: a three-byte refusal brings three.
      genericError: (...args) =>
        events.errors.push({ seq: args[0].sequenceNumber, code: args[0].errorCode, rest: args.slice(1) }),
      sendRefused: (refused) => events.refused.push(refused),
      playerChanged: (change) => events.changed.push(change),
      notPresent: (report) => events.notPresent.push(report),
      notPresentEnded: (report, end) => events.ended.push({ report, end }),
      status: (s) => events.statuses.push(s),
      carryResult: (r) => events.carryResults.push(r),
      released: (r) => events.released.push(r),
      moveOrdered: () => {
        events.moves += 1;
      },
      sessionReleased: (reason) => events.sessionReleased.push(reason),
      error: (e) => events.failures.push(e),
    },
    ...config,
  });
  const h = {
    fleet,
    sockets,
    events,
    get socket() {
      return sockets.at(-1);
    },
    async advance(ms = 0) {
      now += ms;
      await fleet.tick();
    },
    async receive(datagram, socket = sockets.at(-1)) {
      socket.on.onDatagram(new Uint8Array(datagram));
      await fleet.settled();
    },
    async acknowledge(socket = sockets.at(-1)) {
      const caps = socket.sent.find((d) => d[0] === 29);
      const lead = Buffer.concat([Buffer.from([46]), caps.subarray(72, 80)]);
      await h.receive(Buffer.concat([lead, rawHmac(FLEET_TOKEN, lead)]), socket);
    },
    async connect() {
      await fleet.connect();
      await h.acknowledge();
    },
    async carry(player = ME, userId = USER_ID) {
      const pending = fleet.carry(player);
      await h.advance();
      await h.receive(signedBundle([carryResult(player.gameTokenId, userId, 0)]));
      return pending;
    },
    capabilities(socket = sockets.at(-1)) {
      return socket.sent.map(read).filter((m) => m.type === 29);
    },
    /** A player's heartbeats sent so far (26 under the player's id), in order. */
    heartbeats(player = PLAYER_ID, socket = sockets.at(-1)) {
      return socket.sent.map(read).filter((m) => m.type === 26 && m.tailId === BigInt(player));
    },
    /** A v0.52.0 server refuses a send: 11 bytes, inside the session's signed bundle. */
    async refuseNamed(seq, player, code = UNAUTHORIZED) {
      await h.receive(signedBundle([namedRefusal(seq, code, player)]));
    },
    /** An older server, or one that has not the bit: three bytes, inside the signed bundle. */
    async refuse(seq, code = UNAUTHORIZED) {
      await h.receive(signedBundle([refusal(seq, code)]));
    },
    async notice(player, what) {
      await h.receive(signedBundle([playerChanged(player, what)]));
    },
    /** Move the clock to the player's next heartbeat and return it. */
    async nextHeartbeat(ms = 2_000, player = PLAYER_ID) {
      const before = h.heartbeats(player).length;
      await h.advance(ms);
      const all = h.heartbeats(player);
      assert.equal(all.length, before + 1, 'one heartbeat for the actor in this interval');
      return all.at(-1);
    },
    /** What the session's state is, for "nothing changed" checks. */
    state() {
      return {
        status: fleet.status,
        sockets: sockets.length,
        players: fleet.players(),
        refreshDue: fleet.refreshDue(),
        carries: h.socket.sent.filter((d) => d[0] === 49).length,
        releases: h.socket.sent.filter((d) => d[0] === 50).length,
      };
    },
  };
  return h;
}

/** A connected session that carries ME (and OTHER when asked). */
async function carrying(config, { other = false } = {}) {
  const h = harness(config);
  await h.connect();
  await h.carry();
  if (other) await h.carry(OTHER, OTHER_USER);
  return h;
}

const text = (h, player = ME) => h.fleet.sendTextPacket(player.gameTokenId, { chunk: CHUNK, uuid: UUID, text: 'hi' });

// ---- the capability bits -------------------------------------------------------------------

test('the session asks for named refusals and player notices unless told not to', async () => {
  const flagsOf = async (config) => {
    const h = harness(config);
    await h.fleet.connect();
    return h.capabilities()[0].flags;
  };
  assert.equal(await flagsOf({}), 1 | 2 | 16 | 32, 'signed bundles, bound control, and both new bits');
  assert.equal(await flagsOf({ namedRefusals: false }), 1 | 2 | 32);
  assert.equal(await flagsOf({ playerNotices: false }), 1 | 2 | 16);
  assert.equal(await flagsOf({ namedRefusals: false, playerNotices: false }), 1 | 2, 'what 18.43.0 sent');
  assert.equal(await flagsOf({ namedRefusals: true, playerNotices: true }), 1 | 2 | 16 | 32);
  assert.equal(await flagsOf({ namedRefusals: undefined, playerNotices: undefined }), 1 | 2 | 16 | 32);
  assert.equal(await flagsOf({ fleetOwnState: true, ownMediaEcho: true }), 1 | 2 | 4 | 8 | 16 | 32);

  // The bits live and die with the others: every capabilities message carries them, at
  // connect, while the server has not answered, every 15 seconds after, and after a refresh.
  const h = harness();
  await h.fleet.connect();
  await h.advance(500);
  await h.acknowledge();
  await h.advance(15_000);
  await h.fleet.applyRefresh(grant());
  assert.equal(h.capabilities().length, 4);
  assert.ok(h.capabilities().every((c) => c.flags === (1 | 2 | 16 | 32)));
  await h.fleet.applyRefresh(grant({ server: OTHER_SERVER }));
  assert.equal(h.sockets.length, 2);
  assert.equal(h.capabilities()[0].flags, 1 | 2 | 16 | 32, 'and on the next server');
});

test('each bit is switched on and off while connected, and advertised at once', async () => {
  const h = harness();
  await h.connect();
  assert.equal(h.capabilities().length, 1);

  await h.fleet.setNamedRefusals(false);
  assert.deepEqual(h.capabilities().map((c) => c.flags), [1 | 2 | 16 | 32, 1 | 2 | 32]);
  await h.fleet.setNamedRefusals(false);
  assert.equal(h.capabilities().length, 2, 'nothing is sent for no change');
  await h.fleet.setPlayerNotices(false);
  assert.equal(h.capabilities().at(-1).flags, 1 | 2);
  await h.fleet.setPlayerNotices(true);
  await h.fleet.setNamedRefusals(true);
  assert.equal(h.capabilities().at(-1).flags, 1 | 2 | 16 | 32);
  // The other switches leave the two bits alone.
  await h.fleet.setFleetOwnState(true);
  assert.equal(h.capabilities().at(-1).flags, 1 | 2 | 8 | 16 | 32);
  // The next periodic advertisement says the same.
  await h.advance(15_000);
  assert.equal(h.capabilities().at(-1).flags, 1 | 2 | 8 | 16 | 32);

  // Before connect a switch changes what the first capabilities say, and sends nothing.
  const idle = harness();
  await idle.fleet.setPlayerNotices(false);
  assert.equal(idle.sockets.length, 0);
  await idle.fleet.connect();
  assert.equal(idle.capabilities()[0].flags, 1 | 2 | 16);
  assert.deepEqual(h.events.failures, []);
});

// ---- a named refusal ---------------------------------------------------------------------

test('a named refusal for a carried player is delivered as that player\u2019s send refused, with its code', async () => {
  const h = await carrying();
  const before = h.state();
  const seq = await text(h);
  await h.refuseNamed(seq, PLAYER_ID);

  assert.deepEqual(h.events.errors, [{ seq, code: 'UNAUTHORIZED', rest: [true, false, ME.gameTokenId] }]);
  assert.deepEqual(h.events.refused, [
    { playerGameTokenId: ME.gameTokenId, userId: String(USER_ID), sequence: seq, code: 'UNAUTHORIZED', carried: true, heartbeat: false },
  ]);
  assert.deepEqual(h.events.notPresent, []);

  // Every code a send can be refused with reaches the handler as itself.
  const codes = [
    [15, 'INVALID_REQUEST'],
    [18, 'INVALID_APP_ID'],
    [20, 'USER_NOT_AUTHENTICATED'],
    [TOKEN_EXPIRED, 'TOKEN_EXPIRED'],
    [APP_PAUSED, 'APP_PAUSED'],
    [250, 'UNKNOWN_ERROR'],
  ];
  for (const [code, name] of codes) {
    const next = await text(h);
    await h.refuseNamed(next, PLAYER_ID, code);
    assert.deepEqual(h.events.refused.at(-1), {
      playerGameTokenId: ME.gameTokenId,
      userId: String(USER_ID),
      sequence: next,
      code: name,
      carried: true,
      heartbeat: false,
    });
    assert.deepEqual(h.events.errors.at(-1), { seq: next, code: name, rest: [true, false, ME.gameTokenId] });
  }

  // The session acts on none of them: the same socket, the player still carried, nothing
  // carried again, nobody released, no refresh due. The game server decides.
  assert.deepEqual(h.state(), before);
  assert.equal(h.fleet.carries(PLAYER_ID), true);
  assert.equal(h.events.moves, 0);
  assert.deepEqual(h.events.released, []);
  assert.deepEqual(h.events.sessionReleased, []);
  await text(h);

  const stats = h.fleet.stats();
  assert.equal(stats.errorsReceived, 7);
  assert.equal(stats.namedRefusalsReceived, 7);
  assert.equal(stats.unauthorizedReceived, 1);
  assert.equal(stats.unverifiedErrorsReceived, 0);
  assert.equal(stats.sendRefusalsNamed, 7);
  assert.equal(stats.sendRefusalsNotCarried, 0);
  assert.equal(stats.ownSendsRefused, 0);
  assert.equal(stats.keepalivesRefused, 0);
  assert.equal(stats.malformed, 0);
  assert.deepEqual(h.events.failures, []);
});

test('the name is the refusal\u2019s, not the sequence number\u2019s: a busy session still learns which player', async () => {
  const h = await carrying({ actorHeartbeatMs: 0 }, { other: true });
  // ME sends once. Then OTHER sends 256 messages in the same instant, so the number ME's
  // message used is OTHER's last message now: far past the rate at which a three-byte
  // refusal can be matched to a send.
  const mine = await text(h);
  for (let i = 0; i < 256; i += 1) await text(h, OTHER);
  await h.refuseNamed(mine, PLAYER_ID);
  assert.deepEqual(h.events.refused, [
    { playerGameTokenId: ME.gameTokenId, userId: String(USER_ID), sequence: mine, code: 'UNAUTHORIZED', carried: true, heartbeat: false },
  ]);
  // And the other player's send under the same number is told apart from it.
  await h.refuseNamed(mine, OTHER_PLAYER_ID, APP_PAUSED);
  assert.deepEqual(h.events.refused.at(-1), {
    playerGameTokenId: OTHER.gameTokenId,
    userId: String(OTHER_USER),
    sequence: mine,
    code: 'APP_PAUSED',
    carried: true,
    heartbeat: false,
  });
  assert.equal(h.fleet.stats().sendRefusalsNamed, 2);
});

test('a heartbeat refused UNAUTHORIZED by name makes the one not-present report, whatever else used the number', async () => {
  const h = await carrying({}, { other: true });
  await h.fleet.sendActorUpdate(ME.gameTokenId, { chunk: CHUNK, uuid: UUID, state: 'AQID' });
  // A busy session: 300 messages of another player before the heartbeat, so its number was
  // another message's 2 seconds ago, and 256 after it, so the number is another message's
  // again when the refusal arrives. Either is enough to defeat a three-byte refusal.
  for (let i = 0; i < 300; i += 1) await text(h, OTHER);
  const first = await h.nextHeartbeat();
  for (let i = 0; i < 256; i += 1) await text(h, OTHER);
  await h.refuseNamed(first.seq, PLAYER_ID);

  const report = { uuid: UUID, chunk: CHUNK, sequence: first.seq, verified: true, playerGameTokenId: ME.gameTokenId };
  assert.deepEqual(h.events.notPresent, [report], 'the report the sequence-and-time guess could not make');
  assert.deepEqual(h.fleet.notPresent(ME.gameTokenId, UUID), report);
  assert.deepEqual(h.events.errors.at(-1), { seq: first.seq, code: 'UNAUTHORIZED', rest: [true, true, ME.gameTokenId] });
  assert.deepEqual(h.events.refused, [], 'a heartbeat\u2019s UNAUTHORIZED is told by notPresent, once');

  // The server refuses every heartbeat there. Told once; genericError still gets each.
  for (let i = 0; i < 10; i += 1) {
    const next = await h.nextHeartbeat();
    for (let j = 0; j < 40; j += 1) await text(h, OTHER);
    await h.refuseNamed(next.seq, PLAYER_ID);
  }
  assert.equal(h.events.notPresent.length, 1, 'exactly once for the player, the actor and the place');
  assert.equal(h.events.ended.length, 0);
  assert.deepEqual(h.events.refused, []);
  assert.equal(h.heartbeats().length, 11, 'the heartbeats keep their rate');
  const stats = h.fleet.stats();
  assert.equal(stats.keepalivesRefused, 11);
  assert.equal(stats.notPresentReports, 1);
  assert.equal(stats.sendRefusalsNamed, 0);
  assert.equal(stats.namedRefusalsReceived, 11);
  assert.equal(h.fleet.carries(PLAYER_ID), true);

  // It ends as every report does: a heartbeat there goes 3 seconds without a refusal.
  await h.nextHeartbeat();
  await h.advance(KEEPALIVE_ANSWER_WAIT_MS);
  assert.deepEqual(h.events.ended, [{ report, end: 'accepted' }]);
  // Refused again, in another place: a new report, for that place.
  await h.fleet.sendActorUpdate(ME.gameTokenId, { chunk: ELSEWHERE, uuid: UUID, state: 'AQID' });
  const there = await h.nextHeartbeat();
  await h.refuseNamed(there.seq, PLAYER_ID);
  assert.deepEqual(h.events.notPresent.at(-1), { ...report, chunk: ELSEWHERE, sequence: there.seq });
  assert.equal(h.events.notPresent.length, 2);
  assert.deepEqual(h.events.failures, []);
});

test('the same traffic in three bytes makes no report and names nobody: the guess a name replaces', async () => {
  const h = await carrying({}, { other: true });
  await h.fleet.sendActorUpdate(ME.gameTokenId, { chunk: CHUNK, uuid: UUID, state: 'AQID' });
  for (let i = 0; i < 300; i += 1) await text(h, OTHER);
  const first = await h.nextHeartbeat();
  for (let i = 0; i < 256; i += 1) await text(h, OTHER);
  await h.refuse(first.seq);
  // The number's last message is the other player's text, so this is not even taken for a
  // heartbeat's refusal: today's behaviour, kept.
  assert.deepEqual(h.events.errors.at(-1), { seq: first.seq, code: 'UNAUTHORIZED', rest: [true, false] });
  assert.deepEqual(h.events.notPresent, []);
  assert.deepEqual(h.events.refused, []);
  assert.equal(h.fleet.stats().keepalivesRefused, 0);

  // With the number used only before the heartbeat, a three-byte refusal is a heartbeat's
  // and still makes no first report (the number could have been another message's), where
  // the same refusal with the player's name does.
  const crowded = async (named) => {
    const c = await carrying({}, { other: true });
    await c.fleet.sendActorUpdate(ME.gameTokenId, { chunk: CHUNK, uuid: UUID, state: 'AQID' });
    for (let i = 0; i < 300; i += 1) await text(c, OTHER);
    const beat = await c.nextHeartbeat();
    if (named) await c.refuseNamed(beat.seq, PLAYER_ID);
    else await c.refuse(beat.seq);
    return c;
  };
  const three = await crowded(false);
  assert.deepEqual(three.events.errors.at(-1).rest, [true, true]);
  assert.equal(three.fleet.stats().keepalivesRefused, 1);
  assert.equal(three.events.notPresent.length, 0);
  const named = await crowded(true);
  assert.deepEqual(named.events.errors.at(-1).rest, [true, true, ME.gameTokenId]);
  assert.equal(named.fleet.stats().keepalivesRefused, 1);
  assert.equal(named.events.notPresent.length, 1);
  assert.deepEqual(named.events.refused, []);
});

test('a heartbeat refused with another code, or for several actors under one number, reaches sendRefused', async () => {
  const h = await carrying({ actorHeartbeatMs: 0 });
  // Another code than UNAUTHORIZED: a refused heartbeat, and no report.
  const paused = await h.fleet.sendHeartbeat(ME.gameTokenId, { chunk: CHUNK, uuid: UUID });
  await h.refuseNamed(paused, PLAYER_ID, APP_PAUSED);
  assert.deepEqual(h.events.refused, [
    { playerGameTokenId: ME.gameTokenId, userId: String(USER_ID), sequence: paused, code: 'APP_PAUSED', carried: true, heartbeat: true },
  ]);
  assert.deepEqual(h.events.errors.at(-1), { seq: paused, code: 'APP_PAUSED', rest: [true, true, ME.gameTokenId] });
  assert.equal(h.fleet.stats().keepalivesRefused, 0);

  // Two of the player's heartbeats under one number within 3 seconds, for two actors: the
  // refusal is a heartbeat's and the player's, and nothing says which actor's.
  const a = await h.fleet.sendHeartbeat(ME.gameTokenId, { chunk: CHUNK, uuid: UUID });
  for (let i = 0; i < 255; i += 1) await text(h);
  const b = await h.fleet.sendHeartbeat(ME.gameTokenId, { chunk: CHUNK, uuid: OTHER_UUID });
  assert.equal(a, b, 'the number came round');
  await h.refuseNamed(a, PLAYER_ID);
  assert.deepEqual(h.events.notPresent, []);
  assert.deepEqual(h.events.refused.at(-1), {
    playerGameTokenId: ME.gameTokenId,
    userId: String(USER_ID),
    sequence: a,
    code: 'UNAUTHORIZED',
    carried: true,
    heartbeat: true,
  });
  assert.equal(h.fleet.stats().keepalivesRefused, 1);

  // A heartbeat and a text of the player under one number: not known to be a heartbeat's.
  await h.advance(KEEPALIVE_ANSWER_WAIT_MS + 1);
  const c = await h.fleet.sendHeartbeat(ME.gameTokenId, { chunk: CHUNK, uuid: UUID });
  for (let i = 0; i < 255; i += 1) await text(h, ME);
  const d = await text(h);
  assert.equal(c, d);
  await h.refuseNamed(c, PLAYER_ID);
  assert.equal(h.events.refused.at(-1).heartbeat, false);
  assert.deepEqual(h.events.notPresent, []);
  assert.deepEqual(h.events.failures, []);
});

test('a refusal with id 0 is the session\u2019s own: no player, no report', async () => {
  const h = await carrying();
  const before = h.state();
  // The session's own heartbeat (26 with no actor, under its own id).
  await h.advance(2_000);
  const own = h.socket.sent.map(read).filter((m) => m.type === 26 && m.tailId === FLEET_ID).at(-1);
  await h.refuseNamed(own.seq, 0);
  assert.deepEqual(h.events.errors.at(-1), { seq: own.seq, code: 'UNAUTHORIZED', rest: [true, true, null] });
  // Its capabilities, refused INVALID_REQUEST.
  const caps = h.capabilities().at(-1);
  await h.refuseNamed(caps.seq, 0, 15);
  assert.deepEqual(h.events.errors.at(-1), { seq: caps.seq, code: 'INVALID_REQUEST', rest: [true, false, null] });
  // A number nothing of the session's own used.
  await h.refuseNamed(200, 0);
  assert.deepEqual(h.events.errors.at(-1), { seq: 200, code: 'UNAUTHORIZED', rest: [true, false, null] });

  assert.deepEqual(h.events.refused, []);
  assert.deepEqual(h.events.notPresent, []);
  assert.deepEqual(h.state(), before);
  const stats = h.fleet.stats();
  assert.equal(stats.ownSendsRefused, 3);
  assert.equal(stats.namedRefusalsReceived, 3);
  assert.equal(stats.sendRefusalsNamed, 0);
  assert.equal(stats.errorsReceived, 3);
  assert.equal(stats.unauthorizedReceived, 2);
  // A player's message under the same number is not the session's own.
  const seq = await text(h);
  await h.refuseNamed(seq, 0);
  assert.deepEqual(h.events.errors.at(-1).rest, [true, false, null]);
  assert.deepEqual(h.events.refused, []);
  assert.deepEqual(h.events.failures, []);
});

test('a named refusal for a player the session does not hold is reported as not carried, and counted', async () => {
  const h = await carrying();
  // Never carried here.
  await h.refuseNamed(3, STRANGER);
  assert.deepEqual(h.events.refused, [
    { playerGameTokenId: String(STRANGER), userId: null, sequence: 3, code: 'UNAUTHORIZED', carried: false, heartbeat: false },
  ]);
  assert.deepEqual(h.events.errors.at(-1), { seq: 3, code: 'UNAUTHORIZED', rest: [true, false, String(STRANGER)] });

  // Released by the game after the send left: the late refusal still names the player.
  const seq = await text(h);
  await h.fleet.release(ME.gameTokenId);
  await h.refuseNamed(seq, PLAYER_ID);
  assert.deepEqual(h.events.refused.at(-1), {
    playerGameTokenId: ME.gameTokenId,
    userId: null,
    sequence: seq,
    code: 'UNAUTHORIZED',
    carried: false,
    heartbeat: false,
  });

  // Released by the server (FLEET_RELEASED) before the refusal of an earlier send arrived.
  await h.carry(OTHER, OTHER_USER);
  const late = await text(h, OTHER);
  await h.receive(signedBundle([released(OTHER_PLAYER_ID, 1)]));
  await h.refuseNamed(late, OTHER_PLAYER_ID);
  assert.equal(h.events.refused.at(-1).carried, false);
  assert.equal(h.events.refused.at(-1).userId, null);

  const stats = h.fleet.stats();
  assert.equal(stats.sendRefusalsNamed, 3);
  assert.equal(stats.sendRefusalsNotCarried, 3);
  assert.equal(h.fleet.players().length, 0);
  assert.equal(h.socket.sent.filter((d) => d[0] === 49).length, 2, 'no carry made by the session');
  assert.deepEqual(h.events.failures, []);
});

test('a heartbeat refused for a player the session let go makes no report', async () => {
  const h = await carrying();
  await h.fleet.sendActorUpdate(ME.gameTokenId, { chunk: CHUNK, uuid: UUID, state: 'AQID' });
  const beat = await h.nextHeartbeat();
  await h.fleet.release(ME.gameTokenId);
  await h.refuseNamed(beat.seq, PLAYER_ID);
  assert.deepEqual(h.events.notPresent, []);
  assert.deepEqual(h.events.refused, [
    { playerGameTokenId: ME.gameTokenId, userId: null, sequence: beat.seq, code: 'UNAUTHORIZED', carried: false, heartbeat: true },
  ]);
});

test('a named refusal that did not verify names nobody: it is handled as the three bytes it starts with', async () => {
  const h = await carrying();
  await h.fleet.sendActorUpdate(ME.gameTokenId, { chunk: CHUNK, uuid: UUID, state: 'AQID' });
  const before = h.state();
  const seq = await text(h);
  // Eleven bytes alone in their datagram, and as a member of an unsigned bundle: no HMAC, so
  // anyone who can reach the socket could have sent them, with any id. genericError is
  // called with three arguments: no player, as for a three-byte refusal.
  await h.receive(namedRefusal(seq, UNAUTHORIZED, PLAYER_ID));
  await h.receive(bundle(2, [namedRefusal(seq, UNAUTHORIZED, PLAYER_ID)]));
  assert.deepEqual(h.events.errors.slice(-2), [
    { seq, code: 'UNAUTHORIZED', rest: [false, false] },
    { seq, code: 'UNAUTHORIZED', rest: [false, false] },
  ]);
  // A heartbeat's, unverified: a heartbeat's refusal by the sequence number, as three bytes
  // would be, and no report.
  const beat = await h.nextHeartbeat();
  await h.receive(namedRefusal(beat.seq, UNAUTHORIZED, PLAYER_ID));
  assert.deepEqual(h.events.errors.at(-1), { seq: beat.seq, code: 'UNAUTHORIZED', rest: [false, true] });
  // The same number with another player's id, a stranger's, and id 0: the id changes nothing.
  for (const id of [OTHER_PLAYER_ID, STRANGER, 0, FLEET_ID, -1n]) {
    await h.receive(namedRefusal(beat.seq, UNAUTHORIZED, id));
    assert.deepEqual(h.events.errors.at(-1), { seq: beat.seq, code: 'UNAUTHORIZED', rest: [false, true] }, `id ${id}`);
  }
  // The session's own, unverified: no `null` either. `null` is the server's signed word.
  await h.receive(namedRefusal(seq, TOKEN_EXPIRED, 0));
  assert.deepEqual(h.events.errors.at(-1), { seq, code: 'TOKEN_EXPIRED', rest: [false, false] });
  assert.ok(h.events.errors.every((e) => e.rest.length === 2), 'no unverified refusal carried a fourth argument');

  assert.deepEqual(h.events.refused, []);
  assert.deepEqual(h.events.notPresent, []);
  assert.deepEqual(h.state(), before);
  const stats = h.fleet.stats();
  assert.equal(stats.errorsReceived, 9);
  assert.equal(stats.unverifiedErrorsReceived, 9);
  assert.equal(stats.namedRefusalsReceived, 9, 'the form is counted');
  assert.equal(stats.sendRefusalsNamed, 0);
  assert.equal(stats.sendRefusalsNotCarried, 0);
  assert.equal(stats.notPresentReports, 0);
  assert.equal(stats.keepalivesRefused, 6, 'counted by the sequence number, as an unverified three-byte one is');
  assert.equal(stats.ownSendsRefused, 0, 'an unverified id 0 is not the session\u2019s own word');

  // A session that heard nothing but unverified named refusals is not connected by them.
  const unheard = harness();
  await unheard.fleet.connect();
  await unheard.receive(namedRefusal(0, UNAUTHORIZED, PLAYER_ID));
  assert.equal(unheard.fleet.status, 'connecting');
  assert.equal(unheard.events.errors.length, 1);
  // One that verified is the server's word, and connects it. Only then is there a player,
  // or `null` for the session's own.
  await unheard.refuseNamed(0, 0);
  assert.equal(unheard.fleet.status, 'connected');
  assert.deepEqual(unheard.events.errors.map((e) => e.rest.length), [2, 3]);
  assert.equal(unheard.events.errors.at(-1).rest[2], null);
});

test('an unverified refusal of eleven bytes and one of three do the same, whatever id the eleven carry', async () => {
  // The same traffic twice. One session is sent each unverified refusal in three bytes, the
  // other in eleven with an id chosen to mislead: the carried player's, another carried
  // player's, nobody's, 0.
  const run = async (named) => {
    const h = await carrying({}, { other: true });
    await h.fleet.sendActorUpdate(ME.gameTokenId, { chunk: CHUNK, uuid: UUID, state: 'AQID' });
    const ids = [PLAYER_ID, OTHER_PLAYER_ID, STRANGER, 0];
    const forged = (seq, code, i) => (named ? namedRefusal(seq, code, ids[i % ids.length]) : refusal(seq, code));
    let i = 0;
    for (let round = 0; round < 6; round += 1) {
      const sent = await text(h, round % 2 ? OTHER : ME);
      await h.receive(forged(sent, UNAUTHORIZED, i++));
      await h.receive(bundle(2, [forged(sent, TOKEN_EXPIRED, i++)]));
      const beat = await h.nextHeartbeat();
      await h.receive(forged(beat.seq, UNAUTHORIZED, i++));
      await h.receive(forged(beat.seq, APP_PAUSED, i++));
      await h.receive(forged((beat.seq + 100) & 0xff, UNAUTHORIZED, i++));
    }
    return h;
  };
  const three = await run(false);
  const eleven = await run(true);
  assert.equal(three.events.errors.length, 30);
  assert.deepEqual(eleven.events, three.events, 'every handler was called the same, with the same arguments');
  assert.deepEqual(eleven.state(), three.state());
  const { namedRefusalsReceived: a, bytesReceived: _a, ...restA } = eleven.fleet.stats();
  const { namedRefusalsReceived: b, bytesReceived: _b, ...restB } = three.fleet.stats();
  assert.deepEqual(restA, restB, 'and every counter but the form\u2019s own');
  assert.deepEqual([a, b], [30, 0]);
  assert.deepEqual(eleven.socket.sent.map((d) => d.toString('hex').length), three.socket.sent.map((d) => d.toString('hex').length));
});

test('while a refreshed token\u2019s carry waits, a refusal that names the old id finds the player', async () => {
  const h = await carrying();
  const seq = await text(h);
  const NEW = { token: 'refreshed-token-'.padEnd(64, 'z'), gameTokenId: '4300', replaces: ME.gameTokenId };
  const pending = h.fleet.carry(NEW);
  await h.refuseNamed(seq, PLAYER_ID, TOKEN_EXPIRED);
  assert.deepEqual(h.events.refused, [
    { playerGameTokenId: ME.gameTokenId, userId: String(USER_ID), sequence: seq, code: 'TOKEN_EXPIRED', carried: true, heartbeat: false },
  ]);
  await h.advance();
  await h.receive(signedBundle([carryResult(4300, USER_ID, 0)]));
  assert.equal((await pending).carried, true);
  // After it took effect the old id names nothing here.
  await h.refuseNamed(seq, PLAYER_ID);
  assert.equal(h.events.refused.at(-1).carried, false);
  assert.equal(h.events.refused.at(-1).userId, null);
  // The new id does.
  const next = await h.fleet.sendTextPacket('4300', { chunk: CHUNK, uuid: UUID, text: 'hi' });
  await h.refuseNamed(next, 4300);
  assert.deepEqual(h.events.refused.at(-1), {
    playerGameTokenId: '4300',
    userId: String(USER_ID),
    sequence: next,
    code: 'UNAUTHORIZED',
    carried: true,
    heartbeat: false,
  });
  assert.deepEqual(h.events.failures, []);
});

test('what was sent to the server the session left is not matched on the next one, and the name still stands', async () => {
  const h = await carrying();
  await h.fleet.sendActorUpdate(ME.gameTokenId, { chunk: CHUNK, uuid: UUID, state: 'AQID' });
  const beat = await h.nextHeartbeat();
  await h.fleet.applyRefresh(grant({ server: OTHER_SERVER }));
  assert.equal(h.sockets.length, 2);
  await h.acknowledge();
  // The old heartbeat's number, named and signed, on the new connection: nothing sent here
  // used it, so it is not a heartbeat's and makes no report.
  await h.refuseNamed(beat.seq, PLAYER_ID);
  assert.deepEqual(h.events.errors.at(-1), { seq: beat.seq, code: 'UNAUTHORIZED', rest: [true, false, ME.gameTokenId] });
  assert.deepEqual(h.events.notPresent, []);
  assert.equal(h.events.refused.length, 1);
  assert.equal(h.events.refused[0].heartbeat, false);
  assert.equal(h.events.refused[0].carried, false, 'the carry on the new server is still waiting');
  assert.equal(h.events.refused[0].userId, String(USER_ID));
});

test('a refusal that comes later than one can is the player\u2019s, and is not taken for a heartbeat\u2019s', async () => {
  const h = await carrying({ actorHeartbeatMs: 0 });
  const beat = await h.fleet.sendHeartbeat(ME.gameTokenId, { chunk: CHUNK, uuid: UUID });
  await h.advance(KEEPALIVE_ANSWER_WAIT_MS + 1);
  await h.refuseNamed(beat, PLAYER_ID);
  assert.deepEqual(h.events.notPresent, []);
  assert.deepEqual(h.events.refused, [
    { playerGameTokenId: ME.gameTokenId, userId: String(USER_ID), sequence: beat, code: 'UNAUTHORIZED', carried: true, heartbeat: false },
  ]);
});

// ---- three bytes: an older server, the bit off, the moment before the capabilities land ----

test('a three-byte refusal is handled as before, whether the session asked for names or not', async () => {
  // The same traffic against a session with the bits (a server before v0.52.0 ignores them
  // and answers in three bytes) and one without them (what 18.43.0 sent).
  const run = async (config) => {
    const h = await carrying(config);
    await h.fleet.sendActorUpdate(ME.gameTokenId, { chunk: CHUNK, uuid: UUID, state: 'AQID' });
    const seq = await text(h);
    await h.receive(refusal(seq, UNAUTHORIZED)); // alone: unverified
    await h.refuse(seq); // in the signed bundle
    await h.receive(bundle(2, [refusal(seq, UNAUTHORIZED)])); // in a plain bundle: unverified
    await h.refuse(seq, TOKEN_EXPIRED);
    const first = await h.nextHeartbeat();
    await h.refuse(first.seq); // a heartbeat's: the report, by the sequence number
    const second = await h.nextHeartbeat();
    await h.refuse(second.seq); // and it stands
    await h.refuse(second.seq, APP_PAUSED);
    await h.advance(2_000);
    const own = h.socket.sent.map(read).filter((m) => m.type === 26 && m.tailId === FLEET_ID).at(-1);
    await h.refuse(own.seq);
    return h;
  };
  const withBits = await run({});
  const without = await run({ namedRefusals: false, playerNotices: false });

  for (const h of [withBits, without]) {
    // genericError is called with three arguments, as it always was: no fourth.
    assert.ok(h.events.errors.every((e) => e.rest.length === 2), 'three arguments');
    assert.deepEqual(
      h.events.errors.map((e) => [e.code, ...e.rest]),
      [
        ['UNAUTHORIZED', false, false],
        ['UNAUTHORIZED', true, false],
        ['UNAUTHORIZED', false, false],
        ['TOKEN_EXPIRED', true, false],
        ['UNAUTHORIZED', true, true],
        ['UNAUTHORIZED', true, true],
        ['APP_PAUSED', true, true],
        ['UNAUTHORIZED', true, true],
      ],
    );
    assert.deepEqual(h.events.refused, [], 'a three-byte refusal names nobody');
    assert.equal(h.events.notPresent.length, 1);
    assert.deepEqual(h.events.changed, []);
    const stats = h.fleet.stats();
    assert.equal(stats.errorsReceived, 8);
    assert.equal(stats.unauthorizedReceived, 6);
    assert.equal(stats.unverifiedErrorsReceived, 2);
    assert.equal(stats.keepalivesRefused, 3);
    assert.equal(stats.notPresentReports, 1);
    assert.equal(stats.namedRefusalsReceived, 0);
    assert.equal(stats.sendRefusalsNamed, 0);
    assert.equal(stats.sendRefusalsNotCarried, 0);
    assert.equal(stats.ownSendsRefused, 0);
    assert.equal(stats.playerNoticesReceived, 0);
    assert.equal(stats.playerNoticesIgnored, 0);
    assert.equal(stats.malformed, 0);
    assert.deepEqual(h.events.failures, []);
  }
  // The two sessions saw and did the same, event for event; only the flags word differs.
  assert.deepEqual(withBits.events, without.events);
  const { sentByType: a, bytesSent: _a, ...restA } = withBits.fleet.stats();
  const { sentByType: b, bytesSent: _b, ...restB } = without.fleet.stats();
  assert.deepEqual(restA, restB);
  assert.deepEqual(a, b);
  const sentA = withBits.socket.sent.map(read).map(({ flags, ...rest }) => rest);
  const sentB = without.socket.sent.map(read).map(({ flags, ...rest }) => rest);
  assert.deepEqual(sentA, sentB, 'the same messages left, in the same order');
  assert.ok(withBits.capabilities().every((c) => c.flags === (1 | 2 | 16 | 32)));
  assert.ok(without.capabilities().every((c) => c.flags === (1 | 2)));
});

test('both forms are read at any time: three bytes before the capabilities land, eleven with the bit off', async () => {
  const h = await carrying();
  const seq = await text(h);
  // A v0.52.0 server until the first capabilities arrive after a move: three bytes.
  await h.refuse(seq);
  // Then eleven.
  await h.refuseNamed(seq, PLAYER_ID);
  assert.deepEqual(h.events.errors.map((e) => e.rest), [
    [true, false],
    [true, false, ME.gameTokenId],
  ]);
  assert.equal(h.events.refused.length, 1);

  // The bit switched off: a named refusal already on its way is still read as one.
  await h.fleet.setNamedRefusals(false);
  const next = await text(h);
  await h.refuseNamed(next, PLAYER_ID);
  assert.equal(h.events.refused.length, 2);
  assert.equal(h.events.refused.at(-1).sequence, next);
  assert.equal(h.fleet.stats().namedRefusalsReceived, 2);
});

test('a refusal of another length is malformed: counted, and no handler hears of it', async () => {
  const h = await carrying();
  const before = h.state();
  for (const frame of [
    Buffer.from([3, 1]),
    Buffer.from([3, 1, 7, 0]),
    namedRefusal(1, 7, PLAYER_ID).subarray(0, 10),
    Buffer.concat([namedRefusal(1, 7, PLAYER_ID), Buffer.from([0])]),
  ]) {
    await h.receive(frame);
    await h.receive(signedBundle([frame]));
  }
  assert.equal(h.fleet.stats().malformed, 8);
  assert.equal(h.fleet.stats().errorsReceived, 0);
  assert.deepEqual(h.events.errors, []);
  assert.deepEqual(h.events.refused, []);
  assert.deepEqual(h.state(), before);
  assert.deepEqual(h.events.failures, []);
});

// ---- FLEET_PLAYER_CHANGED ----------------------------------------------------------------

test('a notice for a carried player reaches playerChanged with what changed, and the session reads nothing again', async () => {
  const h = await carrying();
  const before = h.state();
  const sent = h.socket.sent.length;
  await h.notice(PLAYER_ID, 3);
  assert.deepEqual(h.events.changed, [
    {
      playerGameTokenId: ME.gameTokenId,
      userId: String(USER_ID),
      what: { groups: true, contacts: true, comm: false, appState: false, raw: 3 },
    },
  ]);
  // Each bit alone, all four, and both envelopes.
  const cases = [
    [1, { groups: true, contacts: false, comm: false, appState: false }],
    [2, { groups: false, contacts: true, comm: false, appState: false }],
    [4, { groups: false, contacts: false, comm: true, appState: false }],
    [8, { groups: false, contacts: false, comm: false, appState: true }],
    [6, { groups: false, contacts: true, comm: true, appState: false }],
    [15, { groups: true, contacts: true, comm: true, appState: true }],
  ];
  for (const [what, flags] of cases) {
    await h.notice(PLAYER_ID, what);
    assert.deepEqual(h.events.changed.at(-1).what, { ...flags, raw: what });
    await h.receive(withOwnHmac(playerChanged(PLAYER_ID, what)));
    assert.deepEqual(h.events.changed.at(-1).what, { ...flags, raw: what });
  }
  assert.equal(h.events.changed.length, 13);

  // A hint and nothing more: nothing was sent because of it, no carry changed, no refresh.
  assert.equal(h.socket.sent.length, sent, 'the session sends nothing on a notice');
  assert.deepEqual(h.state(), before);
  assert.deepEqual(h.events.errors, []);
  assert.deepEqual(h.events.refused, []);
  const stats = h.fleet.stats();
  assert.equal(stats.playerNoticesReceived, 13);
  assert.equal(stats.playerNoticesIgnored, 0);
  assert.equal(stats.malformed, 0);
  assert.deepEqual(h.events.failures, []);
});

test('bits this build does not know are passed on in `raw`', async () => {
  const h = await carrying();
  await h.notice(PLAYER_ID, 0x10);
  assert.deepEqual(h.events.changed.at(-1).what, { groups: false, contacts: false, comm: false, appState: false, raw: 0x10 });
  await h.notice(PLAYER_ID, 0xf3);
  assert.deepEqual(h.events.changed.at(-1).what, { groups: true, contacts: true, comm: false, appState: false, raw: 0xf3 });
  await h.notice(PLAYER_ID, 0xff);
  assert.deepEqual(h.events.changed.at(-1).what, { groups: true, contacts: true, comm: true, appState: true, raw: 0xff });
  assert.equal(h.fleet.stats().playerNoticesReceived, 3);
  assert.equal(h.fleet.stats().playerNoticesIgnored, 0);
});

test('a notice for a player the session does not hold is ignored and counted', async () => {
  const h = await carrying();
  await h.notice(STRANGER, 1);
  await h.receive(withOwnHmac(playerChanged(STRANGER, 8)));
  // A player this session released a moment ago.
  await h.fleet.release(ME.gameTokenId);
  await h.notice(PLAYER_ID, 2);
  assert.deepEqual(h.events.changed, []);
  const stats = h.fleet.stats();
  assert.equal(stats.playerNoticesReceived, 3);
  assert.equal(stats.playerNoticesIgnored, 3);
  assert.equal(stats.malformed, 0);
  assert.equal(stats.hmacFailures, 0);
  assert.deepEqual(h.events.failures, []);
});

test('a notice names the player as the session holds them: a carry that waits, and a refreshed token', async () => {
  const h = harness();
  await h.connect();
  // The carry's answer has not arrived (it can be lost): the user id is not known yet.
  const pending = h.fleet.carry(ME);
  await h.advance();
  await h.notice(PLAYER_ID, 1);
  assert.deepEqual(h.events.changed, [
    { playerGameTokenId: ME.gameTokenId, userId: null, what: { groups: true, contacts: false, comm: false, appState: false, raw: 1 } },
  ]);
  await h.receive(signedBundle([carryResult(PLAYER_ID, USER_ID, 0)]));
  await pending;
  await h.notice(PLAYER_ID, 1);
  assert.equal(h.events.changed.at(-1).userId, String(USER_ID));

  // A refreshed token's carry waits: the server still names the old id, and the game is
  // told the id the session holds the player under now.
  const NEW = { token: 'refreshed-token-'.padEnd(64, 'z'), gameTokenId: '4300', replaces: ME.gameTokenId };
  const replacing = h.fleet.carry(NEW);
  await h.notice(PLAYER_ID, 8);
  assert.deepEqual(h.events.changed.at(-1), {
    playerGameTokenId: '4300',
    userId: String(USER_ID),
    what: { groups: false, contacts: false, comm: false, appState: true, raw: 8 },
  });
  await h.advance();
  await h.receive(signedBundle([carryResult(4300, USER_ID, 0)]));
  await replacing;
  await h.notice(4300, 2);
  assert.equal(h.events.changed.at(-1).playerGameTokenId, '4300');
  // The old id names nothing here once the new carry took effect.
  await h.notice(PLAYER_ID, 2);
  assert.equal(h.events.changed.length, 4);
  assert.equal(h.fleet.stats().playerNoticesIgnored, 1);
});

test('a notice that does not verify, or cannot be read, reaches no handler', async () => {
  const h = await carrying();
  const frame = playerChanged(PLAYER_ID, 3);
  await h.receive(frame); // alone, no HMAC
  await h.receive(withOwnHmac(frame, 'G'.repeat(64)));
  await h.receive(signedBundle([frame], 'G'.repeat(64)));
  await h.receive(bundle(2, [frame])); // a plain bundle's member with no HMAC of its own
  assert.equal(h.fleet.stats().hmacFailures, 4);
  await h.receive(signedBundle([playerChanged(PLAYER_ID, 0)])); // `what` 0
  await h.receive(signedBundle([frame.subarray(0, 9)]));
  await h.receive(signedBundle([Buffer.concat([frame, Buffer.from([0])])]));
  assert.equal(h.fleet.stats().malformed, 3);
  assert.deepEqual(h.events.changed, []);
  assert.equal(h.fleet.stats().playerNoticesReceived, 0);
  assert.deepEqual(h.events.failures, []);
});

test('a notice is the server\u2019s verified word: it connects a session and is delivered with the bit off', async () => {
  // The first verified frame a connection hears makes it connected, whatever it is.
  const h = harness();
  await h.fleet.connect();
  assert.equal(h.fleet.status, 'connecting');
  await h.notice(STRANGER, 1);
  assert.equal(h.fleet.status, 'connected');

  // With the bit off a server sends none. One already on its way is still read.
  const off = await carrying({ playerNotices: false });
  await off.notice(PLAYER_ID, 4);
  assert.equal(off.events.changed.length, 1);

  // A handler that throws is reported, and stops nothing.
  const thrown = await carrying();
  thrown.fleet.setHandlers({
    playerChanged: () => {
      throw new Error('handler failed');
    },
    sendRefused: () => {
      throw new Error('handler failed too');
    },
    error: (e) => thrown.events.failures.push(e),
  });
  await thrown.notice(PLAYER_ID, 1);
  const seq = await text(thrown);
  await thrown.refuseNamed(seq, PLAYER_ID);
  assert.deepEqual(thrown.events.failures.map((e) => e.message), ['handler failed', 'handler failed too']);
  assert.equal(thrown.fleet.carries(PLAYER_ID), true);
  assert.equal(thrown.fleet.stats().playerNoticesReceived, 1);
  assert.equal(thrown.fleet.stats().sendRefusalsNamed, 1);
});

test('refusals and notices in one signed bundle are handled in the datagram\u2019s order', async () => {
  const h = await carrying({}, { other: true });
  const order = [];
  h.fleet.setHandlers({
    genericError: (n, verified, heartbeat, player) => order.push(['genericError', n.sequenceNumber, player]),
    sendRefused: (r) => order.push(['sendRefused', r.sequence, r.playerGameTokenId]),
    playerChanged: (c) => order.push(['playerChanged', c.what.raw, c.playerGameTokenId]),
    released: (r) => order.push(['released', r.reason, r.playerGameTokenId]),
  });
  const mine = await text(h);
  const theirs = await text(h, OTHER);
  await h.receive(
    signedBundle([
      namedRefusal(mine, UNAUTHORIZED, PLAYER_ID),
      playerChanged(OTHER_PLAYER_ID, 1),
      refusal(theirs, APP_PAUSED),
      released(PLAYER_ID, 1),
      namedRefusal(theirs, TOKEN_EXPIRED, OTHER_PLAYER_ID),
    ]),
  );
  assert.deepEqual(order, [
    ['genericError', mine, ME.gameTokenId],
    ['sendRefused', mine, ME.gameTokenId],
    ['playerChanged', 1, OTHER.gameTokenId],
    ['genericError', theirs, undefined],
    ['released', 1, ME.gameTokenId],
    ['genericError', theirs, OTHER.gameTokenId],
    ['sendRefused', theirs, OTHER.gameTokenId],
  ]);
});

test('the list of what was sent under a number stays short however long the session runs', async () => {
  const h = await carrying({ actorHeartbeatMs: 0 });
  // A minute at 100 messages a second: each number is used again every 2.56 seconds, inside
  // the 3 seconds a refusal can take, so every list always holds a recent message, and a
  // list that only ever grew would hold 23 by now.
  for (let second = 0; second < 60; second += 1) {
    for (let i = 0; i < 100; i += 1) await text(h);
    await h.advance(1_000);
  }
  // (`sentUnder` is private in the types; the test reads it to count what is held.)
  const held = h.fleet.sentUnder.reduce((n, list) => n + list.length, 0);
  assert.ok(held > 256 && held <= 256 * 3, `${held} records held`);
  // And a refusal is still matched after all of it.
  const seq = await text(h);
  await h.refuseNamed(seq, PLAYER_ID, APP_PAUSED);
  assert.equal(h.events.refused.at(-1).sequence, seq);
});

test('the records of one sequence number are capped: sends past the players\u2019 budget drop the oldest, and are counted', async () => {
  // A session of one player. Inside the platform's budget that player sends at most the
  // burst (1,000) and 3 seconds of the rate (500 a second) while a record is kept: 2,500
  // messages over 256 numbers, 10 a number, and 4 more for the session's own messages.
  const h = harness({ session: grant({ maxPlayers: 1 }) });
  await h.connect();
  await h.carry();
  const most = Math.ceil(2_500 / 256) + 4;
  assert.equal(most, 14);

  // At the budget: 2,500 messages in 3 seconds. Nothing is dropped.
  for (let i = 0; i < 2_500; i += 1) {
    await text(h);
    if (i % 500 === 499) await h.advance(500);
  }
  assert.equal(h.fleet.stats().sendRecordsDropped, 0, 'a session at its players\u2019 budget never reaches the cap');
  assert.ok(Math.max(...h.fleet.sentUnder.map((list) => list.length)) <= most);

  // Far past it, in one instant: 6,000 more. Time prunes nothing, so only the cap bounds it.
  for (let i = 0; i < 6_000; i += 1) await text(h);
  const lengths = h.fleet.sentUnder.map((list) => list.length);
  assert.ok(lengths.every((n) => n <= most), `at most ${most} a number, and ${Math.max(...lengths)} held`);
  assert.equal(lengths.reduce((a, b) => a + b, 0), 256 * most, 'every number is full, and no fuller');
  const dropped = h.fleet.stats().sendRecordsDropped;
  assert.ok(dropped > 3_000 && dropped < 8_500, `${dropped} dropped`);

  // The newest records are the ones kept: the last send is still matched, in both forms.
  const seq = await text(h);
  await h.refuseNamed(seq, PLAYER_ID, APP_PAUSED);
  assert.deepEqual(h.events.refused.at(-1), {
    playerGameTokenId: ME.gameTokenId,
    userId: String(USER_ID),
    sequence: seq,
    code: 'APP_PAUSED',
    carried: true,
    heartbeat: false,
  });
  const beat = await h.fleet.sendHeartbeat(ME.gameTokenId, { chunk: CHUNK, uuid: UUID });
  await h.refuse(beat);
  assert.deepEqual(h.events.errors.at(-1).rest, [true, true], 'a three-byte refusal reads the newest record, which is never dropped');

  // A larger session has more room: the cap follows maxPlayers.
  const larger = harness({ session: grant({ maxPlayers: 256 }) });
  await larger.connect();
  await larger.carry();
  for (let i = 0; i < 6_000; i += 1) await text(larger);
  assert.equal(larger.fleet.stats().sendRecordsDropped, 0);
});

test('the cap drops the oldest records: a send within the newest is still matched, and one past them is only named', async () => {
  // Two players: 5,000 messages in the window, 20 a number, and 4 more.
  const h = harness({ session: grant({ maxPlayers: 2 }), actorHeartbeatMs: 0 });
  await h.connect();
  await h.carry();
  await h.carry(OTHER, OTHER_USER);
  const most = Math.ceil(5_000 / 256) + 4;
  assert.equal(most, 24);
  const flood = async (n) => {
    for (let i = 0; i < n; i += 1) await text(h, OTHER);
  };
  // Every number is full of the other player's messages.
  await flood(most * 256);

  // ME's heartbeat, then the number comes round 22 more times: its record is the 23rd newest
  // of 24, so it is still held, and its refusal by name makes the report.
  const kept = await h.fleet.sendHeartbeat(ME.gameTokenId, { chunk: CHUNK, uuid: UUID });
  await flood((most - 2) * 256);
  await h.refuseNamed(kept, PLAYER_ID);
  assert.equal(h.events.notPresent.length, 1, 'a record among the newest is not the one dropped');
  assert.deepEqual(h.events.refused, []);

  // Another actor's heartbeat, then the number comes round 24 times: the record is gone.
  // The refusal still names the player, and is no longer known to be a heartbeat's.
  const lost = await h.fleet.sendHeartbeat(ME.gameTokenId, { chunk: ELSEWHERE, uuid: OTHER_UUID });
  await flood(most * 256);
  await h.refuseNamed(lost, PLAYER_ID);
  assert.equal(h.events.notPresent.length, 1, 'no report from a record that was dropped');
  assert.deepEqual(h.events.refused, [
    { playerGameTokenId: ME.gameTokenId, userId: String(USER_ID), sequence: lost, code: 'UNAUTHORIZED', carried: true, heartbeat: false },
  ]);
  assert.ok(h.fleet.stats().sendRecordsDropped > 0);
  assert.ok(h.fleet.sentUnder.every((list) => list.length <= most));
});
