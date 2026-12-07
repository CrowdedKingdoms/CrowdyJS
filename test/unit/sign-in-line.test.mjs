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
const lineModule = await import('../../dist/sign-in-line.js');
const { CrowdyGraphQLError, CrowdyHttpError, CrowdyProtocolError, signInQueueOf, platformBusyOf } = errors;

/**
 * The helper with the runtime given: a clock, a sleep, a random number and a timer
 * (`sleep`, `now`, `random`, `timer`). They are not options of the published function.
 */
function waitInSignInLine(signIn, given = {}) {
  const { sleep, now, random, timer, ...options } = given;
  // The first build of this branch took `sleep` and `now` as options: the tests of the
  // review's findings were run against it that way, to see each fail for its own reason.
  if (!lineModule.waitInSignInLineWith) return lineModule.waitInSignInLine(signIn, given);
  // Without a clock the real one is used; with one, no real timer may be left behind.
  const seams = { sleep, now, random, timer: timer ?? (now ? () => () => {} : undefined) };
  return lineModule.waitInSignInLineWith(signIn, options, seams);
}

const TICKET = 'ckq1.eyJ3IjoiYSJ9.c2lnbmF0dXJl';

/** A GraphQL client that records each request and answers from `respond`. */
function fakeGql(respond) {
  const calls = [];
  return {
    calls,
    async request(document, variables, options) {
      const op = document.definitions.find((d) => d.kind === 'OperationDefinition');
      const field = op.selectionSet.selections[0].name.value;
      const selected = op.selectionSet.selections[0].selectionSet?.selections.map((s) => s.name.value);
      calls.push({ operation: op.name?.value, field, variables, selected, options });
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
  const signals = [];
  return {
    tries,
    signals,
    signIn: async ({ signal, ...attempt }) => {
      tries.push({ ...attempt });
      signals.push(signal);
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
  await waitInSignInLine(run.signIn, { ...clock, random: () => 0, onPlace: (p) => places.push(p) });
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
  const run = scripted([busy({ queue: { ticket: TICKET, place: 1, estimatedWaitMs: 300 }, retryAfterMs: 240 }), 'token']);
  const controller = new AbortController();
  const started = Date.now();
  assert.equal(await waitInSignInLine(run.signIn, { signal: controller.signal }), 'token');
  assert.ok(Date.now() - started >= 230, 'it waited what it was asked');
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

// ===== the security review of this release (pull request 386) ==================================
// Each test below fails on the build the review read.

// ----- finding 1: the wait has a floor -------------------------------------------------------

test('review 1: no answer makes the helper wait under 200 ms, also retryAfterMs 1', async () => {
  for (const hint of [1, 0.001, 50, 199]) {
    const clock = fakeClock();
    const run = scripted([busy({ queue: { ticket: TICKET, place: 3, estimatedWaitMs: 900 }, retryAfterMs: hint }), 'token']);
    const told = [];
    await waitInSignInLine(run.signIn, { ...clock, onPlace: (p) => told.push(p.retryAfterMs) });
    assert.deepEqual(clock.sleeps, [200], `retryAfterMs ${hint}`);
    assert.deepEqual(told, [200], 'onPlace is told the wait that is made');
  }
  // 200 and above are waited as asked.
  const clock = fakeClock();
  const run = scripted([busy({ queue: { ticket: TICKET, place: 3, estimatedWaitMs: 900 }, retryAfterMs: 200 }), busy({ retryAfterMs: 201 }), 'token']);
  await waitInSignInLine(run.signIn, clock);
  assert.deepEqual(clock.sleeps, [200, 201]);
  assert.equal(lineModule.SIGN_IN_LINE_MIN_WAIT_MS, 200);
});

test('review 1: a platform that keeps answering retryAfterMs 1 is tried five times a second at most', async () => {
  const clock = fakeClock();
  let tries = 0;
  const error = await waitInSignInLine(
    async () => {
      tries += 1;
      throw busy({ queue: { ticket: TICKET, place: 1, estimatedWaitMs: 1 }, retryAfterMs: 1 });
    },
    { ...clock, maxWaitMs: 60_000 },
  ).then(() => null, (e) => e);
  assert.ok(signInQueueOf(error), 'it ends with the last busy refusal');
  assert.equal(tries, 301, 'one try, then one every 200 ms for a minute');
  assert.ok(clock.sleeps.every((ms) => ms === 200));
});

test('review 1: the wait after an answer that named none is spread over 1,000 to 1,100 ms', async () => {
  for (const [random, expected] of [[0, 1_000], [0.5, 1_050], [0.999999, 1_100]]) {
    const clock = fakeClock();
    const run = scripted([busy({ retryAfterMs: undefined }), 'token']);
    await waitInSignInLine(run.signIn, { ...clock, random: () => random });
    assert.deepEqual(clock.sleeps, [expected], `random ${random}`);
  }
  // With the real random number, two hundred waits stay in range and are not all the same.
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) {
    const clock = fakeClock();
    await waitInSignInLine(scripted([busy({ retryAfterMs: 0 }), 'token']).signIn, clock);
    assert.ok(clock.sleeps[0] >= 1_000 && clock.sleeps[0] <= 1_100, String(clock.sleeps[0]));
    seen.add(clock.sleeps[0]);
  }
  assert.ok(seen.size > 5, 'the default wait is spread');
});

// ----- finding 2: one check of what a ticket is ---------------------------------------------

test('review 2: a ticket is a string of 1 to 512 characters, by one check', () => {
  const { isQueueTicket, QUEUE_TICKET_MAX_CHARS } = errors;
  assert.equal(QUEUE_TICKET_MAX_CHARS, 512);
  for (const yes of ['x', TICKET, 'k'.repeat(512), 'not ckq1 shaped']) assert.equal(isQueueTicket(yes), true);
  for (const no of ['', 'k'.repeat(513), undefined, null, 7, {}, [], true, ['a']]) assert.equal(isQueueTicket(no), false);
});

test('review 2: a refusal whose ticket could not be sent back reads as no place, and the helper waits without it', async () => {
  const long = 'k'.repeat(513);
  assert.equal(signInQueueOf(busy({ queue: { ticket: long, place: 4, estimatedWaitMs: 500 } })), null);
  assert.notEqual(signInQueueOf(busy({ queue: { ticket: 'k'.repeat(512), place: 4, estimatedWaitMs: 500 } })), null);

  const clock = fakeClock();
  const run = scripted([busy({ queue: { ticket: long, place: 4, estimatedWaitMs: 500 }, retryAfterMs: 400 }), 'token']);
  const places = [];
  assert.equal(await waitInSignInLine(run.signIn, { ...clock, onPlace: (p) => places.push(p.place) }), 'token');
  assert.deepEqual(run.tries.map((t) => t.queueTicket), [undefined, undefined], 'the next try carries no ticket');
  assert.deepEqual(places, [null]);
  assert.deepEqual(clock.sleeps, [400], 'and it still waits what it was asked');
});

test('review 2: the two sign-ins leave out a queueTicket that is no ticket', async () => {
  const gql = fakeGql((field) => ({ [field]: appToken('t'.repeat(64)) }));
  const portal = new PortalAPI(gql, fakeSession());
  for (const bad of ['k'.repeat(513), 7, {}, ['a'], true, null]) {
    await portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: 'h.p.s', queueTicket: bad });
    await portal.signInWithMinecraft({ ...minecraft, queueTicket: bad });
  }
  for (const call of gql.calls) {
    assert.equal('queueTicket' in call.variables.input, false, call.field);
  }
  // The longest ticket there is, is sent.
  await portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: 'h.p.s', queueTicket: 'k'.repeat(512) });
  assert.equal(gql.calls.at(-1).variables.input.queueTicket.length, 512);
});

test('review 2: signInQueue answers an entry that is no ticket as expired, and sends only the rest, in order', async () => {
  const gql = fakeGql((_field, variables) => ({
    signInQueue: variables.tickets.map((ticket) => ({
      place: ticket === 'ckq1.b.s' ? 12 : 3,
      estimatedWaitMs: ticket === 'ckq1.b.s' ? 4_000 : 900,
      ready: false,
      expired: false,
    })),
  }));
  const portal = new PortalAPI(gql, fakeSession());
  // What a server's list looks like: a player whose busy answer had no place has no ticket.
  const waiting = [{ queueTicket: 'ckq1.a.s' }, { queueTicket: undefined }, { queueTicket: 'ckq1.b.s' }];
  const local = { place: 0, estimatedWaitMs: 0, ready: false, expired: true };
  assert.deepEqual(await portal.signInQueue(waiting.map((player) => player.queueTicket)), [
    { place: 3, estimatedWaitMs: 900, ready: false, expired: false },
    local,
    { place: 12, estimatedWaitMs: 4_000, ready: false, expired: false },
  ]);
  assert.deepEqual(gql.calls[0].variables, { tickets: ['ckq1.a.s', 'ckq1.b.s'] });

  const mixed = ['', 'ckq1.a.s', null, 'k'.repeat(513), 42, 'ckq1.b.s', {}];
  const answer = await portal.signInQueue(mixed);
  assert.deepEqual(gql.calls[1].variables, { tickets: ['ckq1.a.s', 'ckq1.b.s'] });
  assert.deepEqual(answer.map((at) => at.expired), [true, false, true, true, true, false, true]);
  assert.equal(answer[5].place, 12);

  // Nothing that could be a ticket: nothing is sent.
  assert.deepEqual(await portal.signInQueue([undefined, '', 9]), [local, local, local]);
  assert.equal(gql.calls.length, 2);
});

// ----- finding 3: onPlace may be async -------------------------------------------------------

test('review 3: an async onPlace is waited for, and its rejection is thrown to the caller', async () => {
  const order = [];
  const run = scripted([busy({ queue: { ticket: TICKET, place: 5, estimatedWaitMs: 900 }, retryAfterMs: 800 }), 'token']);
  await waitInSignInLine(run.signIn, {
    now: () => 0,
    sleep: async (ms) => void order.push(`sleep ${ms}`),
    onPlace: async (p) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push(`place ${p.place} told`);
    },
  });
  assert.deepEqual(order, ['place 5 told', 'sleep 800'], 'the wait starts after the callback has finished');

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const clock = fakeClock();
    const gone = new Error('the player disconnected');
    const again = scripted([busy({ queue: { ticket: TICKET, place: 5, estimatedWaitMs: 900 }, retryAfterMs: 800 }), 'token']);
    const error = await waitInSignInLine(again.signIn, {
      ...clock,
      onPlace: async () => {
        throw gone;
      },
    }).then(() => null, (e) => e);
    assert.equal(error, gone, 'the rejection is the caller\'s');
    assert.deepEqual(clock.sleeps, [], 'no wait is made after it');
    assert.equal(again.tries.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, [], 'nothing is left for the process to end on');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('review 3: onPlace is not called once the signal has aborted during a try', async () => {
  const controller = new AbortController();
  const places = [];
  const clock = fakeClock();
  const error = await waitInSignInLine(
    async () => {
      controller.abort(new Error('player left'));
      throw busy({ queue: { ticket: TICKET, place: 9, estimatedWaitMs: 900 }, retryAfterMs: 800 });
    },
    { ...clock, signal: controller.signal, onPlace: (p) => places.push(p) },
  ).then(() => null, (e) => e);
  assert.equal(error.message, 'player left');
  assert.deepEqual(places, [], 'no place is told after the abort');
  assert.deepEqual(clock.sleeps, []);
});

// ----- finding 4: signInQueue's answer is checked --------------------------------------------

test('review 4: signInQueue refuses an answer that is not one place for each ticket sent', async () => {
  const good = { place: 1, estimatedWaitMs: 100, ready: false, expired: false };
  const secret = 'ckq1.SECRETPAYLOAD.sig';
  const cases = [
    ['a short list', [good]],
    ['a long list', [good, good, good]],
    ['no list', null],
    ['an object', { 0: good, 1: good, length: 2 }],
    ['an entry that is null', [good, null]],
    ['ready that is no boolean', [good, { ...good, ready: 'yes' }]],
    ['expired that is missing', [good, { place: 1, estimatedWaitMs: 1, ready: true }]],
    ['a negative place', [good, { ...good, place: -1 }]],
    ['a place that is no number', [good, { ...good, place: '3' }]],
    ['a wait that is not finite', [good, { ...good, estimatedWaitMs: Infinity }]],
    ['a wait that is NaN', [{ ...good, estimatedWaitMs: NaN }, good]],
  ];
  for (const [name, answered] of cases) {
    const portal = new PortalAPI(fakeGql(() => ({ signInQueue: answered })), fakeSession());
    const error = await portal.signInQueue([secret, 'ckq1.other.sig']).then(() => null, (e) => e);
    assert.ok(error instanceof CrowdyProtocolError, name);
    assert.doesNotMatch(error.message, /SECRETPAYLOAD|ckq1/, `${name}: the message holds no ticket`);
    assert.match(error.message, /\d/, `${name}: the message names a count, a position or a length`);
  }
  // A malformed entry is named by its position and its ticket's length.
  const portal = new PortalAPI(fakeGql(() => ({ signInQueue: [good, { ...good, ready: 1 }] })), fakeSession());
  const error = await portal.signInQueue([undefined, secret, 'ckq1.other.sig']).then(() => null, (e) => e);
  assert.match(error.message, /answer 1 of 2/);
  assert.match(error.message, /index 2, 14 characters/);
});

test('review 4: signInQueue hands on only the four fields, and pairs with the list as it was when called', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const gql = fakeGql(async (_field, variables) => {
    await gate;
    return {
      signInQueue: variables.tickets.map((_t, i) => ({
        place: i, estimatedWaitMs: i * 10, ready: i === 0, expired: false, line: 'TIER', __typename: 'SignInQueuePlace', extra: { deep: true },
      })),
    };
  });
  const portal = new PortalAPI(gql, fakeSession());
  const waiting = ['ckq1.a.s', 'ckq1.b.s', 'ckq1.c.s'];
  const pending = portal.signInQueue(waiting);
  // A player leaves while the request is away.
  waiting.splice(0, 1);
  release();
  const answer = await pending;
  assert.equal(answer.length, 3, 'one place for each ticket of the call');
  assert.deepEqual(gql.calls[0].variables, { tickets: ['ckq1.a.s', 'ckq1.b.s', 'ckq1.c.s'] });
  assert.deepEqual(answer[0], { place: 0, estimatedWaitMs: 0, ready: true, expired: false });
  assert.deepEqual(Object.keys(answer[2]), ['place', 'estimatedWaitMs', 'ready', 'expired']);
});

// ----- finding 5: an Application API without the field ---------------------------------------

/** What Application API v2.96.1 answered a sign-in that carried a ticket: HTTP 400, repeating the input. */
function oldApiRefusal(input, type) {
  const shown = Object.entries(input)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? JSON.stringify(value) : '[[Object]]'}`)
    .join(', ');
  return {
    errors: [
      {
        message: `Variable "$input" got invalid value { ${shown} }; Field "queueTicket" is not defined by type "${type}".`,
        extensions: { code: 'BAD_USER_INPUT', remediation: 'Check the argument types and required fields in the schema.' },
      },
    ],
  };
}

async function realPortal(answers) {
  const { GraphQLClient, SessionStore } = sdk;
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const sent = JSON.parse(init.body);
    requests.push(sent);
    const [status, body] = answers[requests.length - 1](sent);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null, forEach: () => {} },
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  const session = new SessionStore();
  const client = new GraphQLClient({ graphqlEndpoint: 'https://ck-api.example.test/graphql' }, session);
  return { portal: new PortalAPI(client, session), requests, restore: () => { globalThis.fetch = originalFetch; } };
}

const ASSERTION = 'eyJhbGciOiJFZERTQSJ9.ASSERTIONPAYLOADSECRET.c2lnbmF0dXJl';
const SERVER_ID = 'JOINEDSERVERIDSECRET';

test('review 5: an API without queueTicket is asked once more without it, and its refusal is dropped', async (t) => {
  const answered = { exchangeManagedPlayerAssertion: appToken('e'.repeat(64)) };
  const { portal, requests, restore } = await realPortal([
    (sent) => [400, oldApiRefusal(sent.variables.input, 'ExchangeManagedPlayerAssertionInput')],
    () => [200, { data: answered }],
  ]);
  t.after(restore);
  const out = await portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: ASSERTION, queueTicket: TICKET });
  assert.equal(out.token, 'e'.repeat(64));
  assert.equal(requests.length, 2);
  assert.equal(requests[0].variables.input.queueTicket, TICKET);
  assert.deepEqual(requests[1].variables, { input: { appId: '7', assertion: ASSERTION } }, 'the second request is 18.44.1\'s');
});

test('review 5: when the second send is refused too, nothing thrown holds the assertion, the server id or the ticket', async (t) => {
  const rejected = { errors: [{ message: 'The player assertion was rejected (expired)', extensions: { code: 'ASSERTION_REJECTED', reason: 'expired', httpStatus: 401 } }], data: null };
  const first = await realPortal([
    (sent) => [400, oldApiRefusal(sent.variables.input, 'ExchangeManagedPlayerAssertionInput')],
    () => [200, rejected],
  ]);
  t.after(first.restore);
  const error = await first.portal
    .exchangeManagedPlayerAssertion({ appId: '7', assertion: ASSERTION, queueTicket: TICKET })
    .then(() => null, (e) => e);
  assert.equal(errors.assertionRejectedOf(error)?.reason, 'expired', 'the caller is given the second answer');
  const everything = () => [error.message, error.stack, String(error.cause ?? ''), JSON.stringify(error), JSON.stringify(error.graphqlErrors ?? null)].join('\n');
  assert.doesNotMatch(everything(), /ASSERTIONPAYLOADSECRET|ckq1\./);
  assert.equal(error.cause, undefined, 'the first refusal is not kept');
  first.restore();

  const mc = await realPortal([
    (sent) => [400, oldApiRefusal(sent.variables.input, 'SignInWithMinecraftInput')],
    () => [200, { errors: [{ message: 'Minecraft verification failed', extensions: { code: 'MINECRAFT_VERIFICATION_FAILED', reason: 'not_joined' } }], data: null }],
  ]);
  t.after(mc.restore);
  const refused = await mc.portal
    .signInWithMinecraft({ ...minecraft, serverId: SERVER_ID, queueTicket: TICKET })
    .then(() => null, (e) => e);
  assert.equal(mc.requests.length, 2);
  assert.equal('queueTicket' in mc.requests[1].variables.input, false);
  assert.equal(errors.minecraftVerificationFailedOf(refused)?.reason, 'not_joined');
  assert.doesNotMatch([refused.message, refused.stack, JSON.stringify(refused)].join('\n'), /JOINEDSERVERIDSECRET|ckq1\./);
});

test('review 5: only that refusal is sent again: any other 400, and a sign-in without a ticket, are thrown as before', async (t) => {
  // Another validation refusal of a request that carried a ticket.
  const other = await realPortal([
    () => [400, { errors: [{ message: 'Variable "$input" got invalid value "x" at "input.appId"; BigInt cannot represent value', extensions: { code: 'BAD_USER_INPUT' } }] }],
  ]);
  t.after(other.restore);
  const first = await other.portal
    .exchangeManagedPlayerAssertion({ appId: 'x', assertion: 'h.p.s', queueTicket: TICKET })
    .then(() => null, (e) => e);
  assert.ok(first instanceof CrowdyHttpError);
  assert.equal(first.status, 400);
  assert.equal(other.requests.length, 1, 'no second request');
  other.restore();

  // The same text for a request that carried no ticket is not this case: one request.
  const none = await realPortal([
    (sent) => [400, oldApiRefusal({ ...sent.variables.input, queueTicket: 'x' }, 'ExchangeManagedPlayerAssertionInput')],
  ]);
  t.after(none.restore);
  const second = await none.portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: 'h.p.s' }).then(() => null, (e) => e);
  assert.ok(second instanceof CrowdyHttpError);
  assert.equal(none.requests.length, 1);
  none.restore();

  // A busy answer is thrown to the helper, never sent again here.
  const queued = await realPortal([
    () => [200, { errors: [{ message: 'busy', extensions: { code: 'PLATFORM_BUSY', retryAfterMs: 900, queue: { ticket: 'ckq1.new.s', place: 2, estimatedWaitMs: 1_000 } } }], data: null }],
  ]);
  t.after(queued.restore);
  const third = await queued.portal
    .exchangeManagedPlayerAssertion({ appId: '7', assertion: 'h.p.s', queueTicket: TICKET })
    .then(() => null, (e) => e);
  assert.equal(signInQueueOf(third)?.place, 2);
  assert.equal(queued.requests.length, 1);
});

test('review 5: the helper rides over an API without the field: the wait ends in the token', async (t) => {
  // A tier rolled back below v2.99.0 while a client holds a ticket.
  let n = 0;
  const { portal, requests, restore } = await realPortal([
    () => [200, { errors: [{ message: 'busy', extensions: { code: 'PLATFORM_BUSY', retryAfterMs: 500, queue: { ticket: TICKET, place: 2, estimatedWaitMs: 600 } } }], data: null }],
    (sent) => [400, oldApiRefusal(sent.variables.input, 'ExchangeManagedPlayerAssertionInput')],
    () => [200, { data: { exchangeManagedPlayerAssertion: appToken('r'.repeat(64)) } }],
  ]);
  t.after(restore);
  const clock = fakeClock();
  const out = await waitInSignInLine(
    ({ queueTicket, signal }) => {
      n += 1;
      return portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: ASSERTION, queueTicket, signal });
    },
    clock,
  );
  assert.equal(out.token, 'r'.repeat(64));
  assert.equal(n, 2, 'two tries of the helper');
  assert.equal(requests.length, 3, 'the second try was sent twice');
  assert.deepEqual(requests.map((r) => 'queueTicket' in r.variables.input), [false, true, false]);
});

// ----- the review's informational list -------------------------------------------------------

test('review: each try is handed a signal, and the sign-ins pass it to the request and never send it', async () => {
  const run = scripted([busy({ queue: { ticket: TICKET, place: 1, estimatedWaitMs: 300 }, retryAfterMs: 250 }), 'token']);
  const controller = new AbortController();
  await waitInSignInLine(run.signIn, { ...fakeClock(), signal: controller.signal });
  assert.equal(run.signals.length, 2);
  for (const signal of run.signals) {
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);
  }
  assert.notEqual(run.signals[0], run.signals[1], 'a signal for each try');

  const gql = fakeGql((field) => ({ [field]: appToken('t'.repeat(64)) }));
  const portal = new PortalAPI(gql, fakeSession());
  const signal = new AbortController().signal;
  await portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: 'h.p.s', signal });
  await portal.signInWithMinecraft({ ...minecraft, signal });
  await portal.exchangeManagedPlayerAssertion({ appId: '7', assertion: 'h.p.s' });
  assert.equal(gql.calls[0].options.signal, signal);
  assert.equal(gql.calls[1].options.signal, signal);
  assert.deepEqual(gql.calls[0].variables, { input: { appId: '7', assertion: 'h.p.s' } });
  assert.deepEqual(gql.calls[1].variables, { input: minecraft });
  assert.deepEqual(gql.calls[2].options, {}, 'no signal given, none passed');
});

test('review: the caller\'s abort ends a try in flight, with the signal\'s reason', async () => {
  const controller = new AbortController();
  let handed;
  const pending = waitInSignInLine(
    ({ signal }) =>
      new Promise((_resolve, reject) => {
        handed = signal;
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    { ...fakeClock(), signal: controller.signal },
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort(new Error('the player closed the game'));
  const error = await pending.then(() => null, (e) => e);
  assert.equal(error.message, 'the player closed the game');
  assert.equal(handed.aborted, true);
});

test('review: when maxWaitMs passes during a try, the try is ended and the last busy refusal is thrown', async () => {
  const timers = [];
  const clock = fakeClock();
  const first = busy({ queue: { ticket: TICKET, place: 40, estimatedWaitMs: 9_000 }, retryAfterMs: 8_000 });
  let n = 0;
  const pending = waitInSignInLine(
    ({ signal }) => {
      n += 1;
      if (n === 1) return Promise.reject(first);
      // The second try hangs until its signal ends it.
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
    {
      ...clock,
      maxWaitMs: 10_000,
      timer: (ms, fire) => {
        timers.push({ ms, fire });
        return () => {};
      },
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(timers.map((timer) => timer.ms), [10_000, 2_000], 'each try is given what is left of the whole wait');
  timers[1].fire();
  const error = await pending.then(() => null, (e) => e);
  assert.equal(error, first, 'the caller reads the place it had');
  assert.equal(n, 2);
});

test('review: a line is a short upper-case word, or null', () => {
  const read = (line) => signInQueueOf(busy({ queue: { ticket: TICKET, place: 1, estimatedWaitMs: 1, line } })).line;
  for (const line of ['TIER', 'ORGANIZATION', 'MOJANG', 'A_FOURTH_LINE', 'X', 'A'.repeat(32)]) assert.equal(read(line), line);
  for (const line of ['tier', 'Tier', 'A'.repeat(33), 'TIER 2', 'TIER\n', '_TIER', '<b>TIER</b>', 'TIER-2', 'T1ER', ' TIER']) {
    assert.equal(read(line), null, JSON.stringify(line));
  }
  // The older reason still reads as MOJANG when the line is not a name.
  assert.equal(signInQueueOf(busy({ queue: { ticket: TICKET, place: 1, estimatedWaitMs: 1, line: 'mojang!' }, reason: 'mojang' })).line, 'MOJANG');
});

test('review: the clock and the sleep are not options of the published function', async () => {
  const { readFileSync } = await import('node:fs');
  const types = readFileSync(new URL('../../dist/sign-in-line.d.ts', import.meta.url), 'utf8');
  const options = types.slice(types.indexOf('export interface SignInLineOptions'), types.indexOf('export interface SignInLineSeams'));
  assert.match(options, /onPlace\?/);
  assert.match(options, /void \| Promise<void>/);
  assert.doesNotMatch(options, /\bsleep\?|\bnow\?|\brandom\?|\btimer\?/);
  assert.equal(sdk.waitInSignInLineWith, undefined, 'the form that takes them is not exported from the package');
  assert.equal(sdk.isQueueTicket, undefined, 'and neither is the ticket check');
  // Given as options, they are not used: the real clock runs.
  const run = scripted([busy({ queue: { ticket: TICKET, place: 1, estimatedWaitMs: 300 }, retryAfterMs: 210 }), 'token']);
  let asked = 0;
  const started = Date.now();
  await sdk.waitInSignInLine(run.signIn, { sleep: async () => { asked += 1; }, now: () => { asked += 1; return 0; } });
  assert.equal(asked, 0);
  assert.ok(Date.now() - started >= 200);
});
