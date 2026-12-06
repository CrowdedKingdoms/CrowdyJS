/**
 * The sign-in line (18.45.0, Application API v2.99.0). A managed player's sign-in that the
 * platform cannot take yet is refused `PLATFORM_BUSY` with a place, a wait and a ticket.
 * The SDK reads that refusal (`signInQueueOf`), sends the ticket back (`queueTicket`), reads
 * many places at once (`portal.signInQueue`) and waits for a caller (`waitInSignInLine`).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { PortalAPI, SIGN_IN_QUEUE_MAX_TICKETS } = await import('../../dist/domains/portal.js');
const errors = await import('../../dist/errors.js');
const sdk = await import('../../dist/index.js');
const { waitInSignInLine } = await import('../../dist/sign-in-line.js');
const { CrowdyGraphQLError, signInQueueOf, platformBusyOf } = errors;

const TICKET = 'ckq1.eyJ3IjoiYSJ9.c2lnbmF0dXJl';

/** A GraphQL client that records each request and answers from `respond`. */
function fakeGql(respond) {
  const calls = [];
  return {
    calls,
    async request(document, variables) {
      const op = document.definitions.find((d) => d.kind === 'OperationDefinition');
      const field = op.selectionSet.selections[0].name.value;
      const selected = op.selectionSet.selections[0].selectionSet?.selections.map((s) => s.name.value);
      calls.push({ operation: op.name?.value, field, variables, selected });
      return respond(field, variables);
    },
  };
}

const fakeSession = () => ({ setToken() {} });

const appToken = (token) => ({
  token,
  gameTokenId: '9',
  appId: '7',
  expiresAt: '2026-12-22T00:00:00.000Z',
  discoveryUrl: null,
  launchUrl: null,
  runtimeGate: { status: 'ACTIVE', reason: null },
});

/** The refusal as the Application API sends it; `extra` goes into `extensions`. */
function busy(given = {}) {
  const { queue, retryAfterMs, ...extra } = { retryAfterMs: 13_500, ...given };
  return new CrowdyGraphQLError([
    {
      message: 'The service is busy. Please try again in a moment.',
      extensions: {
        code: 'PLATFORM_BUSY',
        retryable: true,
        // `retryAfterMs: undefined` is an answer that names no wait.
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        ...(queue ? { queue } : {}),
        ...extra,
      },
    },
  ]);
}

const refusal = (code) => new CrowdyGraphQLError([{ message: code, extensions: { code } }]);

// ----- signInQueueOf ---------------------------------------------------------

test('signInQueueOf reads the place, the wait, the ticket and when to try again', () => {
  const read = signInQueueOf(busy({ queue: { ticket: TICKET, place: 1482, estimatedWaitMs: 15_000 } }));
  assert.deepEqual(read, {
    ticket: TICKET,
    place: 1482,
    estimatedWaitMs: 15_000,
    line: null,
    retryAfterMs: 13_500,
    newChallenge: null,
  });
});

test('signInQueueOf reads the line when the API names it, and passes on a line it does not know', () => {
  for (const line of ['TIER', 'ORGANIZATION', 'MOJANG', 'A_FOURTH_LINE']) {
    const read = signInQueueOf(busy({ queue: { ticket: TICKET, place: 3, estimatedWaitMs: 900, line } }));
    assert.equal(read.line, line);
  }
  // Not a string, or empty: the API did not say.
  for (const line of [null, 7, '', {}]) {
    assert.equal(signInQueueOf(busy({ queue: { ticket: TICKET, place: 3, estimatedWaitMs: 900, line } })).line, null);
  }
});

test('signInQueueOf reads a Minecraft sign-in: the reason as the line, and whether the server id is still good', () => {
  const held = signInQueueOf(
    busy({ queue: { ticket: TICKET, place: 40, estimatedWaitMs: 26_000 }, reason: 'mojang', newChallenge: false }),
  );
  assert.equal(held.line, 'MOJANG');
  assert.equal(held.newChallenge, false);
  // The line the API names wins over the older reason.
  const named = signInQueueOf(
    busy({ queue: { ticket: TICKET, place: 40, estimatedWaitMs: 26_000, line: 'TIER' }, reason: 'mojang', newChallenge: true }),
  );
  assert.equal(named.line, 'TIER');
  assert.equal(named.newChallenge, true);
  // Anything but a boolean is "not said".
  assert.equal(signInQueueOf(busy({ queue: { ticket: TICKET, place: 1, estimatedWaitMs: 1 }, newChallenge: 'yes' })).newChallenge, null);
});

test('signInQueueOf answers null for a busy answer with no place, and for every other error', () => {
  const full = busy({ retryAfterMs: 2_000 });
  assert.equal(signInQueueOf(full), null);
  assert.deepEqual(platformBusyOf(full), { retryAfterMs: 2_000 }, 'platformBusyOf still reads its wait');
  for (const queue of [null, 'x', 7, {}, { ticket: '' }, { ticket: 9, place: 1 }, { place: 4, estimatedWaitMs: 5 }]) {
    assert.equal(signInQueueOf(busy({ queue })), null, JSON.stringify(queue));
  }
  // The same fields under another code are not a place in the line.
  const other = new CrowdyGraphQLError([
    { message: 'x', extensions: { code: 'RATE_LIMITED', retryAfterMs: 500, queue: { ticket: TICKET, place: 1, estimatedWaitMs: 1 } } },
  ]);
  assert.equal(signInQueueOf(other), null);
  for (const value of [null, undefined, 'PLATFORM_BUSY', 5, new Error('PLATFORM_BUSY'), {}]) {
    assert.equal(signInQueueOf(value), null);
  }
});

test('signInQueueOf answers 0 for a place, a wait or a retry time that is no positive number', () => {
  const read = signInQueueOf(busy({ queue: { ticket: TICKET, place: -4, estimatedWaitMs: 'soon' }, retryAfterMs: undefined }));
  assert.deepEqual([read.place, read.estimatedWaitMs, read.retryAfterMs], [0, 0, 0]);
  const odd = signInQueueOf(busy({ queue: { ticket: TICKET, place: Infinity, estimatedWaitMs: NaN }, retryAfterMs: -1 }));
  assert.deepEqual([odd.place, odd.estimatedWaitMs, odd.retryAfterMs], [0, 0, 0]);
});

test('signInQueueOf leaves platformBusyOf as it was for a queued refusal', () => {
  const error = busy({ queue: { ticket: TICKET, place: 2, estimatedWaitMs: 400 }, retryAfterMs: 350 });
  assert.deepEqual(platformBusyOf(error), { retryAfterMs: 350 });
});

test('the sign-in line is exported from the package entry', () => {
  for (const name of ['signInQueueOf', 'waitInSignInLine', 'SIGN_IN_QUEUE_MAX_TICKETS', 'SIGN_IN_LINE_DEFAULT_WAIT_MS', 'SIGN_IN_LINE_DEFAULT_MAX_WAIT_MS']) {
    assert.notEqual(sdk[name], undefined, name);
  }
  assert.equal(sdk.SIGN_IN_QUEUE_MAX_TICKETS, 1_000);
});

// ----- queueTicket on the two sign-ins --------------------------------------

const minecraft = {
  appId: '42',
  username: 'Steve',
  serverId: 'abc',
  birthDate: '2001-02-03',
  country: 'US',
  acceptedDocuments: [{ documentId: 'player-terms', version: '2026-11-10' }],
};

test('a sign-in without a ticket sends what 18.44.1 sent: no queueTicket field at all', async () => {
  const gql = fakeGql((field) => ({ [field]: appToken('t'.repeat(64)) }));
  const portal = new PortalAPI(gql, fakeSession());
  await portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: 'h.p.s' });
  await portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: 'h.p.s', queueTicket: undefined });
  await portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: 'h.p.s', queueTicket: '' });
  await portal.signInWithMinecraft(minecraft);
  await portal.signInWithMinecraft({ ...minecraft, queueTicket: undefined });
  await portal.signInWithMinecraft({ ...minecraft, queueTicket: '' });
  for (const call of gql.calls.slice(0, 3)) {
    assert.deepEqual(call.variables, { input: { appId: '7', assertion: 'h.p.s' } });
  }
  for (const call of gql.calls.slice(3)) {
    assert.deepEqual(call.variables, { input: minecraft });
    assert.equal('queueTicket' in call.variables.input, false);
  }
});

test('a sign-in with a ticket sends it as queueTicket', async () => {
  const gql = fakeGql((field) => ({ [field]: appToken('t'.repeat(64)) }));
  const portal = new PortalAPI(gql, fakeSession());
  await portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: 'h.p.s', queueTicket: TICKET });
  await portal.signInWithMinecraft({ ...minecraft, queueTicket: TICKET });
  assert.deepEqual(gql.calls[0].variables, { input: { appId: '7', assertion: 'h.p.s', queueTicket: TICKET } });
  assert.deepEqual(gql.calls[1].variables, { input: { ...minecraft, queueTicket: TICKET } });
});

test('a refused sign-in stores no token and its error reads as a place in the line', async () => {
  const stored = [];
  const gql = fakeGql(() => {
    throw busy({ queue: { ticket: TICKET, place: 12, estimatedWaitMs: 4_000, line: 'ORGANIZATION' }, retryAfterMs: 3_600 });
  });
  const portal = new PortalAPI(gql, { setToken: (t) => stored.push(t) });
  const error = await portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: 'h.p.s' }).then(
    () => null,
    (e) => e,
  );
  assert.deepEqual(signInQueueOf(error), {
    ticket: TICKET,
    place: 12,
    estimatedWaitMs: 4_000,
    line: 'ORGANIZATION',
    retryAfterMs: 3_600,
    newChallenge: null,
  });
  assert.deepEqual(stored, []);
});

// ----- portal.signInQueue ----------------------------------------------------

test('signInQueue asks for the tickets in order and answers the places as they came', async () => {
  const places = [
    { place: 40, estimatedWaitMs: 2_000, ready: false, expired: false },
    { place: 0, estimatedWaitMs: 0, ready: true, expired: false },
    { place: 0, estimatedWaitMs: 0, ready: false, expired: true },
  ];
  const gql = fakeGql(() => ({ signInQueue: places }));
  const portal = new PortalAPI(gql, fakeSession());
  const tickets = Object.freeze(['a', 'b', 'c']);
  assert.deepEqual(await portal.signInQueue(tickets), places);
  assert.equal(gql.calls.length, 1);
  assert.equal(gql.calls[0].field, 'signInQueue');
  assert.deepEqual(gql.calls[0].variables, { tickets: ['a', 'b', 'c'] });
  assert.notEqual(gql.calls[0].variables.tickets, tickets, 'the caller\'s list is not handed on');
  // Only what every Application API with the line answers: `line` is not selected yet.
  assert.deepEqual(gql.calls[0].selected, ['place', 'estimatedWaitMs', 'ready', 'expired']);
});

test('signInQueue sends nothing for an empty list', async () => {
  const gql = fakeGql(() => {
    throw new Error('no request expected');
  });
  assert.deepEqual(await new PortalAPI(gql, fakeSession()).signInQueue([]), []);
  assert.equal(gql.calls.length, 0);
});

test('signInQueue takes 1,000 tickets and refuses 1,001 before any request, naming the count and no ticket', async () => {
  const gql = fakeGql((_field, variables) => ({
    signInQueue: variables.tickets.map(() => ({ place: 0, estimatedWaitMs: 0, ready: true, expired: false })),
  }));
  const portal = new PortalAPI(gql, fakeSession());
  assert.equal(SIGN_IN_QUEUE_MAX_TICKETS, 1_000);
  const many = Array.from({ length: 1_000 }, (_, i) => `ckq1.ticket-${i}.sig`);
  assert.equal((await portal.signInQueue(many)).length, 1_000);
  assert.equal(gql.calls.length, 1);
  const error = await portal.signInQueue([...many, 'ckq1.one-too-many.sig']).then(
    () => null,
    (e) => e,
  );
  assert.ok(error instanceof RangeError);
  assert.match(error.message, /1001/);
  assert.match(error.message, /1000/);
  assert.doesNotMatch(error.message, /ckq1/);
  assert.equal(gql.calls.length, 1, 'no request for the refused call');
});

// ----- waitInSignInLine ------------------------------------------------------

/** A clock that moves only when the helper sleeps. */
function fakeClock() {
  const sleeps = [];
  let at = 1_000_000;
  return {
    sleeps,
    now: () => at,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw signal.reason;
      sleeps.push(ms);
      at += ms;
    },
  };
}

/** A sign-in that answers each try from `script`: an error to throw, or a value to return. */
function scripted(script) {
  const tries = [];
  return {
    tries,
    signIn: async (attempt) => {
      tries.push({ ...attempt });
      const next = script[tries.length - 1];
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

test('waitInSignInLine returns the first answer without waiting when nobody is ahead', async () => {
  const clock = fakeClock();
  const run = scripted(['token']);
  const places = [];
  const out = await waitInSignInLine(run.signIn, { ...clock, onPlace: (p) => places.push(p) });
  assert.equal(out, 'token');
  assert.deepEqual(run.tries, [{ queueTicket: undefined, newChallenge: true, attempt: 1 }]);
  assert.deepEqual(clock.sleeps, []);
  assert.deepEqual(places, []);
});

test('waitInSignInLine waits what the platform asked and sends each refusal\'s ticket with the next try', async () => {
  const clock = fakeClock();
  const run = scripted([
    busy({ queue: { ticket: 'ckq1.first.s', place: 1482, estimatedWaitMs: 15_000, line: 'TIER' }, retryAfterMs: 13_500 }),
    busy({ queue: { ticket: 'ckq1.second.s', place: 310, estimatedWaitMs: 3_000, line: 'TIER' }, retryAfterMs: 2_700 }),
    'token',
  ]);
  const places = [];
  const out = await waitInSignInLine(run.signIn, { ...clock, onPlace: (p) => places.push(p) });
  assert.equal(out, 'token');
  assert.deepEqual(clock.sleeps, [13_500, 2_700]);
  assert.deepEqual(
    run.tries.map((t) => [t.attempt, t.queueTicket]),
    [[1, undefined], [2, 'ckq1.first.s'], [3, 'ckq1.second.s']],
  );
  assert.deepEqual(places, [
    { place: 1482, estimatedWaitMs: 15_000, line: 'TIER', retryAfterMs: 13_500, attempt: 1 },
    { place: 310, estimatedWaitMs: 3_000, line: 'TIER', retryAfterMs: 2_700, attempt: 2 },
  ]);
});

test('waitInSignInLine tells the place before it waits', async () => {
  const order = [];
  const run = scripted([busy({ queue: { ticket: TICKET, place: 5, estimatedWaitMs: 900 }, retryAfterMs: 800 }), 'token']);
  await waitInSignInLine(run.signIn, {
    now: () => 0,
    sleep: async (ms) => void order.push(`sleep ${ms}`),
    onPlace: (p) => void order.push(`place ${p.place}`),
  });
  assert.deepEqual(order, ['place 5', 'sleep 800']);
});

test('waitInSignInLine never waits more than 30 seconds on one answer, and never less than it was asked', async () => {
  const clock = fakeClock();
  const run = scripted([
    busy({ queue: { ticket: TICKET, place: 90_000, estimatedWaitMs: 900_000 }, retryAfterMs: 86_400_000 }),
    busy({ queue: { ticket: TICKET, place: 80_000, estimatedWaitMs: 800_000 }, retryAfterMs: 200 }),
    'token',
  ]);
  const places = [];
  await waitInSignInLine(run.signIn, { ...clock, onPlace: (p) => places.push(p.retryAfterMs) });
  assert.deepEqual(clock.sleeps, [30_000, 200]);
  assert.deepEqual(places, [30_000, 200], 'onPlace is told the wait that is made');
});

test('waitInSignInLine waits on a busy answer with no place, keeps the ticket it holds, and asks for a new server id', async () => {
  const clock = fakeClock();
  const run = scripted([
    busy({ queue: { ticket: TICKET, place: 9, estimatedWaitMs: 700 }, retryAfterMs: 600, newChallenge: false }),
    busy({ retryAfterMs: 2_000 }), // a full line: no place
    busy({ retryAfterMs: undefined }), // and one that names no wait
    'token',
  ]);
  const places = [];
  await waitInSignInLine(run.signIn, { ...clock, onPlace: (p) => places.push(p) });
  assert.deepEqual(clock.sleeps, [600, 2_000, 1_000]);
  assert.deepEqual(run.tries, [
    { queueTicket: undefined, newChallenge: true, attempt: 1 },
    { queueTicket: TICKET, newChallenge: false, attempt: 2 },
    { queueTicket: TICKET, newChallenge: true, attempt: 3 },
    { queueTicket: TICKET, newChallenge: true, attempt: 4 },
  ]);
  assert.deepEqual(places.slice(1), [
    { place: null, estimatedWaitMs: null, line: null, retryAfterMs: 2_000, attempt: 2 },
    { place: null, estimatedWaitMs: null, line: null, retryAfterMs: 1_000, attempt: 3 },
  ]);
});

test('waitInSignInLine passes newChallenge on: true when the platform said so or did not say', async () => {
  const clock = fakeClock();
  const queue = { ticket: TICKET, place: 2, estimatedWaitMs: 500 };
  const run = scripted([
    busy({ queue, reason: 'mojang', newChallenge: false }),
    busy({ queue, reason: 'mojang', newChallenge: true }),
    busy({ queue }),
    'token',
  ]);
  const lines = [];
  await waitInSignInLine(run.signIn, { ...clock, onPlace: (p) => lines.push(p.line) });
  assert.deepEqual(run.tries.map((t) => t.newChallenge), [true, false, true, true]);
  assert.deepEqual(lines, ['MOJANG', 'MOJANG', null]);
});

test('waitInSignInLine throws any other refusal at once, as it is', async () => {
  for (const code of ['RATE_LIMITED', 'ASSERTION_REJECTED', 'AGE_REQUIREMENT_NOT_MET', 'MINECRAFT_VERIFICATION_FAILED', 'UNAUTHENTICATED']) {
    const clock = fakeClock();
    const thrown = refusal(code);
    const run = scripted([busy({ queue: { ticket: TICKET, place: 1, estimatedWaitMs: 300 }, retryAfterMs: 250 }), thrown]);
    const error = await waitInSignInLine(run.signIn, clock).then(() => null, (e) => e);
    assert.equal(error, thrown, code);
    assert.deepEqual(clock.sleeps, [250], code);
    assert.equal(run.tries.length, 2, code);
  }
  // A failure that is no refusal at all.
  const boom = new TypeError('fetch failed');
  const run = scripted([boom]);
  assert.equal(await waitInSignInLine(run.signIn, fakeClock()).then(() => null, (e) => e), boom);
});

test('waitInSignInLine stops when the next wait would pass maxWaitMs, with the last refusal', async () => {
  const clock = fakeClock();
  const last = busy({ queue: { ticket: 'ckq1.last.s', place: 700, estimatedWaitMs: 40_000 }, retryAfterMs: 30_000 });
  const run = scripted([
    busy({ queue: { ticket: TICKET, place: 900, estimatedWaitMs: 60_000 }, retryAfterMs: 30_000 }),
    busy({ queue: { ticket: TICKET, place: 800, estimatedWaitMs: 50_000 }, retryAfterMs: 30_000 }),
    last,
    'never reached',
  ]);
  const places = [];
  const error = await waitInSignInLine(run.signIn, { ...clock, maxWaitMs: 60_000, onPlace: (p) => places.push(p.place) }).then(
    () => null,
    (e) => e,
  );
  assert.equal(error, last);
  assert.equal(signInQueueOf(error).place, 700, 'the caller still reads the place');
  assert.deepEqual(clock.sleeps, [30_000, 30_000]);
  assert.deepEqual(places, [900, 800], 'no place is told for a wait that is not made');
  assert.equal(run.tries.length, 3);
});

test('waitInSignInLine with maxWaitMs 0 makes one try', async () => {
  const clock = fakeClock();
  const only = busy({ queue: { ticket: TICKET, place: 3, estimatedWaitMs: 500 }, retryAfterMs: 400 });
  const run = scripted([only, 'never reached']);
  assert.equal(await waitInSignInLine(run.signIn, { ...clock, maxWaitMs: 0 }).then(() => null, (e) => e), only);
  assert.deepEqual(clock.sleeps, []);
});

test('waitInSignInLine waits ten minutes in all by default', async () => {
  const clock = fakeClock();
  const run = scripted(
    Array.from({ length: 40 }, () => busy({ queue: { ticket: TICKET, place: 9, estimatedWaitMs: 99_000 }, retryAfterMs: 30_000 })),
  );
  await waitInSignInLine(run.signIn, clock).then(() => assert.fail('expected the last refusal'), () => {});
  assert.equal(clock.sleeps.length, 20);
  assert.equal(clock.sleeps.reduce((a, b) => a + b, 0), 600_000);
  assert.equal(run.tries.length, 21);
});

test('waitInSignInLine stops on an aborted signal: before a try, and in the middle of a wait', async () => {
  const before = new AbortController();
  before.abort(new Error('player left'));
  const never = scripted(['token']);
  const early = await waitInSignInLine(never.signIn, { signal: before.signal }).then(() => null, (e) => e);
  assert.equal(early.message, 'player left');
  assert.equal(never.tries.length, 0);

  // The real wait, 30 seconds long, ended by the signal.
  const during = new AbortController();
  const run = scripted([busy({ queue: { ticket: TICKET, place: 50, estimatedWaitMs: 40_000 }, retryAfterMs: 30_000 }), 'token']);
  const started = Date.now();
  const pending = waitInSignInLine(run.signIn, {
    signal: during.signal,
    onPlace: () => setTimeout(() => during.abort(new Error('player left the line')), 20),
  });
  const late = await pending.then(() => null, (e) => e);
  assert.equal(late.message, 'player left the line');
  assert.ok(Date.now() - started < 5_000, 'the wait ended with the signal');
  assert.equal(run.tries.length, 1);

  // A signal with no reason of its own still throws something.
  const bare = { aborted: true, reason: undefined, addEventListener() {}, removeEventListener() {} };
  const plain = await waitInSignInLine(scripted(['token']).signIn, { signal: bare }).then(() => null, (e) => e);
  assert.match(plain.message, /aborted/);
});

test('waitInSignInLine waits for real when no clock is given, and leaves no timer behind', async () => {
  const run = scripted([busy({ queue: { ticket: TICKET, place: 1, estimatedWaitMs: 60 }, retryAfterMs: 40 }), 'token']);
  const controller = new AbortController();
  const started = Date.now();
  assert.equal(await waitInSignInLine(run.signIn, { signal: controller.signal }), 'token');
  assert.ok(Date.now() - started >= 35, 'it waited what it was asked');
  assert.equal(run.tries[1].queueTicket, TICKET);
});

test('an exception from onPlace stops the wait and is the caller\'s', async () => {
  const clock = fakeClock();
  const run = scripted([busy({ queue: { ticket: TICKET, place: 4, estimatedWaitMs: 500 }, retryAfterMs: 400 }), 'token']);
  const mine = new Error('the screen is gone');
  const error = await waitInSignInLine(run.signIn, { ...clock, onPlace: () => { throw mine; } }).then(() => null, (e) => e);
  assert.equal(error, mine);
  assert.deepEqual(clock.sleeps, []);
  assert.equal(run.tries.length, 1);
});

test('waitInSignInLine drives a real sign-in: the ticket reaches the request', async () => {
  let n = 0;
  const gql = fakeGql((field) => {
    n += 1;
    if (n === 1) throw busy({ queue: { ticket: TICKET, place: 7, estimatedWaitMs: 900 }, retryAfterMs: 800 });
    return { [field]: appToken('w'.repeat(64)) };
  });
  const portal = new PortalAPI(gql, fakeSession());
  const clock = fakeClock();
  const out = await waitInSignInLine(
    ({ queueTicket }) => portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: 'h.p.s', queueTicket }),
    clock,
  );
  assert.equal(out.token, 'w'.repeat(64));
  assert.deepEqual(gql.calls.map((c) => c.variables.input), [
    { appId: '7', assertion: 'h.p.s' },
    { appId: '7', assertion: 'h.p.s', queueTicket: TICKET },
  ]);
});
