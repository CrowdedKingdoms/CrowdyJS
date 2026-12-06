import { print } from 'graphql';
import type { TypedDocumentNode } from '@graphql-typed-document-node/core';
import { createClient, type Client } from 'graphql-ws';
import type { SessionStore } from './session.js';
import type { CrowdyLogger } from './logger.js';
import { silentLogger } from './logger.js';
import { CrowdyRealtimeError } from './errors.js';
import { SOCKET_WENT_ELSEWHERE, socketWentElsewhere } from './no-redirect.js';
import { moveFromErrors } from './datacenter-redirect.js';
import type { LbCookieStore } from './lb-cookie-store.js';
import type { RealtimeMetrics } from './metrics.js';
import { payloadBytesOf } from './metrics.js';
import {
  UdpNotificationsDocument,
  type UdpNotificationsSubscription,
} from './generated/graphql.js';
import {
  BinaryRelayTransport,
  type BinaryRelaySendStats,
  type SpeakerLists,
  type SpeakerListsChange,
} from './binary-relay.js';
import { whyNotFollow } from './estate.js';
import { MAX_MEDIA_SPEAKERS, type RelaySignContext } from './binary-wire.js';
import { CROWDY_DEFAULT_WS_ORIGIN } from './default-origin.js';
import type { ChannelAudioNotification, GenericSpatialNotification } from './types.js';

/**
 * Lifecycle state of the realtime WebSocket connection, as reported by
 * {@link RealtimeClient.status} and {@link RealtimeClient.onStatus}.
 *
 * - `idle` — created but never connected; no socket open yet.
 * - `connecting` — opening the socket / performing the initial handshake.
 * - `connected` — the subscription is live and receiving notifications.
 * - `reconnecting` — the socket dropped (or a retry is in progress) while a
 *   connection is still desired; backoff is running and it will resubscribe.
 * - `disconnected` — intentionally closed (e.g. {@link RealtimeClient.disconnect}
 *   or the last subscriber unsubscribing).
 * - `failed` — a fatal, non-retryable error (e.g. not authenticated, or a
 *   non-retryable `RealtimeConnectionEvent` such as `APP_ID_REQUIRED`); it will
 *   not reconnect on its own.
 * - `inactive` — the replication server released the session because the player
 *   sent no gameplay input for the app's idle timeout
 *   (`App.effectiveIdleTimeoutSeconds`, 15 minutes unless the app sets its own).
 *   It will not reconnect on its own: call {@link RealtimeClient.connect} on the
 *   player's next input.
 */
export type RealtimeStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'failed'
  | 'inactive';

/**
 * Any single message delivered on the `udpNotifications` subscription — the
 * union of every spatial echo/fan-out notification plus `GenericErrorResponse`
 * and `RealtimeConnectionEvent`. This is the codegen-derived (canonical)
 * shape, narrowed to the non-null payload, plus
 * {@link GenericSpatialNotification}, which only the binary relay delivers;
 * discriminate the members by their `__typename`.
 */
export type UdpNotification =
  | NonNullable<UdpNotificationsSubscription['udpNotifications']>
  | GenericSpatialNotification;

/**
 * The members of {@link UdpNotification} that carry a `sequenceNumber` and can
 * therefore be correlated back to the send that produced them — the spatial
 * echoes/fan-out (actor/voxel/audio/text/event notifications and responses,
 * single-actor and channel messages) plus `GenericErrorResponse`. Excludes
 * `RealtimeConnectionEvent`, which has no sequence number.
 *
 * {@link RealtimeClient.waitForSequence} resolves with one of these when a
 * matching success arrives (it rejects instead when the match is a
 * `GenericErrorResponse`), which is what powers the `...AndWait` spatial sends.
 */
export type SpatialNotification = Extract<
  UdpNotification,
  { sequenceNumber: number }
>;

/**
 * Per-notification callbacks passed to `client.udp.subscribe(handlers, appId)`
 * (or `client.world(appId).subscribe`). Every handler is optional — supply
 * only the ones you care about. Each key maps a notification's GraphQL
 * `__typename` to its callback, except {@link any} and {@link error}, which are
 * special (see below).
 *
 * Handlers are dispatched synchronously as messages arrive, and exceptions
 * thrown inside one are caught and logged so a single bad handler can't tear
 * down the stream. For each notification {@link any} runs first, then the
 * matching typed handler.
 */
export interface UdpNotificationHandlers {
  /**
   * Another actor's position/state changed within your area of interest —
   * the spatial fan-out of someone else's `sendActorUpdate`. `state` is
   * base64-encoded actor state.
   */
  actorUpdate?: (notification: Extract<UdpNotification, { __typename?: 'ActorUpdateNotification' }>) => void;
  /**
   * Legacy handler for `ActorUpdateResponse`. Current game servers never emit
   * this type; the echo of your own actor update arrives as an
   * `ActorUpdateNotification` (see {@link actorUpdate}), which is what
   * `sendActorUpdateAndWait` correlates to via `sequenceNumber`. Retained for
   * backward compatibility.
   */
  actorUpdateResponse?: (notification: Extract<UdpNotification, { __typename?: 'ActorUpdateResponse' }>) => void;
  /**
   * A voxel changed within range — the fan-out of another client's voxel edit.
   * `voxelState` is base64-encoded.
   */
  voxelUpdate?: (notification: Extract<UdpNotification, { __typename?: 'VoxelUpdateNotification' }>) => void;
  /**
   * Legacy handler for `VoxelUpdateResponse`. Current game servers never emit
   * this type; the echo of your own voxel update arrives as a
   * `VoxelUpdateNotification` (see {@link voxelUpdate}), which is what
   * `sendVoxelUpdateAndWait` correlates to via `sequenceNumber`. Retained for
   * backward compatibility.
   */
  voxelUpdateResponse?: (notification: Extract<UdpNotification, { __typename?: 'VoxelUpdateResponse' }>) => void;
  /**
   * A nearby client sent a voice/audio packet; `audioData` is base64-encoded
   * compressed audio (decode with {@link decodeBase64}).
   */
  audio?: (notification: Extract<UdpNotification, { __typename?: 'ClientAudioNotification' }>) => void;
  /** A nearby client sent a text/chat message (`text` is UTF-8). */
  /**
   * A nearby client sent one webcam video FRAGMENT; `videoData` is base64 of a
   * 6-byte fragment header plus a slice of the encoded frame. Feed the decoded
   * bytes to a `VideoFrameAssembler` (see `media/video-frames.ts`) to get frames.
   */
  video?: (notification: Extract<UdpNotification, { __typename?: 'ClientVideoNotification' }>) => void;
  /**
   * The server stopped considering an actor present (about five seconds after
   * its last update; never for a mere server migration). Emitted once. A later
   * `actorUpdate` for the same uuid is a rejoin.
   */
  actorLeft?: (notification: Extract<UdpNotification, { __typename?: 'ActorLeftNotification' }>) => void;
  /**
   * A chunk near you was replaced as a whole (a hub's or mod's `world.set_chunk`; Buddy
   * v0.45.0): read it again. `updatedAtMs` is the stored chunk's new `updatedAt`.
   */
  chunkChanged?: (notification: Extract<UdpNotification, { __typename?: 'ChunkChangedNotification' }>) => void;
  text?: (notification: Extract<UdpNotification, { __typename?: 'ClientTextNotification' }>) => void;
  /**
   * A nearby client emitted a custom client event (a client-defined
   * `eventType` with a base64 `state` payload).
   */
  clientEvent?: (notification: Extract<UdpNotification, { __typename?: 'ClientEventNotification' }>) => void;
  /**
   * A server-originated spatial event broadcast to a region (e.g. world or NPC
   * events), shaped like a client event (`eventType` + base64 `state`).
   */
  serverEvent?: (notification: Extract<UdpNotification, { __typename?: 'ServerEventNotification' }>) => void;
  /**
   * An app-defined spatial message (opcode 140, `GENERIC_SPATIAL_1`) from a nearby client or a
   * hub; `payload` is base64 and opaque to the server. **Binary relay only**
   * (`realtime: { binaryTransport: true }`): the GraphQL `udpNotifications` union has no member
   * for it, so on the GraphQL transport this never fires.
   */
  genericSpatial?: (notification: GenericSpatialNotification) => void;
  /**
   * A direct actor-to-actor message addressed specifically to you; `payload`
   * is base64. There is no sender echo, so this only ever arrives on the
   * recipient's subscription.
   */
  singleActorMessage?: (notification: Extract<UdpNotification, { __typename?: 'SingleActorMessageNotification' }>) => void;
  /**
   * A message broadcast on a channel (group) you're subscribed to; `payload`
   * is base64 and opaque to the server.
   */
  channelMessage?: (notification: Extract<UdpNotification, { __typename?: 'ChannelMessageNotification' }>) => void;
  /**
   * Channel audio (opcode 36) from another member of a channel you belong to;
   * `audioData` is base64 and opaque to the server (one `VoicePacketizer` packet
   * with the SDK voice helpers). The sender gets no echo. Arrives on the binary
   * relay and on the GraphQL transport alike.
   */
  channelAudio?: (notification: ChannelAudioNotification) => void;
  /**
   * An asynchronous error for a previously sent datagram. Correlate it to the
   * originating send via `sequenceNumber` and read `errorCode`
   * ({@link UdpErrorCode}) for the reason. The matching `...AndWait` promise
   * rejects on this; the handler still fires for observability.
   *
   * `verified` is true only when the refusal arrived over the binary relay inside a bundle
   * this client verified with the player's token. The realtime servers send a player's
   * session every refusal alone, as 3 bytes with no room for a signature, so today it is
   * false, as it is for every refusal on the GraphQL transport, where the Application API
   * is what the client trusts. A refusal settles the send whose sequence number it names
   * and changes nothing else in this client: not the connection, not the status, not the
   * token. Treat an unverified `TOKEN_EXPIRED` the same way: ask the Application API
   * (refresh the app token) and act on its answer.
   */
  genericError?: (
    notification: Extract<UdpNotification, { __typename?: 'GenericErrorResponse' }>,
    verified: boolean,
  ) => void;
  /**
   * A connection-lifecycle event from the game-api (handshake / auth /
   * routing), carrying `status`, `code`, `message`, and `retryable`. A
   * non-retryable event such as `code: 'APP_ID_REQUIRED'` means the
   * subscription was rejected and will not be retried automatically.
   */
  connectionEvent?: (notification: Extract<UdpNotification, { __typename?: 'RealtimeConnectionEvent' }>) => void;
  /**
   * SDK-level realtime failures surfaced as a {@link CrowdyRealtimeError}
   * (socket error, auth token cleared, subscription failed, wait timeout).
   * This is a **client-side** signal, not a server notification.
   */
  error?: (error: CrowdyRealtimeError) => void;
  /**
   * Catch-all invoked for **every** notification, before the specific typed
   * handler above. Handy for logging, metrics, or custom dispatch.
   */
  any?: (notification: UdpNotification) => void;
}

/**
 * Tuning options for {@link RealtimeClient} (the WebSocket subscription layer),
 * passed through from `CrowdyClient`'s `realtime` config. Every field is
 * optional and has a default.
 */
export interface RealtimeConfig {
  /**
   * WebSocket URL of the game-api GraphQL endpoint (e.g.
   * `wss://game.example.com/graphql`). Used when {@link wsEndpoint} is not set;
   * falls back to {@link CROWDY_DEFAULT_WS_ORIGIN} — the public CK API origin
   * for the tier this build was published for — when both are omitted.
   */
  wsUrl?: string;
  /** Alias for {@link wsUrl}; used only when {@link wsUrl} is not provided. */
  wsEndpoint?: string;
  /**
   * Maximum number of automatic reconnect attempts after the socket drops
   * before giving up. Defaults to `8`.
   */
  retryAttempts?: number;
  /**
   * Base delay in **milliseconds** for the exponential reconnect backoff (also
   * the upper bound of the random jitter added to each wait). Defaults to
   * `250`.
   */
  retryInitialDelayMs?: number;
  /**
   * Ceiling in **milliseconds** for the reconnect backoff, so the delay never
   * grows past this between attempts. Defaults to `5000`.
   */
  retryMaxDelayMs?: number;
  /**
   * Default time in **milliseconds** a `...AndWait` send waits for its matching
   * echo before timing out (overridable per call via
   * {@link RealtimeClient.waitForSequence}). Defaults to `5000`.
   */
  waitTimeoutMs?: number;
  /**
   * Ask where to connect, when the current instance stops answering.
   *
   * Under direct connect a client is pinned to ONE api instance, so a
   * reconnect loop against a dead or drained address never recovers — the
   * instance the URL names is gone. This is called after
   * {@link rediscoverAfterFailures} consecutive failures, and immediately when
   * the server says it is draining, to ask the load balancer for a new one.
   * The same idea as CrowdyCPP's `doAssign()` on Buddy's COMMAND_RECONNECT.
   *
   * Return null to keep the current URL (nothing better is available).
   * Omitting it entirely keeps the old behaviour: retry one URL forever.
   */
  rediscover?: (
    appId: string | null,
  ) => Promise<{ wsUrl?: string | null } | null>;
  /**
   * Consecutive connection failures before re-discovery. Defaults to `3`.
   *
   * Not 1: an instance is usually still there and a single failure is far
   * more often a blip than a dead server, and re-resolving on every blip
   * would move clients off healthy instances for no reason.
   */
  rediscoverAfterFailures?: number;
  /**
   * Called when the server directs this client to a specific instance, so the
   * owner can move the HTTP endpoint alongside the WebSocket.
   *
   * Moving one without the other splits a session across two instances, and
   * both the UDP proxy session and the relay worker are per-process — the
   * client would look connected and receive nothing.
   */
  onEndpointMove?: (target: { httpUrl: string; wsUrl: string }) => void;
  /** Optional logger for realtime diagnostics. Defaults to a silent logger. */
  logger?: CrowdyLogger;
  /**
   * Sticky-LB cookie jar shared with the game-api HTTP client. When set in
   * Node, the WebSocket upgrade forwards `cks_ga` so HTTP mutations and the
   * subscription land on the same game-api upstream.
   */
  lbCookieStore?: LbCookieStore;
  /**
   * WebSocket constructor for the graphql-ws connection. Defaults to the
   * platform's (with the sticky-LB cookie in Node). A grid program passes one
   * that relays over a MessagePort.
   */
  webSocketImpl?: unknown;
  /**
   * When true, spatial `sendActorUpdate` mutations are sent over the existing
   * graphql-transport-ws connection instead of HTTP POST. Requires an active
   * `udpNotifications` subscription on the same socket. Falls back to HTTP when
   * the socket is not connected.
   */
  wsUplinkMutations?: boolean;
  /**
   * When true, realtime traffic uses the game-api's **binary relay**
   * (`crowdy-relay-v1`): a raw WebSocket that carries complete client-signed
   * Buddy wire datagrams as BINARY frames in both directions, bypassing the
   * GraphQL send mutations + `udpNotifications` hot path entirely. Handlers
   * and `...AndWait` correlation behave identically. Falls back to the
   * GraphQL transport automatically when the relay endpoint is unavailable
   * (older servers). Discover server support via
   * `gameClientBootstrap.binaryRelayEnabled`.
   */
  binaryTransport?: boolean;
  /**
   * Absolute ws(s) URL of the binary relay endpoint. Defaults to the realtime
   * `wsUrl` with its path replaced by `/realtime` (the game-api default).
   */
  binaryRelayUrl?: string;
  /**
   * Binary relay only: pack the messages sent within {@link bundleWindowMs}
   * into one `MESSAGE_BUNDLE` datagram, the framing the server has always used
   * on the downlink and that Buddy v0.27.0+ accepts on the uplink. A lone
   * message goes out unwrapped, so a client sending one message per window
   * puts the same bytes on the wire as before. Flushed early when the next
   * message would not fit (1232 bytes), by {@link RealtimeClient.flushSends},
   * after every `...AndWait` send, and on disconnect. Defaults to `true`;
   * `false` is one datagram per message (CrowdyJS <= 17.0). The GraphQL
   * transport is unaffected: the proxy signs one message per mutation.
   */
  bundleSends?: boolean;
  /**
   * How long a pending bundle waits for more messages before it is flushed, in
   * **milliseconds**. Defaults to `1`. `0` flushes on the next macrotask, so
   * sends made in one synchronous burst still share a datagram. Ignored when
   * {@link bundleSends} is false.
   */
  bundleWindowMs?: number;
  /**
   * Binary relay only: ask the server to send this session its own spatial
   * voice and video (Buddy v0.48.0), for example to check capture by playing
   * back what came round. Defaults to `false`: from v0.48.0 a speaker is not
   * sent its own copy, which it does not need and which was billed as data out.
   * Channel audio never comes back to its speaker.
   */
  ownMediaEcho?: boolean;
}

/**
 * What a player's realtime client received and did not deliver, and the refusals it
 * received ({@link RealtimeClient.receiveStats}). The names are `FleetSession`'s.
 */
export interface RealtimeReceiveStats {
  /**
   * Binary relay only: frames dropped because their HMAC did not verify with the player's
   * token (a signed bundle counts once).
   */
  hmacFailures: number;
  /** Binary relay only: frames dropped because they could not be read. */
  malformed: number;
  /**
   * Binary relay only: long-spatial notifications dropped because they carried no
   * signature and were not inside a signed bundle.
   */
  unsigned: number;
  /**
   * Notifications dropped because they named another app than the one this client is
   * subscribed for, on either transport. A realtime client is in one app, so state or a
   * communication of another app is not its own, however it was signed. Anything but 0 is
   * worth reporting to Crowded Kingdoms.
   */
  wrongApp: number;
  /** `GenericErrorResponse`s received, verified or not. */
  errorsReceived: number;
  /** Of those, `UNAUTHORIZED`. */
  unauthorizedReceived: number;
  /** Of `errorsReceived`, those that nothing verified (see `genericError`'s `verified`). */
  unverifiedErrorsReceived: number;
}

interface PendingWait {
  resolve(notification: SpatialNotification): void;
  reject(error: CrowdyRealtimeError): void;
  /** Unset until the wait is started: see {@link RealtimeClient.expectSequence}. */
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * A wait for one sequence number, registered before its send and started after
 * it: see {@link RealtimeClient.expectSequence}.
 */
export interface SequenceWait {
  /** Settles with the matching notification, or rejects as {@link RealtimeClient.waitForSequence} does. */
  readonly promise: Promise<SpatialNotification>;
  /** Start the timeout. Idempotent; a no-op once the wait has settled. */
  start(): void;
  /** Drop the wait without settling it (its send failed). */
  cancel(): void;
}

/**
 * Manages the single WebSocket subscription to the game-api's
 * `udpNotifications` stream — the realtime layer behind `client.udp` and
 * `client.realtime`. It opens the socket lazily on the first {@link subscribe},
 * authenticates with the shared session token, scopes the session to one
 * `appId`, reconnects with jittered exponential backoff, re-reads the token and
 * resubscribes on reconnect, fans each notification out to the registered
 * {@link UdpNotificationHandlers}, and resolves `...AndWait` sends via
 * {@link waitForSequence}.
 *
 * The connection lifecycle is observable through {@link status} /
 * {@link onStatus} ({@link RealtimeStatus}). A realtime session is scoped to a
 * single app, so run one client per app (sharing the same token store) for a
 * player who is in multiple apps at once.
 *
 * You normally interact with this through `client.udp` / `client.realtime`
 * rather than constructing it directly.
 */
export class RealtimeClient {
  /** Mutable: re-discovery replaces it in place. */
  private wsUrl: string;
  /** The address graphql-ws was last handed to dial; what an opened socket is compared with. */
  private dialedWsUrl: string | null = null;
  private readonly logger: CrowdyLogger;
  private readonly retryAttempts: number;
  private readonly rediscover?: (
    appId: string | null,
  ) => Promise<{ wsUrl?: string | null } | null>;
  private readonly rediscoverAfterFailures: number;
  private readonly onEndpointMove?: (target: {
    httpUrl: string;
    wsUrl: string;
  }) => void;
  /** Consecutive failed connects; reset by a successful one. */
  private connectFailures = 0;
  /** Guards against several failing attempts all re-resolving at once. */
  private rediscovering: Promise<void> | null = null;
  /** A `WRONG_DATACENTER` move that was not followed has been logged. */
  private warnedMoveNotFollowed = false;
  private readonly retryInitialDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly waitTimeoutMs: number;
  private readonly lbCookieStore?: LbCookieStore;
  private readonly webSocketImplOverride?: unknown;
  private readonly wsUplinkMutations: boolean;
  private readonly binaryTransport: boolean;
  private readonly bundleSends: boolean;
  private readonly bundleWindowMs: number;
  private ownMediaEcho: boolean;
  private readonly speakers: SpeakerLists = { voice: null, video: null };
  /** Mutable alongside wsUrl: re-discovery moves both. */
  private binaryRelayUrl: string;
  private binaryRelay: BinaryRelayTransport | null = null;
  private binaryUnavailable = false;
  private client: Client | null = null;
  private release: (() => void) | null = null;
  private desired = false;
  private statusValue: RealtimeStatus = 'idle';
  private readonly statusListeners = new Set<(status: RealtimeStatus) => void>();
  private readonly subscribers = new Map<string, UdpNotificationHandlers>();
  private readonly pending = new Map<number, PendingWait[]>();
  private sessionEpochValue = 0;
  private nextSubscriberId = 1;
  // App this realtime session is scoped to. Sent in connectionParams so the
  // game-api only fans this app's spatial notifications to this subscription.
  // The game-api rejects subscriptions that arrive without it.
  private subscribedAppId: string | null = null;
  private opening: Promise<void> | null = null;
  private readonly received: RealtimeReceiveStats = {
    hmacFailures: 0,
    malformed: 0,
    unsigned: 0,
    wrongApp: 0,
    errorsReceived: 0,
    unauthorizedReceived: 0,
    unverifiedErrorsReceived: 0,
  };

  /**
   * @param config - Reconnect/timeout/endpoint tuning; see
   *   {@link RealtimeConfig}.
   * @param session - Shared session store. The client reads the Bearer token
   *   from it for the connection handshake and watches it for changes: clearing
   *   the token tears the connection down (emitting an `AUTH_CLEARED`
   *   {@link CrowdyRealtimeError}), while a token change made while connected
   *   forces a reconnect using the new token.
   * @param metrics - Optional traffic counters (`client.metrics`); each
   *   delivered notification is recorded once, regardless of subscriber count.
   */
  constructor(
    config: RealtimeConfig = {},
    private readonly session: SessionStore,
    private readonly metrics?: RealtimeMetrics,
  ) {
    // The tier's public origin, not localhost — see the note in client.ts.
    this.wsUrl =
      config.wsUrl ||
      config.wsEndpoint ||
      `${CROWDY_DEFAULT_WS_ORIGIN}/graphql`;
    this.rediscover = config.rediscover;
    this.rediscoverAfterFailures = config.rediscoverAfterFailures ?? 3;
    this.onEndpointMove = config.onEndpointMove;
    this.logger = config.logger ?? silentLogger;
    this.retryAttempts = config.retryAttempts ?? 8;
    this.retryInitialDelayMs = config.retryInitialDelayMs ?? 250;
    this.retryMaxDelayMs = config.retryMaxDelayMs ?? 5000;
    this.waitTimeoutMs = config.waitTimeoutMs ?? 5000;
    this.lbCookieStore = config.lbCookieStore;
    this.webSocketImplOverride = config.webSocketImpl;
    this.wsUplinkMutations = config.wsUplinkMutations === true;
    this.binaryTransport = config.binaryTransport === true;
    this.bundleSends = config.bundleSends ?? true;
    this.bundleWindowMs = config.bundleWindowMs ?? 1;
    this.ownMediaEcho = config.ownMediaEcho === true;
    this.binaryRelayUrl =
      config.binaryRelayUrl ?? deriveBinaryRelayUrl(this.wsUrl);

    this.session.onChange((token) => {
      if (!this.desired) return;
      if (!token) {
        this.disconnect();
        this.dispatchError(
          new CrowdyRealtimeError('Realtime disconnected because the session token was cleared', {
            code: 'AUTH_CLEARED',
            retryable: false,
          }),
        );
        return;
      }
      this.restart();
    });
  }

  /**
   * The current connection state.
   *
   * @returns The latest {@link RealtimeStatus}.
   */
  status(): RealtimeStatus {
    return this.statusValue;
  }

  /**
   * Subscribe to connection-state changes. The listener is invoked
   * **immediately** with the current status, then again on every transition.
   *
   * @param listener - Called with each new {@link RealtimeStatus}.
   * @returns An unsubscribe function that removes the listener.
   */
  onStatus(listener: (status: RealtimeStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.statusValue);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /**
   * Mark the connection as desired and open the subscription if it isn't
   * already open. You usually don't call this directly — {@link subscribe}
   * calls it for you; use it (or `client.realtime.connect()`) to pre-warm the
   * socket, and to come back after the status is `inactive` (the session was
   * released for idleness) once the player acts again.
   *
   * @throws {CrowdyRealtimeError} `AUTH_REQUIRED` if there is no session token.
   */
  connect(): void {
    this.desired = true;
    this.ensureSubscription();
  }

  /**
   * Close the socket and stop wanting a connection. Outstanding
   * {@link waitForSequence} promises are left intact (they will time out on
   * their own); use {@link close} to also reject those and drop all
   * subscribers. Safe to call when already disconnected.
   */
  disconnect(): void {
    this.desired = false;
    this.binaryRelay?.disconnect();
    this.release?.();
    this.release = null;
    this.client?.dispose();
    this.client = null;
    this.setStatus('disconnected');
  }

  /**
   * Fully tear down the client: {@link disconnect}, drop all notification
   * subscribers, and reject every outstanding {@link waitForSequence} promise
   * with a non-retryable {@link CrowdyRealtimeError}. Call this when disposing
   * the SDK instance.
   */
  close(): void {
    this.disconnect();
    this.subscribers.clear();
    this.rejectAllPending(new CrowdyRealtimeError('Realtime client closed', { retryable: false }));
  }

  /**
   * Register a set of {@link UdpNotificationHandlers} and ensure the realtime
   * connection is open, scoping the session to `appId`. The game-api requires
   * an app id and rejects an app-agnostic subscription with a
   * `RealtimeConnectionEvent` (`code: 'APP_ID_REQUIRED'`).
   *
   * Multiple handler sets can be registered at once; the returned function
   * unregisters this one, and the socket closes automatically once the last
   * subscriber unsubscribes.
   *
   * @param handlers - Callbacks for the notification types you care about.
   * @param appId - The app to scope this realtime session to (decimal id;
   *   coerced to a string). Required.
   * @returns An unsubscribe function that removes these handlers (and
   *   disconnects when none remain).
   */
  subscribe(handlers: UdpNotificationHandlers, appId: string): () => void {
    // appId is required by the type; guard for JS callers so a missing value
    // is sent as "no app" (cleanly rejected by the game-api) rather than the
    // literal string "undefined".
    this.subscribedAppId = appId != null ? String(appId) : null;
    const id = `s${this.nextSubscriberId++}`;
    this.subscribers.set(id, handlers);
    this.connect();
    return () => {
      this.subscribers.delete(id);
      if (this.subscribers.size === 0 && this.desired) {
        this.disconnect();
      }
    };
  }

  /**
   * Return a promise that resolves when a notification carrying the given
   * `sequenceNumber` arrives — the mechanism behind the `...AndWait` spatial
   * sends. Resolves with the matching {@link SpatialNotification}, or rejects
   * if that match is a `GenericErrorResponse` or the wait times out.
   *
   * @param sequenceNumber - The sequence number to wait for (as allocated by
   *   {@link SequenceAllocator} and stamped on the send).
   * @param timeoutMs - How long to wait before rejecting, in milliseconds.
   *   Defaults to the configured {@link RealtimeConfig.waitTimeoutMs}.
   * @returns The matching spatial notification.
   * @throws {CrowdyRealtimeError} `UDP_SEQUENCE_TIMEOUT` (retryable) on timeout,
   *   or carrying the server `errorCode` when the match is a
   *   `GenericErrorResponse`.
   */
  /**
   * Whether {@link RealtimeConfig.wsUplinkMutations} is enabled for this client.
   */
  wsUplinkEnabled(): boolean {
    return this.wsUplinkMutations;
  }

  /**
   * True when the graphql-transport-ws socket is open and can carry mutations.
   */
  wsUplinkReady(): boolean {
    return (
      this.wsUplinkMutations &&
      this.client != null &&
      this.release != null &&
      (this.statusValue === 'connected' || this.statusValue === 'connecting')
    );
  }

  /**
   * Execute a GraphQL mutation over the existing WebSocket (graphql-ws
   * `subscribe` message with a mutation operation). Same JSON protocol as HTTP.
   */
  executeMutation<TResult, TVariables extends Record<string, unknown>>(
    document: TypedDocumentNode<TResult, TVariables>,
    variables?: TVariables,
  ): Promise<TResult> {
    if (!this.client || !this.release) {
      return Promise.reject(
        new CrowdyRealtimeError('Realtime WebSocket is not connected', {
          code: 'WS_UPLINK_UNAVAILABLE',
          retryable: true,
        }),
      );
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const dispose = this.client!.subscribe(
        { query: print(document), variables },
        {
          next: (message) => {
            if (settled) return;
            settled = true;
            dispose();
            if (message.errors?.length) {
              // Move the connection, then reject. The caller still sees this
              // mutation fail -- a websocket mutation cannot be transparently
              // replayed the way an HTTP POST can, because the reply is
              // correlated to a subscription that is about to be torn down -- but
              // the NEXT one lands in the right datacenter instead of repeating
              // the refusal until something gives up.
              this.applyDatacenterRedirect(message.errors);
              reject(
                new CrowdyRealtimeError(
                  message.errors[0]?.message ?? 'GraphQL mutation failed',
                  {
                    code: 'WS_MUTATION_ERROR',
                    retryable: true,
                    cause: message.errors,
                  },
                ),
              );
              return;
            }
            if (!message.data) {
              reject(
                new CrowdyRealtimeError('GraphQL mutation returned no data', {
                  code: 'WS_MUTATION_EMPTY',
                  retryable: true,
                }),
              );
              return;
            }
            resolve(message.data as TResult);
          },
          error: (error) => {
            if (settled) return;
            settled = true;
            dispose();
            reject(
              error instanceof CrowdyRealtimeError
                ? error
                : new CrowdyRealtimeError('Realtime mutation failed', {
                    code: 'WS_MUTATION_FAILED',
                    retryable: true,
                    cause: error,
                  }),
            );
          },
          complete: () => {
            if (settled) return;
            settled = true;
            reject(
              new CrowdyRealtimeError('Realtime mutation completed without data', {
                code: 'WS_MUTATION_EMPTY',
                retryable: true,
              }),
            );
          },
        },
      );
    });
  }

  waitForSequence(
    sequenceNumber: number,
    timeoutMs = this.waitTimeoutMs,
  ): Promise<SpatialNotification> {
    const wait = this.expectSequence(sequenceNumber, timeoutMs);
    wait.start();
    return wait.promise;
  }

  /**
   * Register a wait for `sequenceNumber` now and start its clock later.
   *
   * An awaited send registers before it sends, so an echo that arrives before
   * the send's own response is not missed, and calls `start()` once the send has
   * been accepted: the time the send leg took (a lazy proxy-session open, the
   * binary relay's handshake) is then not taken from the echo's window.
   * {@link waitForSequence} is this with the clock started at once.
   *
   * @param sequenceNumber - The uint8 sequence the response will carry.
   * @param timeoutMs - How long to wait once started; defaults to
   *   {@link RealtimeConfig.waitTimeoutMs}.
   */
  expectSequence(
    sequenceNumber: number,
    timeoutMs = this.waitTimeoutMs,
  ): SequenceWait {
    let settled = false;
    let wait!: PendingWait;
    const promise = new Promise<SpatialNotification>((resolve, reject) => {
      wait = {
        resolve: (notification) => {
          settled = true;
          resolve(notification);
        },
        reject: (error) => {
          settled = true;
          reject(error);
        },
      };
    });
    // A rejection can land before the caller awaits (an error response racing
    // the send's own response); the caller still sees it through `promise`.
    promise.catch(() => undefined);
    const waits = this.pending.get(sequenceNumber) ?? [];
    waits.push(wait);
    this.pending.set(sequenceNumber, waits);
    return {
      promise,
      start: () => {
        if (settled || wait.timer !== undefined) return;
        wait.timer = setTimeout(() => {
          this.removePending(sequenceNumber, wait);
          wait.reject(
            new CrowdyRealtimeError(
              `Timed out waiting for UDP response sequence ${sequenceNumber}`,
              { code: 'UDP_SEQUENCE_TIMEOUT', retryable: true },
            ),
          );
        }, timeoutMs);
      },
      cancel: () => {
        if (wait.timer !== undefined) clearTimeout(wait.timer);
        settled = true;
        this.removePending(sequenceNumber, wait);
      },
    };
  }

  /**
   * How many times this client's realtime session has been established: every
   * transition into `connected` (the first connect, each reconnect) and every
   * move to another instance counts one. An awaited send compares it with the
   * epoch of its last confirmed response to know it is the first send of a new
   * session.
   */
  sessionEpoch(): number {
    return this.sessionEpochValue;
  }

  /**
   * Whether the binary relay transport is currently active and able to carry
   * spatial sends (socket open + handshake complete).
   */
  binarySendReady(): boolean {
    return (
      this.usingBinaryTransport() && this.binaryRelay?.isReady() === true
    );
  }

  /** Whether this client is configured (and still eligible) to use the relay. */
  usingBinaryTransport(): boolean {
    return this.binaryTransport && !this.binaryUnavailable;
  }

  /**
   * Put the binary relay's pending `MESSAGE_BUNDLE` on the wire now instead of
   * at the end of {@link RealtimeConfig.bundleWindowMs}. Call it at the end of
   * a frame when that frame's sends should not wait. No-op on the GraphQL
   * transport or when nothing is pending.
   */
  flushSends(): void {
    this.binaryRelay?.flushSends();
  }

  /**
   * Uplink counters of the binary relay (messages, frames, bundles, bytes,
   * drops), or `null` when the relay has not been created. These are a local
   * diagnostic, not a bill.
   */
  binaryRelayStats(): BinaryRelaySendStats | null {
    return this.binaryRelay?.stats() ?? null;
  }

  /**
   * What this client received and did not deliver, and the refusals it received, since it
   * was created. On the binary relay every datagram is checked with the player's token
   * before a handler runs, and no option turns that off: a frame that fails is dropped and
   * counted here (`hmacFailures`, `unsigned`, `malformed`). On both transports a
   * notification that names another app than the subscribed one is dropped and counted
   * (`wrongApp`). A local diagnostic: a count above 0 in `wrongApp`, `unsigned` or
   * `hmacFailures` is worth reporting to Crowded Kingdoms.
   */
  receiveStats(): RealtimeReceiveStats {
    return { ...this.received };
  }

  /**
   * Resolves once every datagram the binary relay has received so far has been verified
   * and its notifications delivered. For tests and tools: a game has no need to wait.
   */
  async settled(): Promise<void> {
    await this.binaryRelay?.settled();
  }

  /**
   * Start or stop asking for this player's own spatial voice and video, which
   * from Buddy v0.48.0 a speaker is not sent otherwise. Binary relay only; the
   * relay advertises the change at once, and a relay opened later starts with
   * it. The initial value is {@link RealtimeConfig.ownMediaEcho}.
   */
  setOwnMediaEcho(on: boolean): void {
    this.ownMediaEcho = on;
    this.binaryRelay?.setOwnMediaEcho(on);
  }

  /**
   * Change the speakers whose spatial voice and webcam video this player
   * receives (Buddy v0.49.0; see `udp.setSpeakers`). Binary relay only; a relay
   * opened later starts with the lists.
   */
  setSpeakers(change: SpeakerListsChange): void {
    for (const [kind, list] of [
      ['voice', change.voice],
      ['video', change.video],
    ] as const) {
      if (list && list.length > MAX_MEDIA_SPEAKERS) {
        throw new CrowdyRealtimeError(
          `A ${kind} speaker list names at most ${MAX_MEDIA_SPEAKERS} actors (got ${list.length}); the app's own number is gameClientBootstrap.max${kind === 'voice' ? 'Voice' : 'Video'}Speakers`,
          { code: 'SPEAKER_LIST_TOO_LONG' },
        );
      }
    }
    if (change.voice !== undefined) this.speakers.voice = change.voice ? [...change.voice] : null;
    if (change.video !== undefined) this.speakers.video = change.video ? [...change.video] : null;
    this.binaryRelay?.setSpeakers(change);
  }

  /**
   * Serialize (with the session signing context) and send one datagram over
   * the binary relay. Throws `BINARY_RELAY_UNAVAILABLE` when the relay is not
   * connected — callers fall back to the GraphQL mutation.
   */
  async sendBinaryFrame(
    serialize: (ctx: RelaySignContext) => Promise<Uint8Array>,
  ): Promise<boolean> {
    const relay = this.binaryRelay;
    const ctx = relay?.getSignContext();
    if (!relay || !ctx || !relay.isReady()) {
      throw new CrowdyRealtimeError('Binary relay is not connected', {
        code: 'BINARY_RELAY_UNAVAILABLE',
        retryable: true,
      });
    }
    const frame = await serialize(ctx);
    relay.sendFrame(frame);
    return true;
  }

  /**
   * Resolve once the binary relay is ready (or reject on timeout). Requires a
   * prior {@link subscribe} (the relay session is app-scoped).
   */
  async ensureBinaryReady(timeoutMs = 5000): Promise<boolean> {
    if (!this.usingBinaryTransport() || this.subscribedAppId == null) {
      return false;
    }
    this.desired = true;
    this.ensureSubscription();
    if (this.binarySendReady()) return true;
    return new Promise((resolve) => {
      const start = Date.now();
      const poll = setInterval(() => {
        if (this.binarySendReady()) {
          clearInterval(poll);
          resolve(true);
        } else if (
          Date.now() - start > timeoutMs ||
          !this.usingBinaryTransport()
        ) {
          clearInterval(poll);
          resolve(false);
        }
      }, 25);
    });
  }

  private ensureSubscription(): void {
    if (this.usingBinaryTransport()) {
      this.ensureBinarySubscription();
      return;
    }
    if (this.release) return;
    if (this.opening) return;

    const token = this.session.getToken();
    if (!token) {
      const error = new CrowdyRealtimeError('Must be authenticated to subscribe', {
        code: 'AUTH_REQUIRED',
        retryable: false,
      });
      this.setStatus('failed');
      this.dispatchError(error);
      throw error;
    }

    this.opening = this.openSubscription(token)
      .catch((error) => {
        const realtimeError =
          error instanceof CrowdyRealtimeError
            ? error
            : new CrowdyRealtimeError('Failed to open realtime subscription', {
                code: 'SUBSCRIPTION_FAILED',
                retryable: true,
                cause: error,
              });
        this.logger.error?.('Realtime subscription open failed', realtimeError);
        this.dispatchError(realtimeError);
        if (this.desired) {
          this.setStatus('reconnecting');
        } else {
          this.setStatus('failed');
        }
      })
      .finally(() => {
        this.opening = null;
      });
  }

  private async openSubscription(token: string): Promise<void> {
    if (this.lbCookieStore) {
      try {
        await this.lbCookieStore.primeFromGraphql({
          endpoint: this.wsUrl,
          token,
        });
      } catch (error) {
        // Sticky cookie is best-effort. Under game-api overload the prime
        // fetch often times out; throwing here used to surface as an uncaught
        // AbortError and kill Node load-test workers (all bots on that process).
        this.logger.warn?.(
          'LB cookie prime failed; continuing without sticky cookie',
          error,
        );
      }
    }

    this.setStatus('connecting');
    const webSocketImpl =
      this.webSocketImplOverride ??
      createStickyWebSocketImpl(this.lbCookieStore);
    this.client = createClient({
      // A function, not a string: graphql-ws calls it on every connect, so a
      // re-discovered address is picked up by the reconnect already in
      // flight rather than needing the client to be torn down and rebuilt.
      url: () => {
        // What the socket is asked to open, kept for the check when it opens: the client's
        // address can move in between (a re-discovery, a server's word), and a socket that
        // opened exactly where it was sent must not be judged by where the client is now.
        this.dialedWsUrl = this.wsUrl;
        return this.dialedWsUrl;
      },
      lazy: true,
      retryAttempts: this.retryAttempts,
      ...(webSocketImpl ? { webSocketImpl } : {}),
      connectionParams: () => {
        const currentToken = this.session.getToken();
        if (!currentToken) return {};
        const params: Record<string, string> = {
          Authorization: `Bearer ${currentToken}`,
        };
        if (this.subscribedAppId != null) params.appId = this.subscribedAppId;
        // Browser clients: hint game-api to put this session on the foreground
        // AOI emit budget (HUD). Node loadtest bots omit this and stay on the
        // background rate. Belts-and-suspenders with User-Agent detection.
        if (typeof globalThis !== 'undefined' && (globalThis as { window?: unknown }).window) {
          params.preferForeground = '1';
          params.clientKind = 'browser';
        }
        return params;
      },
      retryWait: async (retries) => {
        this.setStatus('reconnecting');
        const delay = Math.min(
          this.retryMaxDelayMs,
          this.retryInitialDelayMs * 2 ** retries,
        );
        const jitter = Math.floor(Math.random() * this.retryInitialDelayMs);
        await new Promise((resolve) => setTimeout(resolve, delay + jitter));
      },
      on: {
        opened: (socket) => {
          // Before graphql-ws sends `connection_init`, which carries the Bearer token: a
          // socket that opened somewhere else than it was asked to is closed, and nothing
          // is sent on it (no-redirect.ts). 4499 is a close graphql-ws connects again after.
          if (!socketWentElsewhere(socket, this.dialedWsUrl ?? this.wsUrl)) return;
          try {
            (socket as { close?: (code?: number, reason?: string) => void }).close?.(4499, 'redirect not followed');
          } catch {
            /* already closed */
          }
          this.logger.warn?.(SOCKET_WENT_ELSEWHERE);
          this.connectFailures += 1;
          this.dispatchError(
            new CrowdyRealtimeError(SOCKET_WENT_ELSEWHERE, {
              code: 'WEBSOCKET_ERROR',
              retryable: false,
            }),
          );
        },
        connected: () => {
          this.connectFailures = 0;
          this.setStatus('connected');
        },
        closed: () => {
          if (this.desired) {
            this.setStatus('reconnecting');
          } else {
            this.setStatus('disconnected');
          }
        },
        error: (error) => {
          this.logger.error?.('Realtime WebSocket error', error);
          // Under direct connect the URL names one instance, so repeated
          // failures are evidence the instance is gone rather than that the
          // network is briefly unhappy. Retrying the same address forever
          // would leave the client permanently offline while the rest of the
          // fleet is healthy.
          this.connectFailures += 1;
          if (
            this.desired &&
            this.connectFailures >= this.rediscoverAfterFailures
          ) {
            void this.rediscoverEndpoint('repeated connection failures');
          }
          this.dispatchError(
            new CrowdyRealtimeError('Realtime WebSocket error', {
              code: 'WEBSOCKET_ERROR',
              retryable: true,
              cause: error,
            }),
          );
        },
      },
    });

    this.release = this.client.subscribe(
      { query: print(UdpNotificationsDocument) },
      {
        next: (message) => {
          const data = message.data as UdpNotificationsSubscription | undefined;
          const notification = data?.udpNotifications;
          if (notification) this.dispatch(notification);
          if (message.errors?.length) {
            // A redirect arriving over the subscription is acted on immediately
            // rather than counted as a failure. The generic path waits for
            // `rediscoverAfterFailures` consecutive connect failures before it
            // moves, which is right when the SDK is guessing that something is
            // wrong -- and wrong here, because the server has just said exactly
            // what is wrong and exactly where to go. Waiting would cost three
            // reconnects to a datacenter that has already refused us once.
            if (this.applyDatacenterRedirect(message.errors)) return;
            this.dispatchError(
              new CrowdyRealtimeError(message.errors[0]?.message ?? 'Subscription error', {
                code: 'SUBSCRIPTION_ERROR',
                retryable: true,
                cause: message.errors,
              }),
            );
          }
        },
        error: (error) => {
          this.setStatus('failed');
          this.dispatchError(
            new CrowdyRealtimeError('Realtime subscription failed', {
              code: 'SUBSCRIPTION_FAILED',
              retryable: true,
              cause: error,
            }),
          );
        },
        complete: () => {
          this.release = null;
          if (this.desired) {
            this.setStatus('reconnecting');
            this.ensureSubscription();
          }
        },
      },
    );
  }

  private ensureBinarySubscription(): void {
    const token = this.session.getToken();
    if (!token) {
      const error = new CrowdyRealtimeError('Must be authenticated to subscribe', {
        code: 'AUTH_REQUIRED',
        retryable: false,
      });
      this.setStatus('failed');
      this.dispatchError(error);
      throw error;
    }
    if (this.subscribedAppId == null) {
      this.setStatus('failed');
      this.dispatchError(
        new CrowdyRealtimeError(
          'The binary relay requires an appId-scoped subscription',
          { code: 'APP_ID_REQUIRED', retryable: false },
        ),
      );
      return;
    }

    if (!this.binaryRelay) {
      this.binaryRelay = new BinaryRelayTransport(
        {
          url: this.binaryRelayUrl,
          retryAttempts: this.retryAttempts,
          retryInitialDelayMs: this.retryInitialDelayMs,
          retryMaxDelayMs: this.retryMaxDelayMs,
          logger: this.logger,
          bundleSends: this.bundleSends,
          bundleWindowMs: this.bundleWindowMs,
          ownMediaEcho: this.ownMediaEcho,
          speakers: { ...this.speakers },
        },
        {
          getToken: () => this.session.getToken(),
          onNotification: (notification, verified) => this.dispatch(notification, verified),
          onDropped: (dropped) => {
            this.countDropped('hmacFailures', dropped.hmacFailures);
            this.countDropped('malformed', dropped.malformed);
            this.countDropped('unsigned', dropped.unsigned);
          },
          onError: (error) => this.dispatchError(error),
          onStatus: (status) => {
            if (status === 'inactive') this.desired = false;
            if (status === 'disconnected' && this.desired) return;
            this.setStatus(status);
          },
          onUnavailable: () => {
            void this.handleBinaryRelayUnavailable();
          },
          onReconnectDirective: (target) => {
            this.onRelayReconnectDirective(target);
          },
        },
      );
    }
    this.binaryRelay.connect(this.subscribedAppId);
  }

  private restart(): void {
    if (this.usingBinaryTransport()) {
      this.binaryRelay?.restart();
      if (!this.binaryRelay) this.ensureSubscription();
      return;
    }
    this.release?.();
    this.release = null;
    this.client?.dispose();
    this.client = null;
    this.ensureSubscription();
  }

  /**
   * Ask discovery for a different instance and reconnect to it.
   *
   * Coalesced: several failing attempts arriving together must not produce
   * several discovery calls, which would spread one client's reconnect across
   * several instances and defeat the point of being pinned to one.
   *
   * Never throws. Discovery being unreachable is not worse than the situation
   * that prompted the call, and the existing backoff keeps retrying the URL we
   * already have.
   */
  private async rediscoverEndpoint(
    reason: string,
    opts: { moveNow?: boolean } = {},
  ): Promise<void> {
    if (!this.rediscover) return;
    if (this.rediscovering) return this.rediscovering;

    this.rediscovering = (async () => {
      try {
        const next = await this.rediscover!(this.subscribedAppId);
        const wsUrl = next?.wsUrl;
        if (!wsUrl || wsUrl === this.wsUrl) {
          this.logger.debug?.(
            `Re-discovery (${reason}) returned no new endpoint; staying on ${this.wsUrl}`,
          );
          return;
        }
        this.logger.warn?.(
          `Re-discovery (${reason}): moving realtime from ${this.wsUrl} to ${wsUrl}`,
        );
        this.wsUrl = wsUrl;
        this.binaryRelayUrl = deriveBinaryRelayUrl(wsUrl);
        this.connectFailures = 0;
        this.sessionEpochValue += 1;
        // The graphql-ws client reads its URL through a function, so the
        // reconnect already in flight picks this up. The binary relay holds
        // its URL at construction, so it has to be rebuilt.
        this.restartBinaryRelay();
        // A move the SERVER asked for has no reconnect in flight: the old socket
        // is open and stays open. HTTP has already moved, so the socket must
        // follow now rather than when the draining instance finally stops.
        if (opts.moveNow) this.restartGraphqlSubscription();
      } catch (error) {
        this.logger.warn?.(
          `Re-discovery (${reason}) failed; continuing with ${this.wsUrl}`,
          error,
        );
      } finally {
        this.rediscovering = null;
      }
    })();
    return this.rediscovering;
  }

  /**
   * Move to the instance the server named.
   *
   * The difference from re-discovery is who chose the destination: here the
   * server did, because it is shedding load or draining, so there is no
   * discovery round trip and no reason to consult the rediscover callback. The
   * binary relay has already refused any target outside this estate.
   */
  /**
   * Follow an HTTP redirect that has already happened.
   *
   * Called when a GraphQL call was refused with `WRONG_DATACENTER` and the
   * transport moved itself. The websocket has to follow in the same step or the
   * session is split across two DATACENTERS rather than merely two instances —
   * strictly worse than the split this file already guards against, because the
   * subscription would be talking to a datacenter that holds none of the app's
   * shards and will refuse it too.
   *
   * Idempotent: moving to the URL already in use returns without touching the
   * connection, so a burst of refused calls produces one move rather than one
   * reconnect each.
   */
  /**
   * Act on a `WRONG_DATACENTER` carried in a websocket `errors[]`.
   *
   * @returns true when the connection was moved, so the caller can skip
   *   reporting the error as an ordinary failure.
   */
  private applyDatacenterRedirect(
    errors: readonly unknown[] | null | undefined,
  ): boolean {
    const move = moveFromErrors(
      errors as readonly { extensions?: Record<string, unknown> }[],
    );
    if (!move) return false;
    // The one rule for an address a server names (`whyNotFollow`): this move takes the
    // websocket and, through `onEndpointMove`, the requests, with the token on both. An
    // address that fails it is not followed, and the refusal is reported as it is.
    const why =
      whyNotFollow(this.wsUrl, move.applicationApiUrl) ??
      (move.applicationApiWsUrl ? whyNotFollow(this.wsUrl, move.applicationApiWsUrl) : null);
    if (why) {
      if (!this.warnedMoveNotFollowed) {
        this.warnedMoveNotFollowed = true;
        this.logger.warn?.(
          `A WRONG_DATACENTER refusal named an address the realtime connection did not follow: ${why}. Staying on ${this.wsUrl}.`,
        );
      }
      return false;
    }
    const before = this.wsUrl;
    this.moveToDatacenter({
      httpUrl: move.applicationApiUrl,
      wsUrl: move.applicationApiWsUrl ?? null,
      datacenter: move.appDatacenter,
    });
    return this.wsUrl !== before;
  }

  moveToDatacenter(target: {
    httpUrl: string;
    wsUrl?: string | null;
    datacenter?: string;
    /** Why, for the log, when the move is not a datacenter's. */
    reason?: string;
    /**
     * Reopen a live GraphQL subscription at the new address now. For a move the client
     * makes because its requests got no answer: the socket may still be open on the
     * instance it leaves, and the UDP proxy session its sends use is on the instance the
     * requests go to.
     */
    reopen?: boolean;
  }): void {
    const wsUrl = target.wsUrl || httpToWebsocketUrl(target.httpUrl);
    if (!wsUrl) return;
    const before = this.wsUrl;
    this.moveToDirectedEndpoint({
      httpUrl: target.httpUrl,
      wsUrl,
      reason:
        target.reason ??
        (target.datacenter
          ? `app is served from '${target.datacenter}'`
          : 'app is served from another datacenter'),
    });
    if (target.reopen && this.wsUrl !== before) this.restartGraphqlSubscription();
  }

  /** The app the realtime session is subscribed for, or `null` before the first subscribe. */
  appId(): string | null {
    return this.subscribedAppId;
  }

  /**
   * Use `wsUrl` for whatever this client opens next, without closing anything. For the
   * address a token refresh answers: requests and the realtime connection move together, so
   * this answers `false`, and changes nothing, while a realtime connection is wanted (open,
   * opening or reconnecting). The caller then leaves its requests where they are too: a
   * live connection is moved by the instance's own word that it is draining, which brings
   * the requests along.
   *
   * @returns Whether the address was taken.
   */
  followEndpoint(wsUrl: string): boolean {
    if (this.desired) return false;
    if (!wsUrl || wsUrl === this.wsUrl) return true;
    this.wsUrl = wsUrl;
    this.binaryRelayUrl = deriveBinaryRelayUrl(wsUrl);
    this.connectFailures = 0;
    this.sessionEpochValue += 1;
    // A relay that was closed holds the address it was built with: the next open builds one.
    if (this.binaryRelay) {
      try {
        this.binaryRelay.disconnect();
      } catch {
        // Already closed.
      }
      this.binaryRelay = null;
    }
    return true;
  }

  /**
   * The relay asked this client to move. A draining instance's request also ends
   * the balancer affinity: the cookie still names the instance that is going
   * away, and a later balancer request carrying it would be routed back there.
   */
  private onRelayReconnectDirective(target: {
    httpUrl: string;
    wsUrl: string;
    reason: string;
  }): void {
    if (target.reason === 'draining') this.lbCookieStore?.clear();
    this.moveToDirectedEndpoint(target);
  }

  /**
   * Reopen the GraphQL websocket against the current URL. Only for a move the
   * server asked for: the socket is still open, so nothing else would make it
   * follow HTTP to the new instance.
   */
  private restartGraphqlSubscription(): void {
    if (this.usingBinaryTransport() || !this.client) return;
    this.release?.();
    this.release = null;
    this.client.dispose();
    this.client = null;
    if (this.desired) this.ensureSubscription();
  }

  private moveToDirectedEndpoint(target: {
    httpUrl: string;
    wsUrl: string;
    reason: string;
  }): void {
    if (target.wsUrl === this.wsUrl) return;
    this.logger.warn?.(
      `Server-directed move (${target.reason}): realtime from ${this.wsUrl} to ${target.wsUrl}`,
    );
    this.wsUrl = target.wsUrl;
    this.binaryRelayUrl = deriveBinaryRelayUrl(target.wsUrl);
    this.connectFailures = 0;
    this.sessionEpochValue += 1;
    // HTTP has to follow, or the session is split across two instances and the
    // client looks connected while receiving nothing.
    this.onEndpointMove?.({ httpUrl: target.httpUrl, wsUrl: target.wsUrl });
    this.restartBinaryRelay();
  }

  /** Drop the relay so the next subscribe builds one against the new URL. */
  /**
   * The binary relay could not be established. Try to move before degrading.
   *
   * Under direct connect the relay URL names ONE instance, so "the relay is
   * unavailable" usually means that instance is gone — not that the relay is
   * unavailable anywhere. Falling straight back to GraphQL used to be the only
   * response, and it fails for the same reason: the GraphQL websocket points at
   * the same dead host. The client then sat retrying a dead hostname while the
   * rest of the fleet was healthy.
   *
   * So ask for a new endpoint first. If one arrives, rediscoverEndpoint has
   * already rebuilt the relay against it and there is nothing to degrade.
   */
  private async handleBinaryRelayUnavailable(): Promise<void> {
    if (this.rediscover) {
      const previous = this.wsUrl;
      await this.rediscoverEndpoint('binary relay unavailable');
      if (this.wsUrl !== previous) {
        // Moved. binaryUnavailable was never set, so restartBinaryRelay has
        // already stood the relay back up on the new instance.
        this.logger.warn?.(
          'Binary relay moved to a new instance after being unavailable',
        );
        return;
      }
    } else {
      // Worth saying out loud: without a rediscover callback there is nothing
      // this client can do about a dead instance, and the symptom (a session
      // that never carries anything) does not point at the cause.
      this.logger.warn?.(
        'Binary relay unavailable and no `realtime.rediscover` is configured, ' +
          'so this client cannot move to another instance. Wire one if the ' +
          'endpoint came from mintAppToken under direct connect.',
      );
    }

    this.binaryUnavailable = true;
    this.logger.warn?.(
      'Binary relay unavailable; falling back to the GraphQL realtime transport',
    );
    this.dispatchError(
      new CrowdyRealtimeError(
        'Binary relay unavailable; using GraphQL transport',
        { code: 'BINARY_RELAY_UNAVAILABLE', retryable: true },
      ),
    );
    if (this.desired) this.ensureSubscription();
  }

  private restartBinaryRelay(): void {
    if (!this.binaryRelay) return;
    try {
      this.binaryRelay.disconnect();
    } catch {
      // Already closing; the point is only that it stops using the old URL.
    }
    this.binaryRelay = null;
    if (this.desired && this.binaryTransport && !this.binaryUnavailable) {
      this.ensureBinarySubscription();
    }
  }

  /**
   * Count frames that were dropped, and say so in the log at the first one and at every
   * doubling of the count. The log names the counter and the count, and nothing a frame
   * carried.
   */
  private countDropped(counter: 'hmacFailures' | 'malformed' | 'unsigned' | 'wrongApp', by: number): void {
    if (by <= 0) return;
    const before = this.received[counter];
    const after = before + by;
    this.received[counter] = after;
    if (counter === 'malformed') return;
    // The first, and each time the count passes a power of two.
    if (before === 0 || Math.floor(Math.log2(after)) > Math.floor(Math.log2(before))) {
      this.logger.warn?.(
        `Realtime dropped what it was sent (${counter} is now ${after}); a count above 0 is worth reporting to Crowded Kingdoms`,
      );
    }
  }

  /**
   * Whether a notification names another app than the one this client is subscribed for.
   * The Application API applies the same rule to the GraphQL subscription: a notification
   * with no app (a refusal, a channel message, a connection event) is for the session.
   */
  private namesAnotherApp(notification: UdpNotification): boolean {
    const subscribed = this.subscribedAppId;
    if (subscribed == null) return false;
    const named = (notification as { appId?: unknown }).appId;
    if (named === null || named === undefined) return false;
    try {
      return BigInt(named as string | number | bigint) !== BigInt(subscribed);
    } catch {
      return false; // an app id that is not a number says nothing either way
    }
  }

  /**
   * `verified` is what the binary relay transport found (see `PlayerInbound.verified`). The
   * GraphQL transport verifies nothing itself, so it is false there.
   */
  private dispatch(notification: UdpNotification, verified = false): void {
    // Another app's state or communication is not this client's, however it was signed: it
    // settles no awaited send and reaches no handler.
    if (this.namesAnotherApp(notification)) {
      this.countDropped('wrongApp', 1);
      return;
    }
    if (notification.__typename === 'GenericErrorResponse') {
      this.received.errorsReceived += 1;
      if ((notification.errorCode as string) === 'UNAUTHORIZED') this.received.unauthorizedReceived += 1;
      if (!verified) this.received.unverifiedErrorsReceived += 1;
    }
    this.metrics?.recordReceived(
      notificationKind(notification.__typename),
      payloadBytesOf(notification as Record<string, unknown>),
    );
    // A refusal settles the awaited send whose sequence number it names, verified or not:
    // the realtime servers send a player's session every refusal alone and unsigned. It
    // changes nothing else here, whatever its code.
    this.resolvePending(notification);

    // The instance is going away on purpose. Move now rather than waiting to
    // fail: during a rolling deploy the server knows it is about to stop, and
    // a client that waits for the socket to drop loses the seconds between
    // the warning and the shutdown. Retryable, unlike the events below —
    // there IS somewhere else to go, which is the whole point of the signal.
    if (
      notification.__typename === 'RealtimeConnectionEvent' &&
      notification.code === SERVER_DRAINING_CODE
    ) {
      this.logger.warn?.(
        'Server is draining; re-discovering a realtime endpoint',
      );
      // The balancer cookie names the draining instance; without it the
      // discovery request is placed on one that is staying.
      this.lbCookieStore?.clear();
      void this.rediscoverEndpoint('server draining', { moveNow: true });
    }

    // A non-retryable connection event (e.g. APP_ID_REQUIRED, AUTH_REQUIRED)
    // means the server completed the subscription and resubscribing would just
    // be rejected again. Stop wanting the connection so the `complete` handler
    // doesn't immediately reopen it (lazy graphql-ws then closes the socket).
    // IDLE_TIMEOUT is final too, but not a failure: the player stopped playing.
    if (
      notification.__typename === 'RealtimeConnectionEvent' &&
      notification.retryable === false
    ) {
      this.desired = false;
      this.setStatus(
        notification.code === IDLE_TIMEOUT_CODE ? 'inactive' : 'failed',
      );
    }

    for (const handlers of [...this.subscribers.values()]) {
      try {
        handlers.any?.(notification);
        switch (notification.__typename) {
          case 'ActorUpdateNotification':
            handlers.actorUpdate?.(notification);
            break;
          case 'ActorUpdateResponse':
            handlers.actorUpdateResponse?.(notification);
            break;
          case 'VoxelUpdateNotification':
            handlers.voxelUpdate?.(notification);
            break;
          case 'VoxelUpdateResponse':
            handlers.voxelUpdateResponse?.(notification);
            break;
          case 'ClientAudioNotification':
            handlers.audio?.(notification);
            break;
          case 'ClientVideoNotification':
            handlers.video?.(notification);
            break;
          case 'ActorLeftNotification':
            handlers.actorLeft?.(notification);
            break;
          case 'ChunkChangedNotification':
            handlers.chunkChanged?.(notification);
            break;
          case 'ClientTextNotification':
            handlers.text?.(notification);
            break;
          case 'ClientEventNotification':
            handlers.clientEvent?.(notification);
            break;
          case 'ServerEventNotification':
            handlers.serverEvent?.(notification);
            break;
          case 'GenericSpatialNotification':
            handlers.genericSpatial?.(notification);
            break;
          case 'SingleActorMessageNotification':
            handlers.singleActorMessage?.(notification);
            break;
          case 'ChannelMessageNotification':
            handlers.channelMessage?.(notification);
            break;
          case 'ChannelAudioNotification':
            handlers.channelAudio?.(notification);
            break;
          case 'GenericErrorResponse':
            handlers.genericError?.(notification, verified);
            break;
          case 'RealtimeConnectionEvent':
            handlers.connectionEvent?.(notification);
            break;
        }
      } catch (error) {
        this.logger.error?.('Realtime notification handler threw', error);
      }
    }
  }

  private resolvePending(notification: UdpNotification): void {
    if (!('sequenceNumber' in notification)) return;
    const waits = this.pending.get(notification.sequenceNumber);
    if (!waits?.length) return;
    this.pending.delete(notification.sequenceNumber);

    for (const wait of waits) {
      clearTimeout(wait.timer);
      if (notification.__typename === 'GenericErrorResponse') {
        wait.reject(
          new CrowdyRealtimeError(`UDP request failed: ${notification.errorCode}`, {
            code: notification.errorCode,
            retryable: false,
          }),
        );
      } else {
        wait.resolve(notification);
      }
    }
  }

  private removePending(sequenceNumber: number, wait: PendingWait): void {
    const waits = this.pending.get(sequenceNumber);
    if (!waits) return;
    const next = waits.filter((candidate) => candidate !== wait);
    if (next.length) {
      this.pending.set(sequenceNumber, next);
    } else {
      this.pending.delete(sequenceNumber);
    }
  }

  private rejectAllPending(error: CrowdyRealtimeError): void {
    for (const waits of this.pending.values()) {
      for (const wait of waits) {
        clearTimeout(wait.timer);
        wait.reject(error);
      }
    }
    this.pending.clear();
  }

  private dispatchError(error: CrowdyRealtimeError): void {
    for (const handlers of [...this.subscribers.values()]) {
      handlers.error?.(error);
    }
  }

  private setStatus(status: RealtimeStatus): void {
    if (status === this.statusValue) return;
    this.statusValue = status;
    if (status === 'connected') this.sessionEpochValue += 1;
    for (const listener of [...this.statusListeners]) {
      listener(status);
    }
  }
}

/** GraphQL `__typename` → the handler-style kind name used by `client.metrics`. */
const NOTIFICATION_KINDS: Record<string, string> = {
  ActorUpdateNotification: 'actorUpdate',
  ActorUpdateResponse: 'actorUpdateResponse',
  VoxelUpdateNotification: 'voxelUpdate',
  VoxelUpdateResponse: 'voxelUpdateResponse',
  ClientAudioNotification: 'audio',
  ClientVideoNotification: 'video',
  ActorLeftNotification: 'actorLeft',
  ChunkChangedNotification: 'chunkChanged',
  ClientTextNotification: 'text',
  ClientEventNotification: 'clientEvent',
  ServerEventNotification: 'serverEvent',
  GenericSpatialNotification: 'genericSpatial',
  SingleActorMessageNotification: 'singleActorMessage',
  ChannelMessageNotification: 'channelMessage',
  ChannelAudioNotification: 'channelAudio',
  GenericErrorResponse: 'genericError',
  RealtimeConnectionEvent: 'connectionEvent',
};

function notificationKind(typename: string | undefined): string {
  if (!typename) return 'unknown';
  return NOTIFICATION_KINDS[typename] ?? typename;
}

/**
 * Emitted by an instance the control plane has asked to drain. Matches the
 * server's RealtimeConnectionEvent code so a rolling deploy can move clients
 * off before it stops, instead of dropping them and letting them find out.
 */
export const SERVER_DRAINING_CODE = 'SERVER_DRAINING';

/**
 * `RealtimeConnectionEvent.code` for a session the replication server released
 * because the player sent no gameplay input for the app's idle timeout. Not
 * retryable: the status becomes `inactive` and nothing reconnects on its own.
 */
export const IDLE_TIMEOUT_CODE = 'IDLE_TIMEOUT';

/**
 * The websocket form of an http(s) URL, keeping its path.
 *
 * A fallback only. `WRONG_DATACENTER` names `gameApiWsUrl` alongside
 * `gameApiUrl`, and the server's answer is the one to prefer — it knows about
 * ports and paths this cannot see. This exists so a server that someday omits it
 * degrades to a reasonable guess instead of leaving the websocket in the old
 * datacenter, which is the one outcome worse than guessing.
 */
function httpToWebsocketUrl(httpUrl: string): string | null {
  const trimmed = httpUrl?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('wss://') || trimmed.startsWith('ws://')) {
    return trimmed;
  }
  if (trimmed.startsWith('https://')) return `wss://${trimmed.slice(8)}`;
  if (trimmed.startsWith('http://')) return `ws://${trimmed.slice(7)}`;
  return null;
}

/** Default relay endpoint: the realtime wsUrl with its path set to /realtime. */
function deriveBinaryRelayUrl(wsUrl: string): string {
  try {
    const url = new URL(wsUrl);
    url.pathname = '/realtime';
    url.search = '';
    return url.toString();
  } catch {
    return wsUrl.replace(/\/graphql\/?($|\?)/, '/realtime$1');
  }
}

function isNodeRuntime(): boolean {
  return (
    typeof process !== 'undefined' &&
    typeof process.versions?.node === 'string'
  );
}

/**
 * Node `ws` does not send browser cookies on upgrade. When a sticky cookie jar
 * is configured, wrap `ws` so `cks_ga` rides on the handshake.
 */
function createStickyWebSocketImpl(
  lbCookieStore?: LbCookieStore,
): unknown | undefined {
  if (!lbCookieStore || !isNodeRuntime()) return undefined;
  const cookieStore = lbCookieStore;
  // Node `ws` accepts a third options arg with `headers`; DOM typings do not.
  const NodeWebSocket = WebSocket as unknown as {
    new (
      url: string,
      protocols?: string | string[],
      options?: { headers?: Record<string, string> },
    ): WebSocket;
  };
  return class StickyLbWebSocket extends NodeWebSocket {
    constructor(url: string, protocols?: string | string[]) {
      const cookie = cookieStore.headerValue();
      super(url, protocols, cookie ? { headers: { Cookie: cookie } } : undefined);
    }
  };
}
