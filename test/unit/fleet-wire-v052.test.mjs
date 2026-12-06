/**
 * The fleet session's wire additions of realtime servers v0.52.0 (18.44.0): the two
 * capability bits, the refusal that names its player (3, in 3 or 11 bytes) and
 * FLEET_PLAYER_CHANGED (61).
 *
 * GOLDEN BYTES, FOR EVERY SDK. `fixtures/fleet-v0.52-frames.json` holds the bytes of the
 * servers' wire contract for v0.52.0; CrowdyCPP and CrowdyPy copy that file byte for byte.
 * Every case is checked twice here: against bytes built from the written layouts with
 * `node:crypto` (the builders in fleet-frames.mjs), without the code under test, and against
 * the SDK's codecs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const wire = await import('../../dist/binary-wire.js');
const fleetWire = await import('../../dist/fleet-wire.js');
const sdk = await import('../../dist/index.js');
const fleetEntry = await import('../../dist/fleet/index.js');

import {
  hex,
  fromHex,
  latin1,
  i64,
  tokenHmac,
  playerChanged,
  refusal,
  namedRefusal,
  released,
  withOwnHmac,
  bundle,
  signedBundle,
} from './fleet-frames.mjs';

const fixture = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/fleet-v0.52-frames.json', import.meta.url)), 'utf8'),
);
const IN = fixture.inputs;
const TOKEN = IN.fleetToken;
const PLAYER = BigInt(IN.playerGameTokenId);
const byName = (list) => Object.fromEntries(list.map((c) => [c.name, c]));
const REFUSALS = byName(fixture.refusals);
const NOTICES = byName(fixture.playerChanged);

const fleet = await fleetWire.createFleetSignContext(IN.fleetGameTokenId, TOKEN);
const parse = (datagram, options) => fleetWire.parseFleetDatagram(fleet, new Uint8Array(datagram), options);
const clean = { hmacFailures: 0, malformed: 0, unsigned: 0, staleControl: 0 };
const UNAUTHORIZED = { __typename: 'GenericErrorResponse', sequenceNumber: 9, errorCode: 'UNAUTHORIZED' };

/** CLIENT_CAPABILITIES (29) from the written layout: no control nonce after the flags. */
function capabilities({ flags, sequence, uuid }) {
  const head = Buffer.concat([
    Buffer.from([29]),
    i64(IN.appId),
    i64(0),
    i64(0),
    i64(0),
    Buffer.from([0, 0, 1]),
    uuid,
    Buffer.from([flags, 0, 0, 0]),
  ]);
  return Buffer.concat([head, tokenHmac(TOKEN, head), i64(IN.fleetGameTokenId), Buffer.from([sequence])]);
}

test('the fixture is the contract\u2019s: its inputs, its names and its sizes', () => {
  assert.equal(TOKEN, 'F'.repeat(64));
  assert.equal(IN.fleetGameTokenId, '7001');
  assert.equal(IN.appId, '77');
  assert.equal(PLAYER, 0x0102030405060708n);
  assert.equal(IN.playerGameTokenIdHex, '0x0102030405060708');
  assert.deepEqual(
    [...fixture.capabilities, ...fixture.refusals, ...fixture.playerChanged].map((c) => [c.name, c.bytes]),
    [
      ['capabilities_bits_4_and_5', 113],
      ['capabilities_signed_own_state_and_bits_4_and_5', 113],
      ['refusal_three_bytes', 3],
      ['refusal_named_player', 11],
      ['refusal_named_no_player', 11],
      ['refusal_three_bytes_in_signed_bundle', 38],
      ['refusal_named_player_in_signed_bundle', 46],
      ['refusal_named_no_player_in_signed_bundle', 46],
      ['player_changed', 10],
      ['player_changed_with_its_own_hmac', 42],
      ['player_changed_in_signed_bundle', 45],
    ],
  );
  for (const c of [...fixture.capabilities, ...fixture.refusals, ...fixture.playerChanged, ...fixture.rejected]) {
    assert.match(c.hex, /^([0-9a-f]{2})+$/, c.name);
    assert.equal(c.hex.length, c.bytes * 2, c.name);
  }
  // The bytes the contract prints, pinned here as well as in the file.
  assert.equal(REFUSALS.refusal_three_bytes.hex, '030907');
  assert.equal(REFUSALS.refusal_named_player.hex, '0309070807060504030201');
  assert.equal(REFUSALS.refusal_named_no_player.hex, '0309070000000000000000');
  assert.equal(
    REFUSALS.refusal_named_player_in_signed_bundle.hex,
    '1e0b00030907080706050403020165ad62e548c9bd809617a372d426b2d3bee5feb208bc21ee40ae6b8b1c1f1c9e',
  );
  assert.equal(NOTICES.player_changed.hex, '3d080706050403020103');
  assert.equal(
    NOTICES.player_changed_with_its_own_hmac.hex,
    '3d080706050403020103f4aa5dc7f24328489ab780c5783867bb6e7e87a936b52a331f4194c411b82812',
  );
  assert.equal(
    NOTICES.player_changed_in_signed_bundle.hex,
    '1e0a003d08070605040302010333bfee8c10d58b425ed533ed5a616b8a51fb329fea97b1bbc0f65cc9d35f3ce0',
  );
});

test('the numbers, bits and sizes of v0.52.0', () => {
  assert.equal(wire.WireMessageType.FLEET_PLAYER_CHANGED, 61);
  assert.equal(wire.WireMessageType.GENERIC_ERROR_MESSAGE, 3);
  assert.equal(wire.ClientCapability.FLEET_NAMED_REFUSAL, 16);
  assert.equal(wire.ClientCapability.FLEET_PLAYER_NOTICES, 32);
  // The bits before them are where they were, and the relay still advertises one for a player.
  assert.deepEqual(wire.ClientCapability, {
    BUNDLE_SIGNED: 1,
    BOUND_CONTROL: 2,
    OWN_MEDIA_ECHO: 4,
    FLEET_OWN_STATE: 8,
    FLEET_NAMED_REFUSAL: 16,
    FLEET_PLAYER_NOTICES: 32,
  });
  assert.equal(wire.SDK_CAPABILITIES, 1);
  assert.equal(fleetWire.FLEET_REFUSAL_BYTES, 3);
  assert.equal(fleetWire.FLEET_NAMED_REFUSAL_BYTES, 11);
  assert.equal(fleetWire.FLEET_PLAYER_CHANGED_BYTES, 10);
  assert.deepEqual(fleetWire.FleetPlayerChange, { GROUPS: 1, CONTACTS: 2, COMM: 4, APP_STATE: 8 });
  // In the root entry and in the fleet entry, as the other codecs are.
  for (const name of [
    'parseFleetPlayerChanged',
    'parseFleetRefusal',
    'FleetPlayerChange',
    'FLEET_REFUSAL_BYTES',
    'FLEET_NAMED_REFUSAL_BYTES',
    'FLEET_PLAYER_CHANGED_BYTES',
  ]) {
    assert.equal(sdk[name], fleetWire[name], name);
    assert.equal(fleetEntry[name], fleetWire[name], name);
  }
});

test('CLIENT_CAPABILITIES with bits 4 and 5 is the contract\u2019s frame', async () => {
  for (const c of fixture.capabilities) {
    const uuid = Buffer.from(c.uuidHex, 'hex');
    assert.equal(uuid.length, 32);
    // The layout written out reproduces the contract's bytes.
    assert.equal(hex(capabilities({ flags: c.flags, sequence: c.sequence, uuid })), c.hex, c.name);
    // The SDK's one writer of the layout gives the same bytes for the same fields.
    const flagsWord = new Uint8Array(4);
    new DataView(flagsWord.buffer).setUint32(0, c.flags, true);
    const built = await wire.serializeLongSpatial(
      fleet,
      wire.WireMessageType.CLIENT_CAPABILITIES,
      IN.appId,
      { x: 0, y: 0, z: 0 },
      0,
      0,
      uuid.toString('latin1'),
      flagsWord,
      c.sequence,
    );
    assert.equal(hex(built), c.hex, c.name);
    // The flags word sits after the 68-byte head, little endian.
    assert.equal(fromHex(c.hex).length, 113);
    assert.equal(Buffer.from(fromHex(c.hex)).readUInt32LE(68), c.flags);
    // What the SDK sends names no actor (32 zero bytes where the contract's vector has
    // 0x30): the same frame for that uuid, with the same flags word.
    const sent = await wire.serializeClientCapabilities(fleet, IN.appId, c.flags, c.sequence);
    assert.equal(hex(sent), hex(capabilities({ flags: c.flags, sequence: c.sequence, uuid: Buffer.alloc(32) })), c.name);
    assert.equal(Buffer.from(sent).readUInt32LE(68), c.flags);
  }
  assert.equal(fixture.capabilities[0].flags, wire.ClientCapability.FLEET_NAMED_REFUSAL | wire.ClientCapability.FLEET_PLAYER_NOTICES);
  assert.equal(
    fixture.capabilities[1].flags,
    wire.ClientCapability.BUNDLE_SIGNED |
      wire.ClientCapability.FLEET_OWN_STATE |
      wire.ClientCapability.FLEET_NAMED_REFUSAL |
      wire.ClientCapability.FLEET_PLAYER_NOTICES,
  );
});

test('a refusal is 3 or 11 bytes, alone and as a signed bundle\u2019s member: the length says which', async () => {
  // The fixture's bytes are the written layouts'.
  assert.equal(hex(refusal(9, 7)), REFUSALS.refusal_three_bytes.hex);
  assert.equal(hex(namedRefusal(9, 7, PLAYER)), REFUSALS.refusal_named_player.hex);
  assert.equal(hex(namedRefusal(9, 7, 0)), REFUSALS.refusal_named_no_player.hex);
  assert.equal(hex(signedBundle([refusal(9, 7)], TOKEN)), REFUSALS.refusal_three_bytes_in_signed_bundle.hex);
  assert.equal(hex(signedBundle([namedRefusal(9, 7, PLAYER)], TOKEN)), REFUSALS.refusal_named_player_in_signed_bundle.hex);
  assert.equal(hex(signedBundle([namedRefusal(9, 7, 0)], TOKEN)), REFUSALS.refusal_named_no_player_in_signed_bundle.hex);

  for (const c of fixture.refusals) {
    const e = c.expect;
    assert.deepEqual([e.sequence, e.errorCode, e.errorName], [9, 7, 'UNAUTHORIZED'], c.name);
    const message = { kind: 'notification', notification: UNAUTHORIZED, verified: e.verified };
    // The named form adds two fields; the three-byte form is the message it always was.
    if (e.named) Object.assign(message, { named: true, playerGameTokenId: e.playerGameTokenId });
    assert.deepEqual(await parse(fromHex(c.hex)), { messages: [message], ...clean }, c.name);
    assert.equal(e.verified, c.envelope === 'signedBundle', c.name);
  }

  // The frame reader, without an envelope.
  assert.deepEqual(fleetWire.parseFleetRefusal(fromHex('030907')), { sequenceNumber: 9, code: 7, named: false });
  assert.deepEqual(fleetWire.parseFleetRefusal(fromHex(REFUSALS.refusal_named_player.hex)), {
    sequenceNumber: 9,
    code: 7,
    named: true,
    playerGameTokenId: IN.playerGameTokenId,
  });
  assert.deepEqual(fleetWire.parseFleetRefusal(fromHex(REFUSALS.refusal_named_no_player.hex)), {
    sequenceNumber: 9,
    code: 7,
    named: true,
    playerGameTokenId: null,
  });
  // The id is a signed 64-bit number, returned as a decimal string, at both ends of its range.
  for (const id of [(1n << 63n) - 1n, -(1n << 63n), -1n, 9007199254740993n]) {
    assert.equal(fleetWire.parseFleetRefusal(namedRefusal(1, 32, id)).playerGameTokenId, id.toString());
  }
  // Every code keeps its name, and one this build does not know reads as it does in three bytes.
  for (const [code, name] of [[7, 'UNAUTHORIZED'], [15, 'INVALID_REQUEST'], [18, 'INVALID_APP_ID'], [20, 'USER_NOT_AUTHENTICATED'], [32, 'TOKEN_EXPIRED'], [33, 'APP_PAUSED'], [250, 'UNKNOWN_ERROR']]) {
    const three = (await parse(signedBundle([refusal(4, code)], TOKEN))).messages[0];
    const named = (await parse(signedBundle([namedRefusal(4, code, PLAYER)], TOKEN))).messages[0];
    assert.equal(three.notification.errorCode, name);
    assert.deepEqual(named.notification, three.notification);
    assert.equal(fleetWire.parseFleetRefusal(namedRefusal(4, code, PLAYER)).code, code);
  }
  // Not a refusal at all.
  assert.equal(fleetWire.parseFleetRefusal(fromHex('340907')), null);
});

test('a refusal of any other length is malformed: counted, dropped', async () => {
  for (let length = 1; length <= 24; length += 1) {
    const frame = Buffer.alloc(length, 1);
    frame[0] = 3;
    const good = length === 3 || length === 11;
    assert.equal(fleetWire.parseFleetRefusal(frame) !== null, good, `${length} bytes`);
    const alone = await parse(frame);
    assert.deepEqual([alone.messages.length, alone.malformed], good ? [1, 0] : [0, 1], `${length} bytes alone`);
    const inSigned = await parse(signedBundle([frame], TOKEN));
    assert.deepEqual([inSigned.messages.length, inSigned.malformed], good ? [1, 0] : [0, 1], `${length} bytes in a signed bundle`);
    const inPlain = await parse(bundle(2, [frame]));
    assert.deepEqual([inPlain.messages.length, inPlain.malformed], good ? [1, 0] : [0, 1], `${length} bytes in a plain bundle`);
    assert.deepEqual([alone.hmacFailures, alone.unsigned, alone.staleControl], [0, 0, 0]);
  }
  // A malformed member costs only itself: its neighbours in the bundle are read.
  const mixed = await parse(signedBundle([namedRefusal(1, 7, PLAYER), Buffer.from([3, 2, 7, 9]), refusal(3, 33), playerChanged(PLAYER, 8)], TOKEN));
  assert.equal(mixed.malformed, 1);
  assert.deepEqual(
    mixed.messages.map((m) => [m.kind, m.notification?.sequenceNumber ?? null, m.named === true]),
    [
      ['notification', 1, true],
      ['notification', 3, false],
      ['playerChanged', null, false],
    ],
  );
});

test('a refusal\u2019s name is worth what its bundle is: forged alone it is unverified, forged in a bundle it is dropped', async () => {
  // Alone, three bytes or eleven, nothing shows who sent it.
  for (const alone of [refusal(9, 7), namedRefusal(9, 7, PLAYER), namedRefusal(9, 7, 0)]) {
    const read = await parse(alone);
    assert.equal(read.messages[0].verified, false);
    assert.equal((await parse(bundle(2, [alone]))).messages[0].verified, false);
  }
  // A signed bundle with another token, or with one byte of the id changed: dropped whole.
  const other = signedBundle([namedRefusal(9, 7, PLAYER)], 'G'.repeat(64));
  assert.deepEqual(await parse(other), { messages: [], ...clean, hmacFailures: 1 });
  const changed = Buffer.from(fromHex(REFUSALS.refusal_named_player_in_signed_bundle.hex));
  changed[6] ^= 0x01; // the id's first byte: another player under the first one's HMAC
  assert.deepEqual(await parse(changed), { messages: [], ...clean, hmacFailures: 1 });
});

test('FLEET_PLAYER_CHANGED (61) verifies with its own HMAC and as a member of a signed bundle, exactly as 52', async () => {
  const frame = playerChanged(PLAYER, 3);
  assert.equal(hex(frame), NOTICES.player_changed.hex);
  assert.equal(hex(withOwnHmac(frame, TOKEN)), NOTICES.player_changed_with_its_own_hmac.hex);
  assert.equal(hex(signedBundle([frame], TOKEN)), NOTICES.player_changed_in_signed_bundle.hex);

  const expected = { kind: 'playerChanged', playerGameTokenId: IN.playerGameTokenId, what: 3 };
  for (const c of fixture.playerChanged) {
    assert.deepEqual(c.expect, { playerGameTokenId: IN.playerGameTokenId, what: 3, groups: true, contacts: true, comm: false, appState: false }, c.name);
    if (c.envelope === 'frame') {
      assert.deepEqual(fleetWire.parseFleetPlayerChanged(fromHex(c.hex)), { playerGameTokenId: IN.playerGameTokenId, what: 3 });
      continue;
    }
    assert.deepEqual(await parse(fromHex(c.hex)), { messages: [expected], ...clean }, c.name);
  }
  // A member of a plain bundle (2): its length prefix counts the frame and its HMAC, 42 bytes.
  const plain = bundle(2, [withOwnHmac(frame, TOKEN), withOwnHmac(released(PLAYER, 1), TOKEN)]);
  assert.deepEqual(await parse(plain), {
    messages: [expected, { kind: 'released', playerGameTokenId: IN.playerGameTokenId, reason: 1 }],
    ...clean,
  });

  // The envelope is 52's, case for case: whatever a FLEET_RELEASED is in a form, a notice is.
  const forms = [
    (f) => f, // alone, no HMAC
    (f) => withOwnHmac(f, TOKEN),
    (f) => withOwnHmac(f, 'G'.repeat(64)),
    (f) => signedBundle([f], TOKEN),
    (f) => signedBundle([f], 'G'.repeat(64)),
    (f) => bundle(2, [f]),
    (f) => bundle(2, [withOwnHmac(f, TOKEN)]),
    (f) => Buffer.concat([withOwnHmac(f, TOKEN).subarray(0, 41)]), // the HMAC cut short
  ];
  for (const [i, form] of forms.entries()) {
    const notice = await parse(form(frame));
    const release = await parse(form(released(PLAYER, 3)));
    assert.deepEqual(
      [notice.messages.length, notice.hmacFailures, notice.unsigned, notice.staleControl],
      [release.messages.length, release.hmacFailures, release.unsigned, release.staleControl],
      `form ${i}`,
    );
    if (notice.messages.length === 1) assert.deepEqual(notice.messages[0], expected, `form ${i}`);
  }
  // One difference, in length alone: a notice is 10 bytes exactly, so a member of a signed
  // bundle that carries an HMAC of its own (a form no server sends) is malformed, where this
  // SDK's reader of 52 has always ignored bytes after the tenth.
  assert.deepEqual(await parse(signedBundle([withOwnHmac(frame, TOKEN)], TOKEN)), { messages: [], ...clean, malformed: 1 });
});

test('a notice keeps the bits this build does not know, and is 10 bytes with a `what` that is not 0', async () => {
  for (const what of [1, 2, 4, 8, 15, 16, 0x80, 0xf0, 0xff, 0x13]) {
    const read = await parse(signedBundle([playerChanged(PLAYER, what)], TOKEN));
    assert.deepEqual(read, { messages: [{ kind: 'playerChanged', playerGameTokenId: IN.playerGameTokenId, what }], ...clean }, `what ${what}`);
    assert.deepEqual((await parse(withOwnHmac(playerChanged(PLAYER, what), TOKEN))).messages, read.messages);
  }
  // `what` 0 is a thing the servers never send.
  assert.equal(fleetWire.parseFleetPlayerChanged(playerChanged(PLAYER, 0)), null);
  assert.deepEqual(await parse(signedBundle([playerChanged(PLAYER, 0)], TOKEN)), { messages: [], ...clean, malformed: 1 });
  assert.deepEqual(await parse(withOwnHmac(playerChanged(PLAYER, 0), TOKEN)), { messages: [], ...clean, malformed: 1 });
  // 10 bytes exactly: a byte less or more, correctly signed, is malformed.
  const frame = playerChanged(PLAYER, 3);
  for (const wrong of [frame.subarray(0, 9), Buffer.concat([frame, Buffer.from([0])]), frame.subarray(0, 1)]) {
    assert.equal(fleetWire.parseFleetPlayerChanged(wrong), null);
    assert.deepEqual(await parse(signedBundle([wrong], TOKEN)), { messages: [], ...clean, malformed: 1 }, `${wrong.length} bytes`);
    assert.deepEqual(await parse(withOwnHmac(wrong, TOKEN)), { messages: [], ...clean, malformed: 1 }, `${wrong.length} bytes`);
  }
  // Another frame's type under these bytes is not a notice.
  assert.equal(fleetWire.parseFleetPlayerChanged(released(PLAYER, 3)), null);
  // A notice is never inside a FLEET_DELIVERY.
  const wrapped = Buffer.concat([Buffer.from([53, 1]), i64(PLAYER), frame]);
  assert.deepEqual(await parse(signedBundle([wrapped], TOKEN)), { messages: [], ...clean, malformed: 1 });
});

test('every rejected case of the fixture is counted and dropped as the fixture says', async () => {
  assert.ok(fixture.rejected.length >= 16);
  for (const c of fixture.rejected) {
    const read = await parse(fromHex(c.hex));
    assert.deepEqual(
      { messages: read.messages.length, hmacFailures: read.hmacFailures, malformed: read.malformed },
      c.expect,
      c.name,
    );
    assert.deepEqual([read.unsigned, read.staleControl], [0, 0], c.name);
    assert.equal(c.expect.hmacFailures + c.expect.malformed, 1, c.name);
  }
  // The rejected cases are made from the golden ones by the rule each states.
  const R = byName(fixture.rejected);
  const frame = playerChanged(PLAYER, 3);
  const zero = playerChanged(PLAYER, 0);
  const lastBitFlipped = (h) => {
    const b = Buffer.from(fromHex(h));
    b[b.length - 1] ^= 1;
    return hex(b);
  };
  assert.equal(R.refusal_two_bytes.hex, '0309');
  assert.equal(R.refusal_four_bytes.hex, '03090708');
  assert.equal(R.refusal_ten_bytes.hex, REFUSALS.refusal_named_player.hex.slice(0, 20));
  assert.equal(R.refusal_twelve_bytes.hex, REFUSALS.refusal_named_player.hex + '00');
  assert.equal(R.refusal_four_bytes_in_signed_bundle.hex, hex(signedBundle([Buffer.from([3, 9, 7, 8])], TOKEN)));
  assert.equal(R.refusal_ten_bytes_in_signed_bundle.hex, hex(signedBundle([namedRefusal(9, 7, PLAYER).subarray(0, 10)], TOKEN)));
  assert.equal(R.refusal_named_player_in_signed_bundle_bad_hmac.hex, lastBitFlipped(REFUSALS.refusal_named_player_in_signed_bundle.hex));
  assert.equal(R.player_changed_alone_without_hmac.hex, NOTICES.player_changed.hex);
  assert.equal(R.player_changed_with_its_own_hmac_bad_hmac.hex, lastBitFlipped(NOTICES.player_changed_with_its_own_hmac.hex));
  assert.equal(R.player_changed_what_zero_in_signed_bundle.hex, hex(signedBundle([zero], TOKEN)));
  assert.equal(R.player_changed_what_zero_with_its_own_hmac.hex, hex(withOwnHmac(zero, TOKEN)));
  assert.equal(R.player_changed_nine_bytes_in_signed_bundle.hex, hex(signedBundle([frame.subarray(0, 9)], TOKEN)));
  assert.equal(R.player_changed_eleven_bytes_in_signed_bundle.hex, hex(signedBundle([Buffer.concat([frame, Buffer.from([0])])], TOKEN)));
  assert.equal(R.player_changed_eleven_bytes_with_its_own_hmac.hex, hex(withOwnHmac(Buffer.concat([frame, Buffer.from([0])]), TOKEN)));
});

test('a player\u2019s own session reads a refusal as it did: three bytes, and no notice', async () => {
  // The relay path is a player's, and a player's session is never sent the new forms. Its
  // reader is unchanged: the fixture's three-byte refusal reads as before, and type 61 is
  // not a notification for a player.
  const player = await wire.createSignContext(BigInt(IN.fleetGameTokenId), TOKEN);
  const three = await wire.parsePlayerDatagram(player, fromHex(REFUSALS.refusal_three_bytes_in_signed_bundle.hex));
  assert.deepEqual(three, { messages: [{ notification: UNAUTHORIZED, verified: true }], hmacFailures: 0, malformed: 0, unsigned: 0 });
  const notice = await wire.parsePlayerDatagram(player, fromHex(NOTICES.player_changed_in_signed_bundle.hex));
  assert.deepEqual(notice, { messages: [], hmacFailures: 0, malformed: 0, unsigned: 0 });
  assert.equal(wire.parseNotification(fromHex(NOTICES.player_changed.hex)), null);
  // The token is the key as its 64 octets, not hex-decoded.
  assert.equal(latin1(TOKEN).length, 64);
});
