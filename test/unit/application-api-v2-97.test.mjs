/**
 * What 18.44.0 wraps of Application API v2.97.0:
 *
 * - `fleetSessions.playerChanges` (`playerChanges`) and `fleetSessions.readPlayer`, the
 *   reads of one player as ONE request sent with that player's token;
 * - stored edits: `voxels.listByDistance` answers `completeThrough` and still works against
 *   an Application API that has no such field; `voxels.count` answers `newestCreatedAt`; a
 *   voxel write refused `PLATFORM_BUSY` is read by `platformBusyOf`;
 * - calls by operation: `usage.orgTokenOperations`, and `usage.appGraphqlOperations` with
 *   `to` and each row's `calls`;
 * - hubs that cannot start: `exec.instances` with its filter and new fields, and
 *   `exec.status().heldBack`.
 *
 * A stub `fetch` stands in for the API, so each case reads the request the SDK really sends
 * (document, variables, bearer) and counts the HTTP requests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildASTSchema, buildSchema, parse, print, validate, visit } from 'graphql';

const sdk = await import('../../dist/index.js');
const { createCrowdyClient, CrowdyError, CrowdyGraphQLError, CrowdyHttpError } = sdk;
const generated = await import('../../dist/generated/graphql.js');
const floor = await import('../../dist/schema-floor.js');

const repo = fileURLToPath(new URL('../../', import.meta.url));
const schema = buildSchema(readFileSync(`${repo}schema.gql`, 'utf8'));

const ORG_TOKEN = `cko_${'k'.repeat(64)}`;
const ADMIN_SESSION = 's'.repeat(64);
const PLAYER_TOKEN = 'p'.repeat(64);
const APP_TOKEN = 'a'.repeat(64);

/** A client holding `token`, and every HTTP request it sent to the stub. */
function stubbed(token, respond) {
  const requests = [];
  const client = createCrowdyClient({
    httpUrl: 'https://ck.example.test',
    wsUrl: 'wss://ck.example.test',
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      const op = parse(body.query).definitions.find((d) => d.kind === 'OperationDefinition');
      const request = {
        url: String(url),
        authorization: new Headers(init.headers).get('authorization'),
        operation: op.name?.value,
        kind: op.operation,
        fields: op.selectionSet.selections.map((s) => s.name.value),
        field: op.selectionSet.selections[0].name.value,
        variables: body.variables,
        query: body.query,
        redirect: init.redirect,
      };
      requests.push(request);
      const answer = respond(request, requests.length);
      if (answer instanceof Response) return answer;
      return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  client.setToken(token);
  return { client, requests };
}

const selected = (document, under) => {
  const root = document.definitions.find((d) => d.kind === 'OperationDefinition').selectionSet.selections;
  const field = under ? root.find((s) => s.name.value === under) : root[0];
  return field.selectionSet.selections.map((s) => s.name.value);
};

// ---- playerChanges ----------------------------------------------------------------------

const CHANGES = {
  asOf: '2026-12-02T20:00:30.000Z',
  players: [
    { userId: '77', groupsChangedAt: '2026-12-02T20:00:41.120Z', contactsChangedAt: null, commChangedAt: null, appStateChangedAt: '2026-12-02T19:58:00.004Z' },
    { userId: '78', groupsChangedAt: null, contactsChangedAt: '2026-12-02T20:00:55.000Z', commChangedAt: '2026-12-02T20:00:55.000Z', appStateChangedAt: null },
  ],
};

test('playerChanges asks for the players a server carries, with the org token, and returns the times', async (t) => {
  const { client, requests } = stubbed(ORG_TOKEN, () => ({ data: { playerChanges: CHANGES } }));
  t.after(() => client.close());

  // The first call of a server: no `since`, every named player that has a time.
  assert.deepEqual(await client.fleetSessions.playerChanges({ appId: '7', userIds: ['77', '78', '79'] }), CHANGES);
  assert.equal(requests[0].operation, 'PlayerChanges');
  assert.equal(requests[0].kind, 'query');
  assert.equal(requests[0].field, 'playerChanges');
  assert.equal(requests[0].authorization, `Bearer ${ORG_TOKEN}`);
  assert.deepEqual(requests[0].variables, { appId: '7', userIds: ['77', '78', '79'] });
  assert.equal('since' in requests[0].variables, false, 'no since is written for the caller');

  // From then on: the last answer's asOf.
  await client.fleetSessions.playerChanges({ appId: '7', userIds: ['77'], since: CHANGES.asOf });
  assert.deepEqual(requests[1].variables, { appId: '7', userIds: ['77'], since: CHANGES.asOf });
  // `since: null` is no since.
  await client.fleetSessions.playerChanges({ appId: '7', userIds: [], since: null });
  assert.deepEqual(requests[2].variables, { appId: '7', userIds: [] });
  // The ids are sent as a copy: changing the caller's array changes no request.
  const ids = ['77'];
  const pending = client.fleetSessions.playerChanges({ appId: '7', userIds: ids });
  ids.push('99');
  await pending;
  assert.deepEqual(requests[3].variables.userIds, ['77']);

  // The document is valid against v2.97.0's schema and selects every time of a player.
  assert.deepEqual(validate(schema, generated.PlayerChangesDocument), []);
  assert.deepEqual(selected(generated.PlayerChangesDocument), ['asOf', 'players']);
  assert.deepEqual(
    generated.PlayerChangesDocument.definitions[0].selectionSet.selections[0].selectionSet.selections[1].selectionSet.selections.map((s) => s.name.value).sort(),
    Object.keys(schema.getType('PlayerChange').getFields()).sort(),
  );
  assert.equal(client.admin.fleetSessions.playerChanges, client.fleetSessions.playerChanges);
});

test('playerChanges refuses more than 1,000 ids before any request, naming the count and no id', async (t) => {
  const { client, requests } = stubbed(ORG_TOKEN, () => ({ data: { playerChanges: CHANGES } }));
  t.after(() => client.close());
  assert.equal(sdk.PLAYER_CHANGES_MAX_USER_IDS, 1000);
  const ids = Array.from({ length: 1001 }, (_, i) => String(9_000_000_000_000 + i));
  const error = await client.fleetSessions.playerChanges({ appId: '7', userIds: ids }).catch((e) => e);
  assert.ok(error instanceof RangeError);
  assert.match(error.message, /at most 1000 players a call, and was given 1001/);
  assert.equal(/9000000000/.test(error.message), false, 'no id is in the message');
  assert.equal(requests.length, 0);
  // Exactly 1,000 goes.
  await client.fleetSessions.playerChanges({ appId: '7', userIds: ids.slice(0, 1000) });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].variables.userIds.length, 1000);
});

test('playerChanges takes an org token on a server or an admin\u2019s session, also in a page', async (t) => {
  const { client, requests } = stubbed(ORG_TOKEN, () => ({ data: { playerChanges: CHANGES } }));
  t.after(() => client.close());
  globalThis.window = globalThis;
  globalThis.document = {};
  t.after(() => {
    delete globalThis.window;
    delete globalThis.document;
  });
  // An org token in a page: refused before any request.
  const refused = await client.fleetSessions.playerChanges({ appId: '7', userIds: ['77'] }).catch((e) => e);
  assert.ok(refused instanceof CrowdyError);
  assert.match(refused.message, /^fleetSessions\.playerChanges takes your organization's org token/);
  assert.equal(requests.length, 0, 'the org token was put on no request');
  // An admin's session is what a page holds.
  client.setToken(ADMIN_SESSION);
  assert.deepEqual(await client.fleetSessions.playerChanges({ appId: '7', userIds: ['77'] }), CHANGES);
  assert.equal(requests[0].authorization, `Bearer ${ADMIN_SESSION}`);
});

test('playerChanges passes the API\u2019s refusals through, and is not sent again', async (t) => {
  for (const code of ['FORBIDDEN', 'SCOPE_MISSING', 'BAD_USER_INPUT']) {
    const { client, requests } = stubbed(ORG_TOKEN, () => ({ errors: [{ message: 'refused', extensions: { code } }], data: null }));
    t.after(() => client.close());
    const error = await client.fleetSessions.playerChanges({ appId: '7', userIds: ['77'] }).catch((e) => e);
    assert.ok(error instanceof CrowdyGraphQLError, code);
    assert.equal(error.code, code);
    assert.equal(requests.length, 1);
  }
});

// ---- readPlayer: the reads of one player, as one request with that player's token ----------

const GROUP = (id, type, name) => ({
  group: { groupId: id, appId: '7', groupType: type, name, description: null, ownerUserId: '77', membershipPolicy: 'open', status: 'active', defaultRoleId: null, createdAt: '2026-11-01T00:00:00.000Z' },
  roles: [{ groupRoleId: '1', roleName: 'member', rank: 0, isSystem: true, permissions: ['send_messages'] }],
  permissions: ['send_messages'],
  joinedAt: '2026-11-02T00:00:00.000Z',
});
const PLAYER_DATA = {
  myTeams: [GROUP('11', 'team', 'staff')],
  myChannels: [GROUP('21', 'channel', 'party')],
  myContacts: [],
  myBlocks: [{ userId: '90', createdAt: '2026-11-30T00:00:00.000Z' }],
  myCommSettings: null,
  userAppState: { userId: '77', appId: '7', state: 'AQID', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-12-02T19:58:00.004Z' },
};
/** What a GraphQL server answers the document: only the fields its variables include. */
const answerRead = (request) => {
  const v = request.variables;
  const data = {};
  if (v.groups) Object.assign(data, { myTeams: PLAYER_DATA.myTeams, myChannels: PLAYER_DATA.myChannels });
  if (v.contacts) Object.assign(data, { myContacts: PLAYER_DATA.myContacts, myBlocks: PLAYER_DATA.myBlocks });
  if (v.comm) data.myCommSettings = { appId: '7' };
  if (v.appState) data.userAppState = PLAYER_DATA.userAppState;
  return { data };
};

test('readPlayer sends the four reads as ONE HTTP request, with the player\u2019s token', async (t) => {
  const { client, requests } = stubbed(ORG_TOKEN, answerRead);
  t.after(() => client.close());

  const read = await client.fleetSessions.readPlayer({ appId: '7', token: PLAYER_TOKEN });
  assert.equal(requests.length, 1, 'one HTTP request');
  assert.equal(requests[0].kind, 'query');
  assert.equal(requests[0].operation, 'FleetPlayerRead');
  // One query whose root fields are the reads themselves.
  assert.deepEqual(requests[0].fields, ['myTeams', 'myChannels', 'myContacts', 'myBlocks', 'myCommSettings', 'userAppState']);
  assert.deepEqual(requests[0].variables, { appId: '7', groups: true, contacts: true, comm: false, appState: true });
  // The player's token, and not the org token the client holds.
  assert.equal(requests[0].authorization, `Bearer ${PLAYER_TOKEN}`);
  assert.deepEqual(read, {
    teams: PLAYER_DATA.myTeams,
    channels: PLAYER_DATA.myChannels,
    contacts: [],
    blocks: PLAYER_DATA.myBlocks,
    appState: PLAYER_DATA.userAppState,
  });
  assert.equal('commSettings' in read, false, 'the communication settings are read only on request');

  // The client's own bearer is untouched: its next call carries the org token again.
  assert.equal(client.graphql.bearer(), ORG_TOKEN);
  await client.fleetSessions.playerChanges({ appId: '7', userIds: ['77'] }).catch(() => undefined);
  assert.equal(requests[1].authorization, `Bearer ${ORG_TOKEN}`);
  assert.equal(requests.length, 2);
});

test('readPlayer reads only what it is told to, and takes a notice\u2019s `what` as it is', async (t) => {
  const { client, requests } = stubbed(ORG_TOKEN, answerRead);
  t.after(() => client.close());

  // A playerChanged notice of FleetSession: { groups, contacts, comm, appState, raw }.
  const notice = { groups: false, contacts: true, comm: true, appState: false, raw: 6 };
  const read = await client.fleetSessions.readPlayer({ appId: '7', token: PLAYER_TOKEN, what: notice });
  assert.deepEqual(requests[0].variables, { appId: '7', groups: false, contacts: true, comm: true, appState: false });
  assert.deepEqual(Object.keys(read).sort(), ['blocks', 'commSettings', 'contacts']);
  assert.equal(requests.length, 1);

  // One thing alone, and a player with no app state.
  const state = await stubbed(ORG_TOKEN, () => ({ data: { userAppState: null } }));
  t.after(() => state.client.close());
  assert.deepEqual(await state.client.fleetSessions.readPlayer({ appId: '7', token: PLAYER_TOKEN, what: { appState: true } }), { appState: null });
  assert.deepEqual(state.requests[0].variables, { appId: '7', groups: false, contacts: false, comm: false, appState: true });

  // Only `true` reads: a truthy value that is not true reads nothing.
  await assert.rejects(client.fleetSessions.readPlayer({ appId: '7', token: PLAYER_TOKEN, what: { groups: 1 } }), RangeError);
  await assert.rejects(client.fleetSessions.readPlayer({ appId: '7', token: PLAYER_TOKEN, what: {} }), /asked to read nothing/);
  assert.equal(requests.length, 1, 'nothing was sent for a selection of nothing');

  // The document is valid against the schema, and every read is behind its own switch.
  assert.deepEqual(validate(schema, generated.FleetPlayerReadDocument), []);
  const text = print(generated.FleetPlayerReadDocument);
  for (const [field, flag] of [['myTeams', 'groups'], ['myChannels', 'groups'], ['myContacts', 'contacts'], ['myBlocks', 'contacts'], ['myCommSettings', 'comm'], ['userAppState', 'appState']]) {
    assert.match(text, new RegExp(`${field}\\(appId: \\$appId\\) @include\\(if: \\$${flag}\\)`), field);
  }
  // It selects what the single reads select, so it needs no newer API than they do.
  assert.deepEqual(selected(generated.FleetPlayerReadDocument, 'myTeams'), selected(generated.MyTeamsDocument));
  assert.deepEqual(selected(generated.FleetPlayerReadDocument, 'myChannels'), selected(generated.MyChannelsDocument));
  assert.deepEqual(selected(generated.FleetPlayerReadDocument, 'myBlocks'), selected(generated.MyBlocksDocument));
  assert.deepEqual(selected(generated.FleetPlayerReadDocument, 'userAppState'), selected(generated.UserAppStateDocument));
});

test('readPlayer refuses a token that is not one before any request, and never shows the value', async (t) => {
  const { client, requests } = stubbed(ORG_TOKEN, answerRead);
  t.after(() => client.close());
  for (const [bad, said] of [['', 'an empty string'], [null, 'null'], [undefined, 'a value of type undefined'], [12345, 'a value of type number'], [{ token: PLAYER_TOKEN }, 'a value of type object']]) {
    const error = await client.fleetSessions.readPlayer({ appId: '7', token: bad }).catch((e) => e);
    assert.ok(error instanceof RangeError, said);
    assert.ok(error.message.endsWith(`was given ${said}`), error.message);
    assert.equal(error.message.includes(PLAYER_TOKEN), false);
  }
  assert.equal(requests.length, 0, 'and above all the org token was not sent in the player\u2019s place');

  // A refusal is the API's, with the player's token in no message.
  const refusing = stubbed(ORG_TOKEN, () => ({ errors: [{ message: 'Authentication required', extensions: { code: 'UNAUTHENTICATED' } }], data: null }));
  t.after(() => refusing.client.close());
  const error = await refusing.client.fleetSessions.readPlayer({ appId: '7', token: PLAYER_TOKEN }).catch((e) => e);
  assert.equal(error.code, 'UNAUTHENTICATED');
  assert.equal(`${error.message}${error.stack}`.includes(PLAYER_TOKEN), false);
  assert.equal(refusing.requests.length, 1, 'not sent again');
});

test('a request\u2019s own bearer replaces the client\u2019s for that request alone', async (t) => {
  const { client, requests } = stubbed(ORG_TOKEN, () => ({ data: { __typename: 'Query' } }));
  t.after(() => client.close());
  await client.graphql.query('{ __typename }', {}, { bearer: PLAYER_TOKEN });
  await client.graphql.query('{ __typename }');
  assert.deepEqual(requests.map((r) => r.authorization), [`Bearer ${PLAYER_TOKEN}`, `Bearer ${ORG_TOKEN}`]);
  // A signed-out client still sends the request's own bearer.
  client.setToken(null);
  await client.graphql.query('{ __typename }', {}, { bearer: PLAYER_TOKEN });
  await client.graphql.query('{ __typename }');
  assert.deepEqual(requests.slice(2).map((r) => r.authorization), [`Bearer ${PLAYER_TOKEN}`, null]);
});

// ---- stored edits ------------------------------------------------------------------------

const PAGE = { centerCoordinate: { x: '0', y: '0', z: '0' }, limit: 1000, skip: 0, chunks: [] };
const COMPLETE = '2026-12-02T20:15:00.000Z';
const low = { x: '-8', y: '0', z: '-8' };
const high = { x: '7', y: '3', z: '7' };

/**
 * What an Application API before v2.97.0 answers a document that selects `completeThrough`:
 * HTTP 400 and this body. Measured 2026-12-02 with the Apollo Server the API pins over the
 * schema of `dev/v2.96.0` (the stack trace Apollo adds outside production is left out).
 */
const UNKNOWN_FIELD_400 = (field, type, suggestion = '') =>
  new Response(
    JSON.stringify({
      errors: [
        {
          message: `Cannot query field "${field}" on type "${type}".${suggestion}`,
          locations: [{ line: 1, column: 133 }],
          extensions: { code: 'GRAPHQL_VALIDATION_FAILED' },
        },
      ],
    }) + '\n',
    { status: 400, headers: { 'content-type': 'application/json' } },
  );

/** An Application API at v2.96.0: it refuses the new field and answers the old document. */
const olderApi = (request) =>
  request.query.includes('completeThrough')
    ? UNKNOWN_FIELD_400('completeThrough', 'VoxelUpdatesByDistanceResponse')
    : { data: { listVoxelUpdatesByDistance: PAGE } };

test('listByDistance answers completeThrough, to pass as the next since', async (t) => {
  const { client, requests } = stubbed(APP_TOKEN, () => ({ data: { listVoxelUpdatesByDistance: { ...PAGE, completeThrough: COMPLETE } } }));
  t.after(() => client.close());
  const first = await client.voxels.listByDistance({ appId: '7', lowChunk: low, highChunk: high });
  assert.equal(first.completeThrough, COMPLETE);
  assert.deepEqual(first, { ...PAGE, completeThrough: COMPLETE });
  // The reader's next read: the last completeThrough, with no margin of its own.
  await client.voxels.listByDistance({ appId: '7', lowChunk: low, highChunk: high, since: first.completeThrough });
  assert.deepEqual(requests[1].variables.input, { appId: '7', lowChunk: low, highChunk: high, since: COMPLETE });
  assert.equal(requests.length, 2, 'one request a read');
  assert.ok(requests.every((r) => r.operation === 'ListVoxelUpdatesByDistance' && r.query.includes('completeThrough')));
  assert.deepEqual(validate(schema, generated.ListVoxelUpdatesByDistanceDocument), []);
  assert.ok(selected(generated.ListVoxelUpdatesByDistanceDocument).includes('completeThrough'));
});

test('against an Application API before v2.97.0 the read still works: asked again once without the field, and remembered', async (t) => {
  const { client, requests } = stubbed(APP_TOKEN, olderApi);
  t.after(() => client.close());

  // The first read: refused for the field, asked again without it. The caller sees a page.
  const first = await client.voxels.listByDistance({ appId: '7', lowChunk: low, highChunk: high, since: '2026-12-02T20:00:00.000Z' });
  assert.deepEqual(first, { ...PAGE, completeThrough: null }, 'completeThrough is null, never absent');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].query.includes('completeThrough'), true);
  assert.equal(requests[1].query.includes('completeThrough'), false);
  // The second request is the same operation, name and input, less the one field.
  assert.equal(requests[1].operation, 'ListVoxelUpdatesByDistance');
  assert.deepEqual(requests[1].variables, requests[0].variables);
  assert.equal(requests[1].query, requests[0].query.replace(/\n\s*completeThrough/, ''));
  assert.equal(requests[1].authorization, `Bearer ${APP_TOKEN}`);

  // From then on, for this client's lifetime: one request a read, without the field.
  for (let i = 0; i < 5; i += 1) {
    const page = await client.voxels.listByDistance({ appId: '7', lowChunk: low, highChunk: high, skip: i * 1000 });
    assert.equal(page.completeThrough, null);
  }
  assert.equal(requests.length, 7);
  assert.ok(requests.slice(2).every((r) => !r.query.includes('completeThrough')));

  // The document sent to an older API is valid against the schema too, and differs by that field alone.
  const older = parse(requests[1].query);
  assert.deepEqual(validate(schema, older), []);
  assert.deepEqual(
    selected(older),
    selected(generated.ListVoxelUpdatesByDistanceDocument).filter((name) => name !== 'completeThrough'),
  );
  // The chunks' own selection is untouched.
  assert.deepEqual(
    older.definitions[0].selectionSet.selections[0].selectionSet.selections.find((s) => s.name.value === 'chunks').selectionSet.selections.map((s) => s.name.value),
    ['coordinates', 'voxels'],
  );

  // Another client starts by asking with the field: nothing is shared between clients.
  const other = stubbed(APP_TOKEN, olderApi);
  t.after(() => other.client.close());
  await other.client.voxels.listByDistance({ appId: '7', lowChunk: low, highChunk: high });
  assert.equal(other.requests[0].query.includes('completeThrough'), true);
});

test('reads that start together against an older API each fall back, and none fails', async (t) => {
  const { client, requests } = stubbed(APP_TOKEN, olderApi);
  t.after(() => client.close());
  const pages = await Promise.all(
    [0, 1, 2, 3].map((i) => client.voxels.listByDistance({ appId: '7', lowChunk: low, highChunk: high, skip: i * 1000 })),
  );
  assert.ok(pages.every((page) => page.completeThrough === null && Array.isArray(page.chunks)));
  // Each of the four was refused once at most, and answered once.
  assert.ok(requests.length >= 5 && requests.length <= 8, `${requests.length} requests`);
  assert.equal(requests.filter((r) => !r.query.includes('completeThrough')).length, 4);
  // Afterwards: one request a read.
  const before = requests.length;
  await client.voxels.listByDistance({ appId: '7', lowChunk: low, highChunk: high });
  assert.equal(requests.length, before + 1);
});

test('an API that is rolled back behind a running client is followed too', async (t) => {
  let old = false;
  const { client, requests } = stubbed(APP_TOKEN, (request) =>
    old ? olderApi(request) : { data: { listVoxelUpdatesByDistance: { ...PAGE, completeThrough: COMPLETE } } },
  );
  t.after(() => client.close());
  assert.equal((await client.voxels.listByDistance({ appId: '7', lowChunk: low, highChunk: high })).completeThrough, COMPLETE);
  old = true;
  assert.equal((await client.voxels.listByDistance({ appId: '7', lowChunk: low, highChunk: high })).completeThrough, null);
  assert.equal(requests.length, 3);
});

test('only the refusal of exactly that field is taken for an older API: anything else is the caller\u2019s, sent once', async (t) => {
  const type = 'VoxelUpdatesByDistanceResponse';
  const body = (errors) => new Response(JSON.stringify({ errors }), { status: 400, headers: { 'content-type': 'application/json' } });
  const entry = (message, code = 'GRAPHQL_VALIDATION_FAILED') => ({ message, extensions: { code } });
  const notOlder = [
    // Another field, another type, a variable, a parse error.
    ['another field', () => UNKNOWN_FIELD_400('skip', type)],
    ['the field on another type', () => UNKNOWN_FIELD_400('completeThrough', 'Chunk')],
    ['that field and something else', () => body([entry(`Cannot query field "completeThrough" on type "${type}".`), entry('Unknown argument "since" on field "Query.listVoxelUpdatesByDistance".')])],
    ['the sentence under another code', () => body([entry(`Cannot query field "completeThrough" on type "${type}".`, 'BAD_USER_INPUT')])],
    ['the sentence with no code', () => body([{ message: `Cannot query field "completeThrough" on type "${type}".` }])],
    ['the sentence inside a longer one', () => body([entry(`Refused: Cannot query field "completeThrough" on type "${type}".`)])],
    ['a 400 that is not JSON', () => new Response('Bad Request', { status: 400 })],
    ['a 400 with no errors', () => new Response('{"errors":[]}', { status: 400 })],
    ['the same body under a 500', () => new Response(JSON.stringify({ errors: [entry(`Cannot query field "completeThrough" on type "${type}".`)] }), { status: 500 })],
    ['a permission refusal', () => ({ errors: [entry('Forbidden', 'FORBIDDEN')], data: null })],
    ['a busy platform', () => ({ errors: [entry('busy', 'PLATFORM_BUSY')], data: null })],
  ];
  for (const [what, respond] of notOlder) {
    const { client, requests } = stubbed(APP_TOKEN, respond);
    t.after(() => client.close());
    const error = await client.voxels.listByDistance({ appId: '7', lowChunk: low, highChunk: high }).catch((e) => e);
    assert.ok(error instanceof CrowdyHttpError || error instanceof CrowdyGraphQLError, what);
    assert.equal(requests.length, 1, `${what}: not sent again`);
    // And nothing was remembered: the next read asks with the field again.
    await client.voxels.listByDistance({ appId: '7', lowChunk: low, highChunk: high }).catch(() => undefined);
    assert.equal(requests[1].query.includes('completeThrough'), true, what);
  }

  // What is taken for it: the exact sentence, with or without graphql's suggestion, in a
  // 400's body or as GraphQL errors of a 200.
  const sentence = `Cannot query field "completeThrough" on type "${type}".`;
  assert.equal(floor.refusedOnlyForUnknownField(new CrowdyHttpError(400, JSON.stringify({ errors: [entry(sentence)] })), type, 'completeThrough'), true);
  assert.equal(floor.refusedOnlyForUnknownField(new CrowdyHttpError(400, JSON.stringify({ errors: [entry(`${sentence} Did you mean "completed"?`)] })), type, 'completeThrough'), true);
  assert.equal(floor.refusedOnlyForUnknownField(new CrowdyGraphQLError([entry(sentence)]), type, 'completeThrough'), true);
  assert.equal(floor.refusedOnlyForUnknownField(new CrowdyGraphQLError([entry(sentence), entry(sentence)]), type, 'completeThrough'), true);
  assert.equal(floor.refusedOnlyForUnknownField(new Error(sentence), type, 'completeThrough'), false);
  assert.equal(floor.refusedOnlyForUnknownField(null, type, 'completeThrough'), false);
});

test('the World Stores catch-up read goes through the same call, so it works against an older API', async (t) => {
  const { client, requests } = stubbed(APP_TOKEN, olderApi);
  t.after(() => client.close());
  // What `ChunkStore.catchUp` calls: `voxels.listByDistance` of the client it was given.
  const viaStore = client.voxels;
  const page = await viaStore.listByDistance({ appId: '7', lowChunk: low, highChunk: high, since: COMPLETE, limit: 1000, skip: 0 });
  assert.deepEqual(page.chunks, []);
  assert.equal(page.limit, 1000);
  assert.equal(requests.length, 2);
});

test('count answers newestCreatedAt beside edits and chunks', async (t) => {
  const answer = { edits: '1475173', chunks: 9121, newestCreatedAt: '2026-12-02T19:59:58.512Z' };
  const { client, requests } = stubbed(APP_TOKEN, () => ({ data: { voxelUpdateCount: answer } }));
  t.after(() => client.close());
  assert.deepEqual(await client.voxels.count({ appId: '7' }), answer);
  assert.match(requests[0].query, /newestCreatedAt/);
  // No edit matches: null.
  const none = stubbed(APP_TOKEN, () => ({ data: { voxelUpdateCount: { edits: '0', chunks: 0, newestCreatedAt: null } } }));
  t.after(() => none.client.close());
  assert.equal((await none.client.voxels.count({ appId: '7', lowChunk: low, highChunk: high })).newestCreatedAt, null);
  // The count is a developer's tool: against an older API it is refused, and not asked again.
  const older = stubbed(APP_TOKEN, () => UNKNOWN_FIELD_400('newestCreatedAt', 'VoxelUpdateCount'));
  t.after(() => older.client.close());
  const error = await older.client.voxels.count({ appId: '7' }).catch((e) => e);
  assert.ok(error instanceof CrowdyHttpError);
  assert.equal(error.status, 400);
  assert.match(error.body, /Cannot query field \\"newestCreatedAt\\"/);
  assert.equal(older.requests.length, 1);
});

test('a voxel write refused PLATFORM_BUSY is read by platformBusyOf: nothing was written, and the SDK does not send it again', async (t) => {
  // As Application API v2.97.0 answers a write it could not record within 5 seconds.
  const busy = (what) => ({
    errors: [
      {
        message: `${what} could not be recorded within 5000 ms, so nothing was written. Send it again.`,
        path: ['updateVoxel'],
        extensions: { code: 'PLATFORM_BUSY', httpStatus: 503, retryAfterMs: 1200 },
      },
    ],
    data: null,
  });
  const voxel = { appId: '7', coordinates: { x: '1', y: '2', z: '3' }, location: { x: 1, y: 2, z: 3 }, voxelType: 4 };
  const calls = [
    ['voxels.update', (c) => c.voxels.update(voxel), 'The voxel edit'],
    ['chunks.update', (c) => c.chunks.update({ appId: '7', coordinates: { x: '1', y: '2', z: '3' } }), 'The chunk write'],
    ['voxels.rollback', (c) => c.voxels.rollback({ appId: '7', userId: '77', from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z', dryRun: false }), 'The rollback'],
  ];
  for (const [name, call, what] of calls) {
    const { client, requests } = stubbed(APP_TOKEN, () => busy(what));
    t.after(() => client.close());
    const error = await call(client).catch((e) => e);
    assert.ok(error instanceof CrowdyGraphQLError, name);
    assert.equal(error.code, 'PLATFORM_BUSY', name);
    assert.deepEqual(sdk.platformBusyOf(error), { retryAfterMs: 1200 }, name);
    assert.equal(sdk.retryWaitMs(sdk.platformBusyOf(error).retryAfterMs), 1200, name);
    assert.equal(requests.length, 1, `${name}: a write is sent once; the caller sends it again`);
  }
});

// ---- calls by operation ---------------------------------------------------------------------

test('orgTokenOperations sends the window and its narrowing, and returns the rows', async (t) => {
  const answer = {
    from: '2026-12-02T19:00:00.000Z',
    to: '2026-12-02T20:00:00.000Z',
    rows: [
      { operationName: 'mintManagedPlayerToken', minute: null, calls: '1946', errors: '12' },
      { operationName: 'refreshFleetSession', minute: null, calls: '4', errors: '0' },
    ],
    truncated: false,
  };
  const { client, requests } = stubbed(ADMIN_SESSION, () => ({ data: { orgTokenOperations: answer } }));
  t.after(() => client.close());

  assert.deepEqual(await client.usage.orgTokenOperations('3', { from: '1h' }), answer);
  assert.equal(requests[0].operation, 'OrgTokenOperations');
  assert.equal(requests[0].field, 'orgTokenOperations');
  assert.equal(requests[0].authorization, `Bearer ${ADMIN_SESSION}`);
  assert.deepEqual(requests[0].variables, { orgId: '3', from: '1h' }, 'nothing is written that the caller did not give');

  const all = { from: '2026-12-02T19:00:00.000Z', to: '2026-12-02T20:00:00.000Z', orgTokenId: '31', appId: '7', perMinute: true };
  await client.usage.orgTokenOperations('3', all);
  assert.deepEqual(requests[1].variables, { orgId: '3', ...all });
  await client.usage.orgTokenOperations('3', { from: '15m', to: null, orgTokenId: null, appId: null, perMinute: false });
  assert.deepEqual(requests[2].variables, { orgId: '3', from: '15m', perMinute: false });

  assert.deepEqual(validate(schema, generated.OrgTokenOperationsDocument), []);
  assert.deepEqual(selected(generated.OrgTokenOperationsDocument), ['from', 'to', 'rows', 'truncated']);
  assert.deepEqual(
    generated.OrgTokenOperationsDocument.definitions[0].selectionSet.selections[0].selectionSet.selections[2].selectionSet.selections.map((s) => s.name.value).sort(),
    Object.keys(schema.getType('OrgTokenOperationRow').getFields()).sort(),
  );
  assert.equal(client.admin.usage.orgTokenOperations, client.usage.orgTokenOperations);
});

test('appGraphqlOperations takes `to` and answers each row\u2019s calls', async (t) => {
  const rows = [{ operationName: 'MyTeams', totalOps: '688', calls: '344', sendBytes: '9001', recvBytes: '120' }];
  const { client, requests } = stubbed(ADMIN_SESSION, () => ({ data: { appGraphqlOperations: rows } }));
  t.after(() => client.close());
  // As before: four arguments, and no `to` written.
  assert.deepEqual(await client.usage.appGraphqlOperations('3', '7', '1h', 50), rows);
  assert.deepEqual(requests[0].variables, { orgId: '3', appId: '7', since: '1h', limit: 50 });
  await client.usage.appGraphqlOperations('3', '7', '1h');
  assert.deepEqual(requests[1].variables, { orgId: '3', appId: '7', since: '1h' });
  // With an end.
  await client.usage.appGraphqlOperations('3', '7', '2026-12-02T19:00:00.000Z', 100, '2026-12-02T20:00:00.000Z');
  assert.deepEqual(requests[2].variables, { orgId: '3', appId: '7', since: '2026-12-02T19:00:00.000Z', limit: 100, to: '2026-12-02T20:00:00.000Z' });
  // `calls` is the number of calls; totalOps counts each call twice.
  assert.equal(BigInt(rows[0].totalOps), 2n * BigInt(rows[0].calls));
  assert.deepEqual(selected(generated.AppGraphqlOperationsDocument), ['operationName', 'totalOps', 'calls', 'sendBytes', 'recvBytes']);
  assert.deepEqual(validate(schema, generated.AppGraphqlOperationsDocument), []);
});

// ---- hubs that cannot start --------------------------------------------------------------------

const REASON =
  'START_FAILED: app 7, type `names`, key "index": wasm trap: all fuel consumed by WebAssembly; start failures in a row: 6; the next start is tried in 160 s';
const HELD = {
  instanceId: 'i-names-index',
  nodeType: 'names',
  key: 'index',
  kind: 'hub',
  phase: 'stopped',
  host: null,
  epoch: 41,
  sinceMs: 5_400_000,
  heldBack: REASON,
  heldBackSince: '2026-12-01T06:00:00.000Z',
  startFailures: 6,
  nextStartAt: '2026-12-02T20:02:40.000Z',
  erasuresWaiting: 149,
  lastStartFuel: 152509056,
  lastStartFuelLimit: 152509056,
  lastSnapshotFuel: 41000000,
  lastSnapshotBytes: 400001,
  fuelPerCall: 50000000,
  orphaned: false,
};

test('instances lists what is held back, one node type or one instance, with what a start and a snapshot used', async (t) => {
  const { client, requests } = stubbed(ADMIN_SESSION, () => ({ data: { execInstances: [HELD] } }));
  t.after(() => client.close());

  // As before: every instance, and no filter written.
  assert.deepEqual(await client.exec.instances('7'), [HELD]);
  assert.equal(requests[0].operation, 'ExecInstances');
  assert.deepEqual(requests[0].variables, { appId: '7' });
  // Only what is wrong.
  await client.exec.instances('7', { heldBack: true });
  assert.deepEqual(requests[1].variables, { appId: '7', heldBack: true });
  // Only what is not, one type, one instance; the root hub's key is the empty string.
  await client.exec.instances('7', { heldBack: false, nodeType: 'names', key: 'index' });
  assert.deepEqual(requests[2].variables, { appId: '7', heldBack: false, nodeType: 'names', key: 'index' });
  await client.exec.instances('7', { nodeType: 'world', key: '' });
  assert.deepEqual(requests[3].variables, { appId: '7', nodeType: 'world', key: '' });
  await client.exec.instances('7', { heldBack: null, nodeType: null, key: null });
  assert.deepEqual(requests[4].variables, { appId: '7' });

  // Every field of an instance is selected, and the document is valid.
  assert.deepEqual(validate(schema, generated.ExecInstancesDocument), []);
  assert.deepEqual(selected(generated.ExecInstancesDocument).sort(), Object.keys(schema.getType('ExecInstance').getFields()).sort());
  // A manager before ck-exec 0.28 answers the new fields null: the row is still a row.
  const older = stubbed(ADMIN_SESSION, () => ({
    data: { execInstances: [{ ...HELD, heldBack: null, heldBackSince: null, startFailures: null, nextStartAt: null, erasuresWaiting: null, lastStartFuel: null, lastStartFuelLimit: null, lastSnapshotFuel: null, lastSnapshotBytes: null, fuelPerCall: null }] },
  }));
  t.after(() => older.client.close());
  const [row] = await older.client.exec.instances('7', { heldBack: false });
  assert.equal(row.startFailures, null);
  assert.equal(row.instanceId, 'i-names-index');
});

test('status says how many instances are held back, with the first few; the changes that answer a status do not ask', async (t) => {
  const status = {
    activeVersion: 12,
    disabled: false,
    disabledTypes: [],
    budgetPaused: false,
    budgetPauseReason: null,
    maxInstances: 16,
    maxReservedMb: 1024,
    instanceLimit: 16,
    instances: 4,
    reservedMb: 256,
    orgMaxInstances: 16,
    orgMaxReservedMb: 1024,
    orgInstances: 4,
    orgReservedMb: 256,
  };
  const heldBack = {
    count: 1,
    erasuresWaiting: 149,
    instances: [{ instanceId: 'i-names-index', nodeType: 'names', key: 'index', reason: REASON, since: '2026-12-01T06:00:00.000Z', startFailures: 6, nextStartAt: '2026-12-02T20:02:40.000Z' }],
  };
  const { client, requests } = stubbed(ADMIN_SESSION, (request) =>
    request.field === 'execAppStatus' ? { data: { execAppStatus: { ...status, heldBack } } } : { data: { [request.field]: status } },
  );
  t.after(() => client.close());

  const read = await client.exec.status('7');
  assert.deepEqual(read, { ...status, heldBack });
  assert.equal(read.heldBack.count, 1);
  assert.ok(read.heldBack.instances[0].reason.startsWith('START_FAILED: '));
  assert.match(requests[0].query, /heldBack\s*\{\s*count\s+erasuresWaiting\s+instances/);
  assert.deepEqual(validate(schema, generated.ExecAppStatusDocument), []);

  // The kill switch and a rollback answer a status too. They select what they did, so they
  // need no newer Application API than before.
  assert.deepEqual(await client.exec.setEnabled('7', false, 'names'), status);
  assert.deepEqual(await client.exec.activateVersion('7', 11), status);
  assert.equal(requests[1].query.includes('heldBack'), false);
  assert.equal(requests[2].query.includes('heldBack'), false);

  // A manager before ck-exec 0.28: null, the manager did not say. A 0.28 one with none: a count of 0.
  const older = stubbed(ADMIN_SESSION, () => ({ data: { execAppStatus: { ...status, heldBack: null } } }));
  t.after(() => older.client.close());
  assert.equal((await older.client.exec.status('7')).heldBack, null);
});

// ---- the floor -------------------------------------------------------------------------------

/**
 * The schema of Application API v2.96.0, made from this release's by taking out what
 * v2.97.0 added. (Checked once against the schema of `dev/v2.96.0` itself, 2026-12-02: what
 * is taken out here is every object field, argument and type v2.97.0 added, and that
 * schema refuses the same seven documents.)
 */
function schemaBeforeV2_97() {
  const ADDED_FIELDS = {
    Query: ['playerChanges', 'orgTokenOperations'],
    VoxelUpdatesByDistanceResponse: ['completeThrough'],
    VoxelUpdateCount: ['newestCreatedAt'],
    GraphqlOperationUsageRow: ['calls'],
    ExecAppStatus: ['heldBack'],
    ExecInstance: [
      'heldBackSince', 'startFailures', 'nextStartAt', 'erasuresWaiting', 'lastStartFuel',
      'lastStartFuelLimit', 'lastSnapshotFuel', 'lastSnapshotBytes', 'fuelPerCall',
    ],
  };
  const ADDED_ARGUMENTS = { execInstances: ['heldBack', 'nodeType', 'key'], appGraphqlOperations: ['to'] };
  const ADDED_TYPES = ['PlayerChange', 'PlayerChanges', 'OrgTokenOperationRow', 'OrgTokenOperations', 'ExecHeldBack', 'ExecHeldBackInstance'];
  let type = null;
  const older = visit(parse(readFileSync(`${repo}schema.gql`, 'utf8')), {
    ObjectTypeDefinition: {
      enter(node) {
        if (ADDED_TYPES.includes(node.name.value)) return null;
        type = node.name.value;
        return undefined;
      },
      leave() {
        type = null;
      },
    },
    FieldDefinition(node) {
      if (ADDED_FIELDS[type]?.includes(node.name.value)) return null;
      const dropped = type === 'Query' ? ADDED_ARGUMENTS[node.name.value] : undefined;
      if (!dropped) return undefined;
      return { ...node, arguments: node.arguments.filter((a) => !dropped.includes(a.name.value)) };
    },
  });
  return buildASTSchema(older);
}

test('what needs Application API v2.97.0: exactly the documents an API at v2.96.0 refuses', () => {
  const older = schemaBeforeV2_97();
  const documents = Object.entries(generated).filter(([name, value]) => name.endsWith('Document') && value?.kind === 'Document');
  assert.ok(documents.length > 300, `${documents.length} documents`);
  // Every document of the SDK is valid against this release's schema.
  for (const [name, document] of documents) assert.deepEqual(validate(schema, document), [], name);

  const refused = documents
    .filter(([, document]) => validate(older, document).length > 0)
    .map(([name]) => name.replace(/Document$/, ''))
    .sort();
  assert.deepEqual(refused, [
    'AppGraphqlOperations', // usage.appGraphqlOperations: selects `calls`, sends `to`
    'ExecAppStatus', // exec.status: selects `heldBack`
    'ExecInstances', // exec.instances: the filter and the new fields
    'ListVoxelUpdatesByDistance', // voxels.listByDistance: has a form for an older API, below
    'OrgTokenOperations', // usage.orgTokenOperations: new
    'PlayerChanges', // fleetSessions.playerChanges: new
    'VoxelUpdateCount', // voxels.count: selects `newestCreatedAt`
  ]);

  // The one a game makes at run time: what it sends an older API is valid there, and is
  // refused for exactly the one field when sent whole.
  const whole = validate(older, generated.ListVoxelUpdatesByDistanceDocument).map((e) => e.message);
  assert.deepEqual(whole, ['Cannot query field "completeThrough" on type "VoxelUpdatesByDistanceResponse".']);
  const without = floor.withoutField(generated.ListVoxelUpdatesByDistanceDocument, 'listVoxelUpdatesByDistance', 'completeThrough');
  assert.deepEqual(validate(older, without), []);
  assert.deepEqual(validate(schema, without), []);
  // And the codec that makes it leaves the generated document as it was.
  assert.ok(print(generated.ListVoxelUpdatesByDistanceDocument).includes('completeThrough'));

  // What stays where it was: the per-player read, the summary, the changes that answer a
  // status, the voxel writes, and every token call.
  for (const name of ['FleetPlayerRead', 'AppUsageSummary', 'ExecActivateVersion', 'ExecSetEnabled', 'UpdateVoxel', 'UpdateChunk', 'OpenFleetSession', 'FleetSessions']) {
    assert.deepEqual(validate(older, generated[`${name}Document`]), [], name);
  }
});
