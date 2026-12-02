/**
 * Buddy client wire-format codec for the binary realtime relay
 * (`crowdy-relay-v1`).
 *
 * Mirrors the game-api's `UdpMessageParserService` byte-for-byte: uplink
 * serializers build the complete client→Buddy datagram (spatial header +
 * payload + HMAC + gameTokenId + sequence) and downlink parsing produces the
 * same `__typename`-tagged notification objects the GraphQL
 * `udpNotifications` subscription delivers, so handler code is transport
 * agnostic.
 *
 * The per-message HMAC key is the 64-octet game token string itself — the
 * same bearer token the SDK already holds — computed with WebCrypto
 * (HMAC-SHA256). Buddy verifies it server-side; the relay does not.
 */

import { decodeBase64, encodeBase64 } from './utils.js';
import type { UdpNotification } from './realtime.js';

export const RELAY_MAX_DATAGRAM_BYTES = 1232;

/**
 * MESSAGE_BUNDLE framing: `[1B type=2]{[2B u16 LE len][full message]}...` in
 * both directions. No count field, every member is a complete signed message,
 * the wrapper carries no auth of its own, and bundles never nest. The server
 * has always bundled notifications; Buddy v0.27.0+ accepts client bundles too
 * ({@link packMessageBundle}, sent by the binary relay transport).
 */
export const BUNDLE_HEADER_BYTES = 1;
export const BUNDLE_LENGTH_PREFIX_BYTES = 2;
/** Cap on members per datagram, matching Buddy's reader and writer. */
export const RELAY_MAX_BUNDLE_MEMBERS = 32;
/** Largest single message that can travel inside a bundle at all. */
export const RELAY_MAX_BUNDLE_MEMBER_BYTES =
  RELAY_MAX_DATAGRAM_BYTES - BUNDLE_HEADER_BYTES - BUNDLE_LENGTH_PREFIX_BYTES; // 1229

/**
 * Bytes a type-2 datagram carrying `members` would occupy (header included).
 */
export function bundleSizeOf(members: readonly Uint8Array[]): number {
  let size = BUNDLE_HEADER_BYTES;
  for (const m of members) size += BUNDLE_LENGTH_PREFIX_BYTES + m.length;
  return size;
}

/**
 * Pack complete signed messages into one datagram. One member is returned
 * unwrapped — the 3-byte wrapper buys nothing for a lone message, and the
 * server does the same on the downlink. Two or more become a MESSAGE_BUNDLE.
 *
 * Throws on an empty list, a zero-length member, more than
 * {@link RELAY_MAX_BUNDLE_MEMBERS} members, or a frame that would exceed
 * {@link RELAY_MAX_DATAGRAM_BYTES}: callers decide what to flush before they
 * get here (see `BinaryRelayTransport`).
 */
export function packMessageBundle(members: readonly Uint8Array[]): Uint8Array {
  if (members.length === 0) throw new Error('MESSAGE_BUNDLE needs at least one member');
  if (members.length > RELAY_MAX_BUNDLE_MEMBERS) {
    throw new Error(`MESSAGE_BUNDLE holds at most ${RELAY_MAX_BUNDLE_MEMBERS} members`);
  }
  for (const m of members) {
    if (m.length === 0) throw new Error('MESSAGE_BUNDLE member cannot be empty');
  }
  if (members.length === 1) return members[0];
  const size = bundleSizeOf(members);
  if (size > RELAY_MAX_DATAGRAM_BYTES) {
    throw new Error(`MESSAGE_BUNDLE of ${size} bytes exceeds ${RELAY_MAX_DATAGRAM_BYTES}`);
  }
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out[0] = WireMessageType.MESSAGE_BUNDLE;
  let off = BUNDLE_HEADER_BYTES;
  for (const m of members) {
    view.setUint16(off, m.length, true);
    off += BUNDLE_LENGTH_PREFIX_BYTES;
    out.set(m, off);
    off += m.length;
  }
  return out;
}

/** Wire opcodes (mirror of game-api / Buddy `UdpMessageType`). */
export const WireMessageType = {
  MESSAGE_BUNDLE: 2,
  // Server -> client: connect to another realtime server. `[22][32B HMAC over the type byte]`,
  // always its own datagram. The relay acts on it for a browser; a session that talks to the
  // realtime servers itself (a fleet session) reads it.
  COMMAND_RECONNECT: 22,
  // Client -> server: a keepalive in the long-spatial layout, with no fan-out. Under an actor
  // (its chunk and uuid) it keeps that actor present; with no actor it keeps the session.
  CLIENT_ACTOR_HEARTBEAT: 26,
  // Server -> client: this server released the session. `[28][1B reason][32B HMAC over the
  // two leading bytes]`, always its own datagram.
  COMMAND_SESSION_RELEASED: 28,
  // Buddy v0.30.0: the client advertises what it can read; a session that
  // advertised BUNDLE_SIGNED receives its bundles with ONE trailing HMAC over the
  // datagram and members without per-member HMACs (containsAuth = 0).
  CLIENT_CAPABILITIES: 29,
  // Buddy v0.49.0: the speakers whose spatial voice and video this session receives.
  CLIENT_MEDIA_SPEAKERS: 47,
  MESSAGE_BUNDLE_SIGNED: 30,
  // Server -> client, to a session that advertised BOUND_CONTROL with a nonce: 22 and 28 bound
  // to that nonce, and the acknowledgement of the nonce.
  //   44: [44][8B nonce][32B HMAC over the first 9 bytes]
  //   45: [45][1B reason][8B nonce][32B HMAC over the first 10 bytes]
  //   46: [46][8B nonce][32B HMAC over the first 9 bytes]
  COMMAND_RECONNECT_BOUND: 44,
  COMMAND_SESSION_RELEASED_BOUND: 45,
  CONTROL_BOUND_ACK: 46,
  // A fleet session only (realtime servers v0.50.3; see fleet-wire.ts). 49 and 50 are sent in
  // the capabilities' long-spatial layout under the session's own game token id; 51 to 53
  // are the server's.
  FLEET_CARRY: 49,
  FLEET_RELEASE: 50,
  FLEET_CARRY_RESULT: 51,
  FLEET_RELEASED: 52,
  FLEET_DELIVERY: 53,
  // A fleet session only (realtime servers v0.52.0): something about a carried player
  // changed. Sent to a session whose capabilities carry FLEET_PLAYER_NOTICES.
  FLEET_PLAYER_CHANGED: 61,
  GENERIC_ERROR_MESSAGE: 3,
  CHANNEL_MESSAGE_REQUEST: 17,
  CHANNEL_MESSAGE_NOTIFICATION: 18,
  // Buddy v0.35.0: a channel publish only members near an origin chunk receive
  // (they get an ordinary CHANNEL_MESSAGE_NOTIFICATION).
  CHANNEL_MESSAGE_RANGED_REQUEST: 32,
  // Buddy v0.37.0: channel audio, laid out exactly as 17 / 18 with their own type byte.
  CHANNEL_AUDIO_REQUEST: 35,
  CHANNEL_AUDIO_NOTIFICATION: 36,
  ACTOR_UPDATE_REQUEST_2: 128,
  ACTOR_UPDATE_RESPONSE_2: 129,
  ACTOR_UPDATE_NOTIFICATION_2: 130,
  VOXEL_UPDATE_REQUEST_2: 131,
  VOXEL_UPDATE_RESPONSE_2: 132,
  VOXEL_UPDATE_NOTIFICATION_2: 133,
  CLIENT_AUDIO_PACKET_2: 134,
  CLIENT_AUDIO_NOTIFICATION_2: 135,
  CLIENT_TEXT_PACKET_2: 136,
  CLIENT_TEXT_NOTIFICATION_2: 137,
  CLIENT_EVENT_NOTIFICATION_2: 138,
  SERVER_EVENT_NOTIFICATION_2: 139,
  // An app-defined spatial payload (`udp.sendGenericSpatial`, CrowdyCPP
  // `Connection::sendGenericSpatial`, a hub's emit). Sent and parsed on the binary relay
  // only: the GraphQL API has no mutation and no union member for it.
  GENERIC_SPATIAL_1: 140,
  SINGLE_ACTOR_MESSAGE: 142,
  // Buddy v0.25.0: webcam video pair (audio's shape, payload = one SDK
  // fragment, see media/video-frames.ts) and the server-only actor-left downlink.
  CLIENT_VIDEO_PACKET_2: 143,
  CLIENT_VIDEO_NOTIFICATION_2: 144,
  ACTOR_LEFT_NOTIFICATION_2: 145,
  // Buddy v0.45.0, server-only: a chunk was replaced as a whole (`world.set_chunk`); read it
  // again. Payload [i64 updatedAt ms LE].
  CHUNK_CHANGED_NOTIFICATION: 146,
} as const;

/** The long-spatial layout's header, through the uuid: the app payload starts here. */
export const SPATIAL_HEADER_SIZE = 68;
const UUID_SIZE = 32;
/** An HMAC-SHA256 tag. */
export const HMAC_SIZE = 32;
/** Offset of `containsAuth` in the long-spatial layout. */
export const SPATIAL_CONTAINS_AUTH_OFFSET = 35;
/** Client→server tail with auth: hmac(32) + gameTokenId(8) + seq(1). */
export const TAIL_AUTH_BYTES = 41;
/** Server→client tail: epochMillis(8) + seq(1). */
export const TAIL_NO_AUTH_BYTES = 9;

/**
 * Wire error byte → GraphQL `UdpErrorCode` enum name (mirror of the game-api
 * `ErrorType` numeric enum, which GraphQL serializes by name).
 */
const UDP_ERROR_NAMES: Record<number, string> = {
  0: 'NO_ERROR',
  1: 'UNKNOWN_ERROR',
  2: 'EMAIL_NOT_FOUND',
  3: 'BAD_PASSWORD',
  4: 'EMAIL_ALREADY_EXISTS',
  5: 'INVALID_TOKEN',
  6: 'APP_NOT_FOUND',
  7: 'UNAUTHORIZED',
  8: 'APP_NOT_LOADED',
  9: 'EMAIL_TOO_SHORT',
  10: 'EMAIL_TOO_LONG',
  11: 'PASSWORD_TOO_SHORT',
  12: 'PASSWORD_TOO_LONG',
  13: 'GAME_TOKEN_WRONG_SIZE',
  14: 'NAME_TOO_LONG',
  15: 'INVALID_REQUEST',
  16: 'EMAIL_INVALID',
  17: 'INVALID_TOKEN_LENGTH',
  18: 'INVALID_APP_ID',
  19: 'CHUNK_NOT_FOUND',
  20: 'USER_NOT_AUTHENTICATED',
  21: 'INVALID_STATE_DATA',
  22: 'USER_NOT_APP_ADMIN',
  23: 'GRID_OUTSIDE_ASSIGNMENT',
  24: 'NO_MATCHING_GRID_ASSIGNMENT',
  25: 'INVALID_GRID_COORDINATES',
  26: 'GRID_ALREADY_EXISTS',
  27: 'GRID_OVERLAPS_EXISTING',
  28: 'GAMERTAG_ALREADY_EXISTS',
  29: 'GRID_NOT_FOUND',
  30: 'CANNOT_DELETE_DEFAULT_WORLD_GRID',
  31: 'GRID_HAS_NESTED_CHILDREN',
  32: 'TOKEN_EXPIRED',
  33: 'APP_PAUSED',
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function latin1Bytes(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    bytes[i] = value.charCodeAt(i) & 0xff;
  }
  return bytes;
}

/**
 * Per-session signing context: the game token id (from the relay `ready`
 * frame) plus the token bytes and imported WebCrypto HMAC key.
 */
export interface RelaySignContext {
  gameTokenId: bigint;
  tokenBytes: Uint8Array;
  key: CryptoKey;
}

/** Import the game token as an HMAC-SHA256 WebCrypto key (once per session). */
export async function createSignContext(
  gameTokenId: bigint,
  gameTokenString: string,
): Promise<RelaySignContext> {
  const tokenBytes = latin1Bytes(gameTokenString);
  const key = await crypto.subtle.importKey(
    'raw',
    tokenBytes as unknown as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
  return { gameTokenId, tokenBytes, key };
}

/**
 * Spatial-message HMAC: key = token bytes; signed data =
 * `dataBeforeHmac || tokenBytes` (mirror of `computeSpatialHmac`).
 */
export async function signWithToken(
  ctx: RelaySignContext,
  dataBeforeHmac: Uint8Array,
): Promise<Uint8Array> {
  const signed = new Uint8Array(dataBeforeHmac.length + ctx.tokenBytes.length);
  signed.set(dataBeforeHmac, 0);
  signed.set(ctx.tokenBytes, dataBeforeHmac.length);
  const mac = await crypto.subtle.sign(
    'HMAC',
    ctx.key,
    signed as unknown as BufferSource,
  );
  return new Uint8Array(mac);
}

/**
 * Whether `tag` is the HMAC {@link signWithToken} computes over `dataBeforeHmac`: the check
 * for a signed server→client message (a long-spatial notification with `containsAuth = 1`, a
 * `MESSAGE_BUNDLE_SIGNED`'s tail, a fleet session's 51 to 53 sent with their own HMAC).
 * Compared in constant time by WebCrypto.
 */
export async function verifyWithToken(
  ctx: RelaySignContext,
  dataBeforeHmac: Uint8Array,
  tag: Uint8Array,
): Promise<boolean> {
  if (tag.length !== HMAC_SIZE) return false;
  const signed = new Uint8Array(dataBeforeHmac.length + ctx.tokenBytes.length);
  signed.set(dataBeforeHmac, 0);
  signed.set(ctx.tokenBytes, dataBeforeHmac.length);
  return crypto.subtle.verify(
    'HMAC',
    ctx.key,
    tag as unknown as BufferSource,
    signed as unknown as BufferSource,
  );
}

/**
 * Whether `tag` is `HMAC-SHA256(key = token, message = leadingBytes)`: the control frames'
 * scheme (`COMMAND_RECONNECT`, `COMMAND_SESSION_RELEASED` and their bound forms), which
 * appends no token to the message. Compared in constant time by WebCrypto.
 */
export async function verifyControlHmac(
  ctx: RelaySignContext,
  leadingBytes: Uint8Array,
  tag: Uint8Array,
): Promise<boolean> {
  if (tag.length !== HMAC_SIZE) return false;
  return crypto.subtle.verify(
    'HMAC',
    ctx.key,
    tag as unknown as BufferSource,
    leadingBytes as unknown as BufferSource,
  );
}

interface ChunkInput {
  x: string | number | bigint;
  y: string | number | bigint;
  z: string | number | bigint;
}

function clampDistance(distance: number): number {
  return Math.max(0, Math.min(8, distance));
}

/**
 * Build a complete client→Buddy spatial datagram:
 * `header(68) + payload + hmac(32) + gameTokenId(8) + seq(1)` with
 * `containsAuth = 1` (mirror of `serializeSpatialMessage`). The one writer of the
 * long-spatial layout: every typed serializer here and in fleet-wire.ts goes through it.
 */
export async function serializeLongSpatial(
  ctx: RelaySignContext,
  messageType: number,
  appId: string | number | bigint,
  chunk: ChunkInput,
  distance: number,
  decayRate: number,
  uuid: string,
  payload: Uint8Array,
  sequenceNumber: number,
): Promise<Uint8Array> {
  const dataLen = SPATIAL_HEADER_SIZE + payload.length;
  const data = new Uint8Array(dataLen);
  const view = new DataView(data.buffer);
  let off = 0;

  view.setUint8(off, messageType);
  off += 1;
  view.setBigInt64(off, BigInt(appId), true);
  off += 8;
  view.setBigInt64(off, BigInt(chunk.x), true);
  off += 8;
  view.setBigInt64(off, BigInt(chunk.y), true);
  off += 8;
  view.setBigInt64(off, BigInt(chunk.z), true);
  off += 8;
  view.setUint8(off, clampDistance(distance));
  off += 1;
  view.setUint8(off, decayRate & 0xff);
  off += 1;
  view.setUint8(off, 1); // containsAuth
  off += 1;

  const uuidBytes = textEncoder.encode(uuid);
  if (uuidBytes.length > UUID_SIZE) {
    throw new Error(`UUID too long: ${uuidBytes.length} > ${UUID_SIZE}`);
  }
  data.set(uuidBytes, off);
  off += UUID_SIZE;

  data.set(payload, off);

  const hmac = await signWithToken(ctx, data);

  const total = dataLen + TAIL_AUTH_BYTES;
  if (total > RELAY_MAX_DATAGRAM_BYTES) {
    throw new Error(
      `Datagram exceeds maximum size: ${total} > ${RELAY_MAX_DATAGRAM_BYTES}`,
    );
  }
  const out = new Uint8Array(total);
  out.set(data, 0);
  out.set(hmac, dataLen);
  const tailView = new DataView(out.buffer);
  tailView.setBigInt64(dataLen + HMAC_SIZE, ctx.gameTokenId, true);
  tailView.setUint8(dataLen + HMAC_SIZE + 8, sequenceNumber & 0xff);
  return out;
}

/** CLIENT_CAPABILITIES flags word (Buddy v0.30.0). */
export const ClientCapability = {
  /** This client parses MESSAGE_BUNDLE_SIGNED (one HMAC per downlink bundle). */
  BUNDLE_SIGNED: 1,
  /**
   * Eight nonce bytes follow the flags, and the server sends this session
   * `COMMAND_RECONNECT_BOUND` (44) and `COMMAND_SESSION_RELEASED_BOUND` (45) in place of 22
   * and 28, so a control frame captured from an earlier connection never verifies in this
   * one. The relay does not set it: the relay reads control frames for a browser.
   */
  BOUND_CONTROL: 2,
  /**
   * Send this session its own spatial voice and video (Buddy v0.48.0). Without
   * it the server does not send a speaker its own `CLIENT_AUDIO_PACKET_2` or
   * `CLIENT_VIDEO_PACKET_2` back.
   */
  OWN_MEDIA_ECHO: 4,
  /**
   * A fleet session only: send it the state its own carried players sent, when another of
   * its carried players is in range. Off by default: a game server simulates its own players.
   */
  FLEET_OWN_STATE: 8,
  /**
   * A fleet session only (realtime servers v0.52.0): every refusal sent to the session is
   * the 11-byte form, `[3][sequence][errorCode][8B playerGameTokenId]`, which names the
   * carried player the refused message was sent for (0 for a message of the session's own).
   * A server before v0.52.0 ignores the bit and sends three bytes; a player's own session
   * that sets it is served as if it had not.
   */
  FLEET_NAMED_REFUSAL: 16,
  /**
   * A fleet session only (realtime servers v0.52.0): the session is sent
   * `FLEET_PLAYER_CHANGED` (61) when something about a player it carries changed. A server
   * before v0.52.0 ignores the bit and sends no notice.
   */
  FLEET_PLAYER_NOTICES: 32,
} as const;

/** The nonce a session sends with {@link ClientCapability.BOUND_CONTROL}. */
export const CONTROL_NONCE_BYTES = 8;

/** Every capability this SDK build understands. */
export const SDK_CAPABILITIES: number = ClientCapability.BUNDLE_SIGNED;

/**
 * Build a `CLIENT_CAPABILITIES` (29) datagram: the long-spatial layout the
 * server already gates by session and HMAC, chunk (0,0,0), distance 0, no
 * actor uuid, and a little-endian u32 of {@link ClientCapability} flags as the
 * app payload. Buddy binds the flags to the router serving this flow and
 * clears them when the slot goes, so the relay sends it on every `ready` and
 * again every few seconds (a relay-side Buddy migration is silent to us).
 *
 * `controlNonce` ({@link CONTROL_NONCE_BYTES} bytes) follows the flags and is required when
 * `flags` carry {@link ClientCapability.BOUND_CONTROL}; without the bit it is not sent.
 */
export function serializeClientCapabilities(
  ctx: RelaySignContext,
  appId: string | number | bigint,
  flags: number = SDK_CAPABILITIES,
  sequenceNumber = 0,
  controlNonce?: Uint8Array,
): Promise<Uint8Array> {
  const bound = (flags & ClientCapability.BOUND_CONTROL) !== 0;
  if (bound && controlNonce?.length !== CONTROL_NONCE_BYTES) {
    return Promise.reject(
      new RangeError(`BOUND_CONTROL needs a control nonce of ${CONTROL_NONCE_BYTES} bytes`),
    );
  }
  const payload = new Uint8Array(bound ? 4 + CONTROL_NONCE_BYTES : 4);
  new DataView(payload.buffer).setUint32(0, flags >>> 0, true);
  if (bound) payload.set(controlNonce as Uint8Array, 4);
  return serializeLongSpatial(
    ctx,
    WireMessageType.CLIENT_CAPABILITIES,
    appId,
    { x: 0, y: 0, z: 0 },
    0,
    0,
    '',
    payload,
    sequenceNumber,
  );
}

/**
 * How a `CLIENT_MEDIA_SPEAKERS` changes one kind's list (Buddy v0.49.0): leave it,
 * receive only the names that follow, or receive everyone in range again.
 */
export const SpeakerListMode = { KEEP: 0, ONLY: 1, EVERYONE: 2 } as const;

/**
 * The most speakers one list may name: what a datagram holds, and an app's
 * number when it sets none (`gameClientBootstrap.maxVoiceSpeakers` /
 * `maxVideoSpeakers` give the app's own).
 */
export const MAX_MEDIA_SPEAKERS = 32;

/** One kind's change in a `CLIENT_MEDIA_SPEAKERS`. */
export interface SpeakerListChange {
  mode: number;
  names: readonly string[];
}

const KEEP_LIST: SpeakerListChange = { mode: SpeakerListMode.KEEP, names: [] };

/**
 * Build a `CLIENT_MEDIA_SPEAKERS` (47) datagram: the capabilities' long-spatial
 * layout with `[voiceMode][voiceCount][videoMode][videoCount]` and the names,
 * each a 32-byte actor id as the spatial messages carry it.
 */
export function serializeClientMediaSpeakers(
  ctx: RelaySignContext,
  appId: string | number | bigint,
  voice: SpeakerListChange = KEEP_LIST,
  video: SpeakerListChange = KEEP_LIST,
  sequenceNumber = 0,
): Promise<Uint8Array> {
  const names = [...voice.names, ...video.names];
  const payload = new Uint8Array(4 + names.length * UUID_SIZE);
  payload[0] = voice.mode;
  payload[1] = voice.names.length;
  payload[2] = video.mode;
  payload[3] = video.names.length;
  names.forEach((name, i) => {
    const bytes = textEncoder.encode(name);
    if (bytes.length > UUID_SIZE) {
      throw new Error(`UUID too long: ${bytes.length} > ${UUID_SIZE}`);
    }
    payload.set(bytes, 4 + i * UUID_SIZE);
  });
  return serializeLongSpatial(
    ctx,
    WireMessageType.CLIENT_MEDIA_SPEAKERS,
    appId,
    { x: 0, y: 0, z: 0 },
    0,
    0,
    '',
    payload,
    sequenceNumber,
  );
}

/**
 * Build a `CLIENT_ACTOR_HEARTBEAT` (26) datagram: the long-spatial layout with no payload,
 * distance 0 and decay 0. Under an actor (its current `chunk` and `uuid`) it keeps that actor
 * present without sending its state and without telling anyone. With no actor (`uuid` left
 * out, chunk `(0,0,0)`) it is a keepalive of the session that registers no actor. It is not
 * gameplay input: it does not hold off an app's idle timeout.
 */
export function serializeActorHeartbeat(
  ctx: RelaySignContext,
  input: {
    appId: string | number | bigint;
    chunk?: { x: string | number | bigint; y: string | number | bigint; z: string | number | bigint };
    uuid?: string;
    sequenceNumber?: number | null;
  },
): Promise<Uint8Array> {
  return serializeLongSpatial(
    ctx,
    WireMessageType.CLIENT_ACTOR_HEARTBEAT,
    input.appId,
    input.chunk ?? { x: 0, y: 0, z: 0 },
    0,
    0,
    input.uuid ?? '',
    new Uint8Array(0),
    input.sequenceNumber ?? 0,
  );
}

// ---------------------------------------------------------------------------
// Uplink serializers (one per send* input shape)
// ---------------------------------------------------------------------------

export interface SpatialSendBase {
  appId: string;
  chunk: { x: string; y: string; z: string };
  uuid: string;
  distance?: number | null;
  decayRate?: number | null;
  sequenceNumber?: number | null;
}

export function serializeActorUpdate(
  ctx: RelaySignContext,
  input: SpatialSendBase & { state: string },
): Promise<Uint8Array> {
  return serializeLongSpatial(
    ctx,
    WireMessageType.ACTOR_UPDATE_REQUEST_2,
    input.appId,
    input.chunk,
    input.distance ?? 8,
    input.decayRate ?? 1,
    input.uuid,
    decodeBase64(input.state ?? ''),
    input.sequenceNumber ?? 0,
  );
}

/** Most bytes a voxel edit's state may carry; the server refuses longer with INVALID_REQUEST. */
export const VOXEL_STATE_MAX_BYTES = 1024;

/**
 * Check a voxel edit before it is sent: positions and type are app-defined
 * signed 16-bit integers (no narrower range), and the state is at most
 * {@link VOXEL_STATE_MAX_BYTES} decoded.
 * @throws {RangeError} naming the field that does not fit.
 */
export function assertVoxelEdit(input: {
  voxel: { x: number; y: number; z: number };
  voxelType: number;
  voxelState?: string | null;
}): void {
  const int16 = (name: string, v: number) => {
    if (!Number.isInteger(v) || v < -32768 || v > 32767) {
      throw new RangeError(`${name} must be a signed 16-bit integer: ${v}`);
    }
  };
  int16('voxel.x', input.voxel.x);
  int16('voxel.y', input.voxel.y);
  int16('voxel.z', input.voxel.z);
  int16('voxelType', input.voxelType);
  const stateBytes = input.voxelState ? decodeBase64(input.voxelState).length : 0;
  if (stateBytes > VOXEL_STATE_MAX_BYTES) {
    throw new RangeError(
      `voxelState is ${stateBytes} bytes; at most ${VOXEL_STATE_MAX_BYTES}`,
    );
  }
}

export function serializeVoxelUpdate(
  ctx: RelaySignContext,
  input: SpatialSendBase & {
    voxel: { x: number; y: number; z: number };
    voxelType: number;
    voxelState?: string;
  },
): Promise<Uint8Array> {
  const voxelState = decodeBase64(input.voxelState ?? '');
  const payload = new Uint8Array(10 + voxelState.length);
  const view = new DataView(payload.buffer);
  view.setInt16(0, input.voxel.x, true);
  view.setInt16(2, input.voxel.y, true);
  view.setInt16(4, input.voxel.z, true);
  view.setInt16(6, input.voxelType, true);
  view.setUint16(8, voxelState.length, true);
  payload.set(voxelState, 10);
  return serializeLongSpatial(
    ctx,
    WireMessageType.VOXEL_UPDATE_REQUEST_2,
    input.appId,
    input.chunk,
    input.distance ?? 8,
    input.decayRate ?? 0,
    input.uuid,
    payload,
    input.sequenceNumber ?? 0,
  );
}

export function serializeAudioPacket(
  ctx: RelaySignContext,
  input: SpatialSendBase & { audioData: string },
): Promise<Uint8Array> {
  return serializeLongSpatial(
    ctx,
    WireMessageType.CLIENT_AUDIO_PACKET_2,
    input.appId,
    input.chunk,
    input.distance ?? 1,
    input.decayRate ?? 0,
    input.uuid,
    decodeBase64(input.audioData ?? ''),
    input.sequenceNumber ?? 0,
  );
}

/**
 * One video FRAGMENT (header + body slice from `fragmentFrame`) as a 143 datagram.
 * Defaults match audio: `distance` 1, `decayRate` 0.
 */
export function serializeVideoPacket(
  ctx: RelaySignContext,
  input: SpatialSendBase & { videoData: string },
): Promise<Uint8Array> {
  return serializeLongSpatial(
    ctx,
    WireMessageType.CLIENT_VIDEO_PACKET_2,
    input.appId,
    input.chunk,
    input.distance ?? 1,
    input.decayRate ?? 0,
    input.uuid,
    decodeBase64(input.videoData ?? ''),
    input.sequenceNumber ?? 0,
  );
}

export function serializeTextPacket(
  ctx: RelaySignContext,
  input: SpatialSendBase & { text: string },
): Promise<Uint8Array> {
  return serializeLongSpatial(
    ctx,
    WireMessageType.CLIENT_TEXT_PACKET_2,
    input.appId,
    input.chunk,
    input.distance ?? 8,
    input.decayRate ?? 0,
    input.uuid,
    textEncoder.encode(input.text ?? ''),
    input.sequenceNumber ?? 0,
  );
}

export function serializeClientEvent(
  ctx: RelaySignContext,
  input: SpatialSendBase & { eventType: number; state: string },
): Promise<Uint8Array> {
  const state = decodeBase64(input.state ?? '');
  const payload = new Uint8Array(2 + state.length);
  new DataView(payload.buffer).setUint16(0, input.eventType, true);
  payload.set(state, 2);
  return serializeLongSpatial(
    ctx,
    WireMessageType.CLIENT_EVENT_NOTIFICATION_2,
    input.appId,
    input.chunk,
    input.distance ?? 8,
    input.decayRate ?? 0,
    input.uuid,
    payload,
    input.sequenceNumber ?? 0,
  );
}

export function serializeSingleActorMessage(
  ctx: RelaySignContext,
  input: {
    appId: string;
    chunk: { x: string; y: string; z: string };
    targetUuid: string;
    payload?: string | null;
    sequenceNumber?: number | null;
  },
): Promise<Uint8Array> {
  return serializeLongSpatial(
    ctx,
    WireMessageType.SINGLE_ACTOR_MESSAGE,
    input.appId,
    input.chunk,
    0,
    0,
    input.targetUuid,
    input.payload ? decodeBase64(input.payload) : new Uint8Array(0),
    input.sequenceNumber ?? 0,
  );
}

/** Most bytes a generic spatial payload may carry: one signed datagram's worth (1,123). */
export const GENERIC_SPATIAL_MAX_PAYLOAD_BYTES =
  RELAY_MAX_DATAGRAM_BYTES - SPATIAL_HEADER_SIZE - TAIL_AUTH_BYTES;

/**
 * GENERIC_SPATIAL_1 (140): an app-defined payload in the long-spatial layout, which the
 * server fans out without reading. Defaults match CrowdyCPP's `SpatialSend`: `distance` 8,
 * `decayRate` 0.
 * @throws {RangeError} (as a rejection) when the payload decodes to more than
 *   {@link GENERIC_SPATIAL_MAX_PAYLOAD_BYTES}.
 */
export async function serializeGenericSpatial(
  ctx: RelaySignContext,
  input: SpatialSendBase & { payload?: string | null },
): Promise<Uint8Array> {
  const payload = input.payload ? decodeBase64(input.payload) : new Uint8Array(0);
  if (payload.length > GENERIC_SPATIAL_MAX_PAYLOAD_BYTES) {
    throw new RangeError(
      `payload is ${payload.length} bytes; at most ${GENERIC_SPATIAL_MAX_PAYLOAD_BYTES}`,
    );
  }
  return serializeLongSpatial(
    ctx,
    WireMessageType.GENERIC_SPATIAL_1,
    input.appId,
    input.chunk,
    input.distance ?? 8,
    input.decayRate ?? 0,
    input.uuid,
    payload,
    input.sequenceNumber ?? 0,
  );
}

/**
 * CHANNEL_MESSAGE_REQUEST:
 * `[1B type=17][8B channelId][32B uuid][2B payloadLen][payload][1B containsAuth]
 *  [32B HMAC][8B gameTokenId][1B seq]` — HMAC over everything before it.
 */
export function serializeChannelMessage(
  ctx: RelaySignContext,
  input: ChannelSendInput,
): Promise<Uint8Array> {
  return serializeChannelFrame(ctx, WireMessageType.CHANNEL_MESSAGE_REQUEST, input);
}

/**
 * CHANNEL_AUDIO_REQUEST (Buddy v0.37.0): opcode 17's layout and signing with
 * type byte 35. The payload is opaque (at most 1,024 bytes), typically one
 * {@link VoicePacketizer} packet.
 */
export function serializeChannelAudio(
  ctx: RelaySignContext,
  input: ChannelSendInput,
): Promise<Uint8Array> {
  return serializeChannelFrame(ctx, WireMessageType.CHANNEL_AUDIO_REQUEST, input);
}

/** Input shared by the channel message and channel audio uplinks (`ChannelMessageInput`). */
export interface ChannelSendInput {
  channelId: string;
  uuid: string;
  payload?: string | null;
  sequenceNumber?: number | null;
}

async function serializeChannelFrame(
  ctx: RelaySignContext,
  messageType: number,
  input: ChannelSendInput,
): Promise<Uint8Array> {
  const payload = input.payload ? decodeBase64(input.payload) : new Uint8Array(0);
  if (payload.length > 1024) {
    throw new Error(`Channel payload exceeds 1024 bytes: ${payload.length}`);
  }
  const uuidBytes = textEncoder.encode(input.uuid);
  if (uuidBytes.length !== UUID_SIZE) {
    throw new Error(
      `Invalid uuid length: must be exactly ${UUID_SIZE} bytes when UTF-8 encoded. Received ${uuidBytes.length} bytes.`,
    );
  }

  const prefixLen = 1 + 8 + UUID_SIZE + 2 + payload.length + 1;
  const prefix = new Uint8Array(prefixLen);
  const view = new DataView(prefix.buffer);
  let off = 0;
  view.setUint8(off, messageType);
  off += 1;
  view.setBigUint64(off, BigInt(input.channelId), true);
  off += 8;
  prefix.set(uuidBytes, off);
  off += UUID_SIZE;
  view.setUint16(off, payload.length, true);
  off += 2;
  prefix.set(payload, off);
  off += payload.length;
  view.setUint8(off, 1); // containsAuth

  const hmac = await signWithToken(ctx, prefix);

  const out = new Uint8Array(prefixLen + HMAC_SIZE + 8 + 1);
  out.set(prefix, 0);
  out.set(hmac, prefixLen);
  const tail = new DataView(out.buffer);
  tail.setBigUint64(prefixLen + HMAC_SIZE, ctx.gameTokenId, true);
  tail.setUint8(prefixLen + HMAC_SIZE + 8, (input.sequenceNumber ?? 0) & 0xff);
  return out;
}

/** Largest `maxDistance` a ranged channel message may carry (the GraphQL `Int` ceiling). */
export const CHANNEL_RANGED_MAX_DISTANCE = 0x7fffffff;

/**
 * CHANNEL_MESSAGE_RANGED_REQUEST (Buddy v0.35.0):
 * `[1B type=32][8B channelId][32B uuid][8B appId][8B chunkX][8B chunkY][8B chunkZ]
 *  [4B maxDistance u32][2B payloadLen][payload][1B containsAuth][32B HMAC]
 *  [8B gameTokenId][1B seq]` — HMAC over everything before it, as for 17.
 */
export async function serializeRangedChannelMessage(
  ctx: RelaySignContext,
  input: {
    channelId: string;
    uuid: string;
    payload?: string | null;
    appId: string;
    chunk: { x: string; y: string; z: string };
    maxDistance: number;
    sequenceNumber?: number | null;
  },
): Promise<Uint8Array> {
  const payload = input.payload ? decodeBase64(input.payload) : new Uint8Array(0);
  if (payload.length > 1024) {
    throw new Error(`Channel payload exceeds 1024 bytes: ${payload.length}`);
  }
  if (
    !Number.isInteger(input.maxDistance) ||
    input.maxDistance < 0 ||
    input.maxDistance > CHANNEL_RANGED_MAX_DISTANCE
  ) {
    throw new Error(
      `maxDistance must be an integer from 0 to ${CHANNEL_RANGED_MAX_DISTANCE}: ${input.maxDistance}`,
    );
  }
  const uuidBytes = textEncoder.encode(input.uuid);
  if (uuidBytes.length !== UUID_SIZE) {
    throw new Error(
      `Invalid uuid length: must be exactly ${UUID_SIZE} bytes when UTF-8 encoded. Received ${uuidBytes.length} bytes.`,
    );
  }

  const prefixLen = 1 + 8 + UUID_SIZE + 32 + 4 + 2 + payload.length + 1;
  const prefix = new Uint8Array(prefixLen);
  const view = new DataView(prefix.buffer);
  let off = 0;
  view.setUint8(off, WireMessageType.CHANNEL_MESSAGE_RANGED_REQUEST);
  off += 1;
  view.setBigUint64(off, BigInt(input.channelId), true);
  off += 8;
  prefix.set(uuidBytes, off);
  off += UUID_SIZE;
  view.setBigInt64(off, BigInt(input.appId), true);
  off += 8;
  view.setBigInt64(off, BigInt(input.chunk.x), true);
  off += 8;
  view.setBigInt64(off, BigInt(input.chunk.y), true);
  off += 8;
  view.setBigInt64(off, BigInt(input.chunk.z), true);
  off += 8;
  view.setUint32(off, input.maxDistance, true);
  off += 4;
  view.setUint16(off, payload.length, true);
  off += 2;
  prefix.set(payload, off);
  off += payload.length;
  view.setUint8(off, 1); // containsAuth

  const hmac = await signWithToken(ctx, prefix);

  const out = new Uint8Array(prefixLen + HMAC_SIZE + 8 + 1);
  out.set(prefix, 0);
  out.set(hmac, prefixLen);
  const tail = new DataView(out.buffer);
  tail.setBigUint64(prefixLen + HMAC_SIZE, ctx.gameTokenId, true);
  tail.setUint8(prefixLen + HMAC_SIZE + 8, (input.sequenceNumber ?? 0) & 0xff);
  return out;
}

// ---------------------------------------------------------------------------
// Downlink parsing (relay frame → UdpNotification objects)
// ---------------------------------------------------------------------------

interface SpatialParts {
  appId: string;
  chunkX: string;
  chunkY: string;
  chunkZ: string;
  distance: number;
  decayRate: number;
  uuid: string;
  payload: Uint8Array;
  sequenceNumber: number;
  epochMillis: string;
}

function stripNulls(value: string): string {
  return value.replace(/\0/g, '');
}

function parseSpatialParts(bytes: Uint8Array, view: DataView): SpatialParts {
  if (bytes.length < SPATIAL_HEADER_SIZE) {
    throw new Error(
      `Spatial message too short for header: ${bytes.length} < ${SPATIAL_HEADER_SIZE}`,
    );
  }
  let off = 1;
  const appId = view.getBigInt64(off, true);
  off += 8;
  const chunkX = view.getBigInt64(off, true);
  off += 8;
  const chunkY = view.getBigInt64(off, true);
  off += 8;
  const chunkZ = view.getBigInt64(off, true);
  off += 8;
  const distance = view.getUint8(off);
  off += 1;
  const decayRate = view.getUint8(off);
  off += 1;
  const containsAuth = view.getUint8(off) !== 0;
  off += 1;
  const uuid = stripNulls(
    textDecoder.decode(bytes.subarray(off, off + UUID_SIZE)),
  );
  off += UUID_SIZE;

  const tailBytes = containsAuth ? TAIL_AUTH_BYTES : TAIL_NO_AUTH_BYTES;
  let payload: Uint8Array;
  let sequenceNumber = 0;
  let epochMillis = 0n;
  if (bytes.length >= SPATIAL_HEADER_SIZE + tailBytes) {
    const payloadEnd = bytes.length - tailBytes;
    payload = bytes.subarray(off, payloadEnd);
    let tOff = payloadEnd;
    if (containsAuth) tOff += HMAC_SIZE;
    epochMillis = view.getBigInt64(tOff, true);
    sequenceNumber = view.getUint8(tOff + 8);
  } else {
    payload = bytes.subarray(off);
  }

  return {
    appId: appId.toString(),
    chunkX: chunkX.toString(),
    chunkY: chunkY.toString(),
    chunkZ: chunkZ.toString(),
    distance,
    decayRate,
    uuid,
    payload,
    sequenceNumber,
    epochMillis: epochMillis.toString(),
  };
}

function spatialCommon(p: SpatialParts) {
  return {
    appId: p.appId,
    chunkX: p.chunkX,
    chunkY: p.chunkY,
    chunkZ: p.chunkZ,
    distance: p.distance,
    decayRate: p.decayRate,
    uuid: p.uuid,
    sequenceNumber: p.sequenceNumber,
    epochMillis: p.epochMillis,
  };
}

function parseOne(bytes: Uint8Array): UdpNotification | null {
  if (bytes.length < 1) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const messageType = bytes[0];

  if (messageType === WireMessageType.GENERIC_ERROR_MESSAGE) {
    if (bytes.length < 3) return null;
    return {
      __typename: 'GenericErrorResponse',
      sequenceNumber: view.getUint8(1),
      errorCode: (UDP_ERROR_NAMES[view.getUint8(2)] ??
        'UNKNOWN_ERROR') as never,
    } as UdpNotification;
  }

  if (
    messageType === WireMessageType.CHANNEL_MESSAGE_NOTIFICATION ||
    messageType === WireMessageType.CHANNEL_AUDIO_NOTIFICATION
  ) {
    // [1B type][8B channelId][32B senderUuid][2B payloadLen][payload][8B epochMillis][1B seq]
    if (bytes.length < 1 + 8 + UUID_SIZE + 2) return null;
    let off = 1;
    const channelId = view.getBigUint64(off, true);
    off += 8;
    const uuid = stripNulls(
      textDecoder.decode(bytes.subarray(off, off + UUID_SIZE)),
    );
    off += UUID_SIZE;
    const payloadLen = view.getUint16(off, true);
    off += 2;
    if (bytes.length < off + payloadLen + 8 + 1) return null;
    const payload = bytes.subarray(off, off + payloadLen);
    off += payloadLen;
    const epochMillis = view.getBigUint64(off, true);
    off += 8;
    const sequenceNumber = view.getUint8(off);
    if (messageType === WireMessageType.CHANNEL_AUDIO_NOTIFICATION) {
      return {
        __typename: 'ChannelAudioNotification',
        channelId: channelId.toString(),
        uuid,
        audioData: encodeBase64(payload),
        sequenceNumber,
        epochMillis: epochMillis.toString(),
      } as UdpNotification;
    }
    return {
      __typename: 'ChannelMessageNotification',
      channelId: channelId.toString(),
      uuid,
      payload: encodeBase64(payload),
      sequenceNumber,
      epochMillis: epochMillis.toString(),
    } as UdpNotification;
  }

  if ((messageType & 0x80) === 0) {
    return null; // control opcodes (COMMAND_RECONNECT etc.) never reach the client
  }

  const p = parseSpatialParts(bytes, view);
  switch (messageType) {
    case WireMessageType.ACTOR_UPDATE_RESPONSE_2:
      return {
        __typename: 'ActorUpdateResponse',
        ...spatialCommon(p),
      } as UdpNotification;
    case WireMessageType.ACTOR_UPDATE_NOTIFICATION_2:
      return {
        __typename: 'ActorUpdateNotification',
        ...spatialCommon(p),
        state: encodeBase64(p.payload),
      } as UdpNotification;
    case WireMessageType.VOXEL_UPDATE_RESPONSE_2:
      return {
        __typename: 'VoxelUpdateResponse',
        ...spatialCommon(p),
      } as UdpNotification;
    case WireMessageType.VOXEL_UPDATE_NOTIFICATION_2: {
      if (p.payload.length < 10) return null;
      const pv = new DataView(
        p.payload.buffer,
        p.payload.byteOffset,
        p.payload.byteLength,
      );
      const stateLength = pv.getUint16(8, true);
      return {
        __typename: 'VoxelUpdateNotification',
        ...spatialCommon(p),
        voxelX: pv.getInt16(0, true),
        voxelY: pv.getInt16(2, true),
        voxelZ: pv.getInt16(4, true),
        voxelType: pv.getInt16(6, true),
        voxelState: encodeBase64(p.payload.subarray(10, 10 + stateLength)),
      } as UdpNotification;
    }
    case WireMessageType.CLIENT_AUDIO_NOTIFICATION_2:
      return {
        __typename: 'ClientAudioNotification',
        ...spatialCommon(p),
        audioData: encodeBase64(p.payload),
      } as UdpNotification;
    case WireMessageType.CLIENT_VIDEO_NOTIFICATION_2:
      return {
        __typename: 'ClientVideoNotification',
        ...spatialCommon(p),
        videoData: encodeBase64(p.payload),
      } as UdpNotification;
    case WireMessageType.ACTOR_LEFT_NOTIFICATION_2: {
      // [1B reason]; anything but 1 reads as STALE (0) per the contract.
      const { decayRate: _r, ...rest } = spatialCommon(p);
      return {
        __typename: 'ActorLeftNotification',
        ...rest,
        leftReason: p.payload.length >= 1 && p.payload[0] === 1 ? 1 : 0,
      } as UdpNotification;
    }
    case WireMessageType.CHUNK_CHANGED_NOTIFICATION: {
      const { decayRate: _r, uuid: _u, epochMillis: _e, ...rest } = spatialCommon(p);
      const updatedAtMs =
        p.payload.length >= 8
          ? new DataView(p.payload.buffer, p.payload.byteOffset, 8).getBigInt64(0, true).toString()
          : '0';
      return {
        __typename: 'ChunkChangedNotification',
        ...rest,
        updatedAtMs,
      } as UdpNotification;
    }
    case WireMessageType.CLIENT_TEXT_NOTIFICATION_2:
      return {
        __typename: 'ClientTextNotification',
        ...spatialCommon(p),
        text: stripNulls(textDecoder.decode(p.payload)),
      } as UdpNotification;
    case WireMessageType.CLIENT_EVENT_NOTIFICATION_2:
    case WireMessageType.SERVER_EVENT_NOTIFICATION_2: {
      if (p.payload.length < 2) return null;
      const pv = new DataView(
        p.payload.buffer,
        p.payload.byteOffset,
        p.payload.byteLength,
      );
      return {
        __typename:
          messageType === WireMessageType.CLIENT_EVENT_NOTIFICATION_2
            ? 'ClientEventNotification'
            : 'ServerEventNotification',
        ...spatialCommon(p),
        eventType: pv.getUint16(0, true),
        state: encodeBase64(p.payload.subarray(2)),
      } as UdpNotification;
    }
    case WireMessageType.SINGLE_ACTOR_MESSAGE: {
      const { distance: _d, decayRate: _r, ...rest } = spatialCommon(p);
      return {
        __typename: 'SingleActorMessageNotification',
        ...rest,
        payload: encodeBase64(p.payload),
      } as UdpNotification;
    }
    case WireMessageType.GENERIC_SPATIAL_1:
      return {
        __typename: 'GenericSpatialNotification',
        ...spatialCommon(p),
        payload: encodeBase64(p.payload),
      } as UdpNotification;
    default:
      return null;
  }
}

/**
 * Parse one complete server→client message (never a bundle) into the notification object the
 * `udpNotifications` subscription delivers, or `null` for a message that is not a
 * notification or cannot be read. HMACs are not checked here: a caller that verifies does it
 * first ({@link verifyWithToken}).
 */
export function parseNotification(bytes: Uint8Array): UdpNotification | null {
  try {
    return parseOne(bytes);
  } catch {
    return null;
  }
}

/**
 * Parse one relay BINARY frame (one Buddy datagram, possibly a
 * MESSAGE_BUNDLE) into notification objects. Unparseable inner messages are
 * skipped, mirroring the server-side bundle behavior.
 *
 * **This does not verify.** It reads the bytes and checks no HMAC, so it is for tools and
 * tests that only need the layout. {@link parsePlayerDatagram} verifies, and it is what the
 * binary relay transport reads a player's datagrams with.
 */
export function parseRelayFrame(bytes: Uint8Array): UdpNotification[] {
  if (bytes.length < 1) return [];

  if (bytes[0] === WireMessageType.MESSAGE_BUNDLE) {
    return walkBundleMembers(bytes, bytes.length);
  }

  // MESSAGE_BUNDLE_SIGNED (Buddy v0.30.0): the same framing, then 32 trailing
  // HMAC bytes over everything before them, keyed like a per-message client HMAC.
  // Members carry containsAuth = 0 and parseOne reads them as such. This function
  // strips the tail and walks without checking it (parsePlayerDatagram checks it).
  // Only a session that advertised BUNDLE_SIGNED receives these.
  if (bytes[0] === WireMessageType.MESSAGE_BUNDLE_SIGNED) {
    if (bytes.length <= 1 + HMAC_SIZE) return [];
    return walkBundleMembers(bytes, bytes.length - HMAC_SIZE);
  }

  try {
    const parsed = parseOne(bytes);
    return parsed ? [parsed] : [];
  } catch {
    return [];
  }
}


/** Walk `[u16 LE len][member]…` from offset 1 up to `end`, parsing each member. */
function walkBundleMembers(bytes: Uint8Array, end: number): UdpNotification[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: UdpNotification[] = [];
  let off = 1;
  while (off + 2 <= end) {
    const len = view.getUint16(off, true);
    off += 2;
    if (off + len > end) break;
    try {
      const parsed = parseOne(bytes.subarray(off, off + len));
      if (parsed) out.push(parsed);
    } catch {
      // skip unparseable bundle member
    }
    off += len;
  }
  return out;
}

// ---------------------------------------------------------------------------
// A player's own session: a whole datagram, verified
// ---------------------------------------------------------------------------

/** One message out of a datagram a player's own session was sent. */
export interface PlayerInbound {
  /** The notification, as the `udpNotifications` subscription delivers it. */
  notification: UdpNotification;
  /**
   * Whether an HMAC keyed with the player's token covered the message: its own, or the one
   * of the `MESSAGE_BUNDLE_SIGNED` it came in. State (every long-spatial notification) is
   * returned only verified. False for the two kinds of message that have no room for an
   * HMAC of their own and arrived outside a signed bundle: an error frame (`[3][seq][code]`)
   * and a channel notification (18, 36).
   */
  verified: boolean;
}

/** What {@link parsePlayerDatagram} read, and what it dropped. */
export interface PlayerDatagram {
  /** The messages to deliver, in the datagram's order. */
  messages: PlayerInbound[];
  /** Frames dropped because their HMAC did not verify (a signed bundle counts once). */
  hmacFailures: number;
  /** Frames dropped because they could not be read. */
  malformed: number;
  /**
   * Long-spatial notifications dropped because they carried no HMAC (`containsAuth` 0) and
   * were not inside a signed bundle. The realtime servers sign every long-spatial
   * notification they send a session, so one without a signature did not come from them.
   */
  unsigned: number;
}

function sliceView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Read one datagram a player's own session was sent, verifying with the player's token
 * what can be verified before returning it. `ctx` is the session's own context
 * ({@link createSignContext}: its `gameTokenId` and its app token). A frame that fails is
 * dropped and counted, never returned.
 *
 * - **`MESSAGE_BUNDLE_SIGNED` (30)**, sent to a session that advertised `BUNDLE_SIGNED`: one
 *   HMAC over the datagram, `HMAC-SHA256(key = the token, message = every byte before the
 *   HMAC || the token)`, checked once. A bundle that fails is dropped whole.
 * - **A long-spatial notification anywhere else** (alone, or a member of a
 *   `MESSAGE_BUNDLE`, 2) carries its own HMAC (`containsAuth` 1) before its 9-byte tail and
 *   is checked with it. One with no signature is dropped and counted (`unsigned`).
 * - **An error frame** (`[3][seq][code]`) and **a channel notification** (18, 36) have no
 *   room for an HMAC of their own. Each is returned either way, marked `verified` only when
 *   it was a member of a signed bundle: the realtime servers send a player's session every
 *   error frame alone, and a session that has not advertised `BUNDLE_SIGNED` its channel
 *   notifications plain.
 * - **Anything else** (a control frame, a fleet session's frames, an unknown type) is not a
 *   notification for a player and is skipped.
 *
 * This checks no app: the caller knows which app its session is in.
 */
export async function parsePlayerDatagram(
  ctx: RelaySignContext,
  datagram: Uint8Array,
): Promise<PlayerDatagram> {
  const out: PlayerDatagram = { messages: [], hmacFailures: 0, malformed: 0, unsigned: 0 };
  if (datagram.length === 0) {
    out.malformed += 1;
    return out;
  }
  const type = datagram[0];

  if (type === WireMessageType.MESSAGE_BUNDLE_SIGNED) {
    if (datagram.length <= 1 + HMAC_SIZE) {
      out.malformed += 1;
      return out;
    }
    const end = datagram.length - HMAC_SIZE;
    if (!(await verifyWithToken(ctx, datagram.subarray(0, end), datagram.subarray(end)))) {
      out.hmacFailures += 1;
      return out;
    }
    for (const member of playerBundleMembers(datagram, end, out)) {
      await readPlayerMember(ctx, member, true, out);
    }
    return out;
  }

  if (type === WireMessageType.MESSAGE_BUNDLE) {
    for (const member of playerBundleMembers(datagram, datagram.length, out)) {
      await readPlayerMember(ctx, member, false, out);
    }
    return out;
  }

  await readPlayerMember(ctx, datagram, false, out);
  return out;
}

/** The members of `[1B type]{[2B u16 length][member]}…` up to `end`. A truncated one ends the walk. */
function playerBundleMembers(bytes: Uint8Array, end: number, out: PlayerDatagram): Uint8Array[] {
  const view = sliceView(bytes);
  const members: Uint8Array[] = [];
  let off = BUNDLE_HEADER_BYTES;
  while (off < end) {
    if (off + BUNDLE_LENGTH_PREFIX_BYTES > end) {
      out.malformed += 1;
      break;
    }
    const len = view.getUint16(off, true);
    off += BUNDLE_LENGTH_PREFIX_BYTES;
    if (len === 0 || off + len > end) {
      out.malformed += 1;
      break;
    }
    members.push(bytes.subarray(off, off + len));
    off += len;
  }
  return members;
}

/**
 * One complete message: a member of a bundle, or a datagram that is not a bundle.
 * `inSignedBundle` says the bundle's own HMAC already vouched for it.
 */
async function readPlayerMember(
  ctx: RelaySignContext,
  message: Uint8Array,
  inSignedBundle: boolean,
  out: PlayerDatagram,
): Promise<void> {
  const type = message[0];

  if (
    type === WireMessageType.GENERIC_ERROR_MESSAGE ||
    type === WireMessageType.CHANNEL_MESSAGE_NOTIFICATION ||
    type === WireMessageType.CHANNEL_AUDIO_NOTIFICATION
  ) {
    // No room for an HMAC of its own: as good as the bundle it came in, and the caller is
    // told which (`verified`).
    const notification = parseNotification(message);
    if (notification) out.messages.push({ notification, verified: inSignedBundle });
    else out.malformed += 1;
    return;
  }

  if ((type & 0x80) === 0) return; // not a notification: nothing a player's client reads

  if (message.length < SPATIAL_HEADER_SIZE + TAIL_NO_AUTH_BYTES) {
    out.malformed += 1;
    return;
  }
  let verified = inSignedBundle;
  if (message[SPATIAL_CONTAINS_AUTH_OFFSET] !== 0) {
    // Its own HMAC sits before the 9-byte tail, over the header and the payload.
    if (message.length < SPATIAL_HEADER_SIZE + TAIL_AUTH_BYTES) {
      out.malformed += 1;
      return;
    }
    const prefix = message.length - TAIL_AUTH_BYTES;
    const tag = message.subarray(prefix, prefix + HMAC_SIZE);
    if (!(await verifyWithToken(ctx, message.subarray(0, prefix), tag))) {
      out.hmacFailures += 1;
      return;
    }
    verified = true;
  }
  if (!verified) {
    out.unsigned += 1;
    return;
  }
  const notification = parseNotification(message);
  if (notification) out.messages.push({ notification, verified });
  // An unknown spatial type is skipped: the protocol grows by adding types.
}
