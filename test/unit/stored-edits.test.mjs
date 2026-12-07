/**
 * Recorded voxel edits counted and removed (18.42.0, Application API v2.95.0):
 * `voxels.count` (`voxelUpdateCount`), `voxels.delete` (`deleteVoxelUpdates`) and
 * `voxels.deleteUntilComplete`, which calls `delete` again until the answer is complete.
 *
 * The wrappers pass their input through, so the checks are that what goes on the wire is what
 * the caller asked for. The one that matters most: a removal is a dry run unless the caller
 * wrote `dryRun: false`, and the SDK never writes it for them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSchema, parse, validate } from 'graphql';

const sdk = await import('../../dist/index.js');
const { createCrowdyClient, VoxelsAPI, CrowdyGraphQLError, CrowdyNetworkError } = sdk;
const generated = await import('../../dist/generated/graphql.js');

const repo = fileURLToPath(new URL('../../', import.meta.url));
const schema = buildSchema(readFileSync(`${repo}schema.gql`, 'utf8'));

const APP_TOKEN = 'a'.repeat(64);
const low = { x: '-8', y: '0', z: '-8' };
const high = { x: '7', y: '3', z: '7' };

/** A game client with an app token, and the requests it sent to the stub. */
function gameClient(respond) {
  const requests = [];
  const client = createCrowdyClient({
    httpUrl: 'https://ck.example.test',
    wsUrl: 'wss://ck.example.test',
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      const op = parse(body.query).definitions.find((d) => d.kind === 'OperationDefinition');
      const request = {
        authorization: new Headers(init.headers).get('authorization'),
        operation: op.name?.value,
        kind: op.operation,
        field: op.selectionSet.selections[0].name.value,
        variables: body.variables,
        // The body as it was sent, to see which keys the SDK wrote.
        input: body.variables.input,
      };
      requests.push(request);
      const answer = respond(request, requests.length);
      if (answer instanceof Error) throw answer;
      return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  client.setToken(APP_TOKEN);
  return { client, requests };
}

test('count sends the selection as it was given and returns edits and chunks', async (t) => {
  const { client, requests } = gameClient(() => ({ data: { voxelUpdateCount: { edits: '1475173', chunks: 9121 } } }));
  t.after(() => client.close());

  assert.deepEqual(await client.voxels.count({ appId: '7' }), { edits: '1475173', chunks: 9121 });
  assert.equal(requests[0].operation, 'VoxelUpdateCount');
  assert.equal(requests[0].kind, 'query');
  assert.equal(requests[0].field, 'voxelUpdateCount');
  assert.equal(requests[0].authorization, `Bearer ${APP_TOKEN}`);
  assert.deepEqual(requests[0].input, { appId: '7' });

  const window = { from: '2026-11-30T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
  await client.voxels.count({ appId: '7', lowChunk: low, highChunk: high });
  await client.voxels.count({ appId: '7', ...window });
  await client.voxels.count({ appId: '7', lowChunk: low, highChunk: high, ...window });
  assert.deepEqual(requests[1].input, { appId: '7', lowChunk: low, highChunk: high });
  assert.deepEqual(requests[2].input, { appId: '7', ...window });
  assert.deepEqual(requests[3].input, { appId: '7', lowChunk: low, highChunk: high, ...window });
});

test('delete passes dryRun exactly as it was given, and writes none of its own', async (t) => {
  const { client, requests } = gameClient((request) => ({
    data: {
      deleteVoxelUpdates: {
        // The Application API's default is a dry run.
        dryRun: request.input.dryRun !== false,
        edits: '120',
        chunks: 4,
        complete: true,
      },
    },
  }));
  t.after(() => client.close());

  // No dryRun given: none is sent, so the API's default (a dry run) applies.
  const preview = await client.voxels.delete({ appId: '7', lowChunk: low, highChunk: high });
  assert.deepEqual(preview, { dryRun: true, edits: '120', chunks: 4, complete: true });
  assert.equal(requests[0].operation, 'DeleteVoxelUpdates');
  assert.equal(requests[0].kind, 'mutation');
  assert.equal(requests[0].field, 'deleteVoxelUpdates');
  assert.equal(requests[0].authorization, `Bearer ${APP_TOKEN}`);
  assert.deepEqual(requests[0].input, { appId: '7', lowChunk: low, highChunk: high });
  assert.equal('dryRun' in requests[0].input, false, 'the SDK wrote no dryRun');

  // dryRun: true is sent as true.
  await client.voxels.delete({ appId: '7', everything: true, dryRun: true });
  assert.deepEqual(requests[1].input, { appId: '7', everything: true, dryRun: true });

  // Only the caller's own dryRun: false removes.
  const removed = await client.voxels.delete({ appId: '7', everything: true, dryRun: false });
  assert.equal(removed.dryRun, false);
  assert.deepEqual(requests[2].input, { appId: '7', everything: true, dryRun: false });

  // A window, and no `everything` written for the caller.
  await client.voxels.delete({ appId: '7', from: '2026-11-30T00:00:00.000Z', dryRun: false });
  assert.deepEqual(requests[3].input, { appId: '7', from: '2026-11-30T00:00:00.000Z', dryRun: false });
});

test('the schema makes a removal a dry run by default, and both documents are valid against it', () => {
  assert.deepEqual(validate(schema, generated.VoxelUpdateCountDocument), []);
  assert.deepEqual(validate(schema, generated.DeleteVoxelUpdatesDocument), []);

  const input = schema.getType('DeleteVoxelUpdatesInput').getFields();
  assert.deepEqual(Object.keys(input).sort(), ['appId', 'dryRun', 'everything', 'from', 'highChunk', 'lowChunk', 'to']);
  assert.equal(String(input.dryRun.type), 'Boolean!');
  assert.equal(input.dryRun.defaultValue, true);
  assert.equal(String(input.everything.type), 'Boolean');
  assert.deepEqual(
    Object.keys(schema.getType('VoxelUpdateSelectionInput').getFields()).sort(),
    ['appId', 'from', 'highChunk', 'lowChunk', 'to'],
  );

  const selected = (document) =>
    document.definitions
      .find((d) => d.kind === 'OperationDefinition')
      .selectionSet.selections[0].selectionSet.selections.map((s) => s.name.value);
  // 18.44.0: the count also answers how recent the newest edit is (Application API v2.97.0).
  assert.deepEqual(selected(generated.VoxelUpdateCountDocument), ['edits', 'chunks', 'newestCreatedAt']);
  assert.deepEqual(selected(generated.DeleteVoxelUpdatesDocument), ['dryRun', 'edits', 'chunks', 'complete']);
  assert.equal(String(schema.getType('VoxelUpdateCount').getFields().edits.type), 'BigInt!');
  assert.equal(String(schema.getType('DeleteVoxelUpdatesResult').getFields().edits.type), 'BigInt!');
});

test('a refused removal is the API\u2019s error, and no selection is refused by the API, not guessed here', async (t) => {
  const { client, requests } = gameClient(() => ({
    errors: [
      {
        message:
          'Say which edits: a box of chunks (lowChunk and highChunk), a time window (from, to), or everything: true for every edit of the app.',
        extensions: { code: 'BAD_USER_INPUT' },
      },
    ],
    data: null,
  }));
  t.after(() => client.close());
  const error = await client.voxels.delete({ appId: '7', dryRun: false }).catch((e) => e);
  assert.ok(error instanceof CrowdyGraphQLError);
  assert.equal(error.code, 'BAD_USER_INPUT');
  // The input went as given: the SDK added no `everything` to make it pass.
  assert.deepEqual(requests[0].input, { appId: '7', dryRun: false });
  assert.equal(requests.length, 1);
});

test('a removal that got no answer is not sent again: only the caller repeats it', async (t) => {
  const { client, requests } = gameClient(() => new TypeError('fetch failed'));
  t.after(() => client.close());
  const error = await client.voxels.delete({ appId: '7', everything: true, dryRun: false }).catch((e) => e);
  assert.ok(error instanceof CrowdyNetworkError);
  assert.equal(requests.length, 1);
});

/** A VoxelsAPI over a scripted list of `deleteVoxelUpdates` answers. */
function scripted(answers) {
  const inputs = [];
  const voxels = new VoxelsAPI({
    request: async (_document, variables) => {
      inputs.push(variables.input);
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return { deleteVoxelUpdates: next };
    },
  });
  return { voxels, inputs };
}

test('deleteUntilComplete sends the same input until complete and sums the edits as BigInt', async () => {
  const input = { appId: '7', everything: true, dryRun: false };
  const { voxels, inputs } = scripted([
    // Past what a double holds exactly: the sum is made as BigInt.
    { dryRun: false, edits: '9007199254740993', chunks: 1200, complete: false },
    { dryRun: false, edits: '9007199254740993', chunks: 900, complete: false },
    { dryRun: false, edits: '14', chunks: 3, complete: true },
  ]);
  const done = await voxels.deleteUntilComplete(input);
  assert.deepEqual(done, { dryRun: false, edits: '18014398509482000', chunks: 2103, calls: 3, complete: true });
  assert.equal(inputs.length, 3);
  for (const sent of inputs) assert.deepEqual(sent, input);
});

test('deleteUntilComplete sends what it was given at the start, whatever the caller changes meanwhile', async () => {
  // A preview that takes several calls (a dry run completes in one today; the loop must not
  // depend on that). The caller flips its own object to a removal while the calls run.
  const input = { appId: '7', lowChunk: { ...low }, highChunk: { ...high }, dryRun: true };
  const inputs = [];
  const voxels = new VoxelsAPI({
    request: async (_document, variables) => {
      inputs.push(JSON.parse(JSON.stringify(variables.input)));
      // After the first call the caller's object says something else entirely.
      input.dryRun = false;
      input.everything = true;
      input.lowChunk.x = '-9999';
      delete input.highChunk;
      return { deleteVoxelUpdates: { dryRun: true, edits: '10', chunks: 1, complete: inputs.length === 3 } };
    },
  });
  const done = await voxels.deleteUntilComplete(input);
  assert.equal(done.calls, 3);
  assert.equal(done.dryRun, true);
  for (const sent of inputs) {
    assert.deepEqual(sent, { appId: '7', lowChunk: low, highChunk: high, dryRun: true }, 'every call is the preview that was asked for');
  }
});

test('deleteUntilComplete stops at maxCalls and says the removal is not complete', async () => {
  assert.equal(sdk.VOXEL_UPDATES_DELETE_MAX_CALLS, 40);
  const input = { appId: '7', lowChunk: low, highChunk: high, dryRun: false };
  const left = () => ({ dryRun: false, edits: '5000', chunks: 10, complete: false });

  const two = scripted([left(), left(), left()]);
  assert.deepEqual(await two.voxels.deleteUntilComplete(input, { maxCalls: 2 }), {
    dryRun: false,
    edits: '10000',
    chunks: 20,
    calls: 2,
    complete: false,
  });
  assert.equal(two.inputs.length, 2);

  // The default: 40 calls and no more.
  const many = scripted(Array.from({ length: 60 }, left));
  const stopped = await many.voxels.deleteUntilComplete(input);
  assert.equal(stopped.calls, 40);
  assert.equal(stopped.edits, '200000');
  assert.equal(stopped.complete, false);
  assert.equal(many.inputs.length, 40);
});

test('deleteUntilComplete is a dry run too unless the input says dryRun: false, and a dry run is one call', async () => {
  const { voxels, inputs } = scripted([{ dryRun: true, edits: '1475173', chunks: 9121, complete: true }]);
  const preview = await voxels.deleteUntilComplete({ appId: '7', everything: true });
  assert.deepEqual(preview, { dryRun: true, edits: '1475173', chunks: 9121, calls: 1, complete: true });
  assert.deepEqual(inputs, [{ appId: '7', everything: true }]);
  assert.equal('dryRun' in inputs[0], false, 'the helper wrote no dryRun');
});

test('deleteUntilComplete refuses a maxCalls that is not a whole number of 1 or more, before any request', async () => {
  const { voxels, inputs } = scripted([]);
  for (const maxCalls of [0, -1, 1.5, Number.NaN, Infinity, '3']) {
    await assert.rejects(
      voxels.deleteUntilComplete({ appId: '7', everything: true, dryRun: false }, { maxCalls }),
      (error) => error instanceof RangeError && /maxCalls that is a whole number of 1 or more/.test(error.message),
      String(maxCalls),
    );
  }
  assert.equal(inputs.length, 0);
});

test('deleteUntilComplete throws the error of a call that fails, and the earlier calls stay made', async () => {
  const refused = new CrowdyGraphQLError([{ message: 'no', extensions: { code: 'FORBIDDEN' } }]);
  const { voxels, inputs } = scripted([{ dryRun: false, edits: '5000', chunks: 10, complete: false }, refused]);
  await assert.rejects(voxels.deleteUntilComplete({ appId: '7', everything: true, dryRun: false }), (error) => error === refused);
  assert.equal(inputs.length, 2);
});
