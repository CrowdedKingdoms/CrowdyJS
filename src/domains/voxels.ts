import type { GraphQLClient } from '../client.js';
import { refusedOnlyForUnknownField, withoutField } from '../schema-floor.js';

import {
  ListVoxelsDocument,
  type ListVoxelsQuery,
  type ListVoxelsQueryVariables,
  ListVoxelUpdatesByDistanceDocument,
  type ListVoxelUpdatesByDistanceQuery,
  type ListVoxelUpdatesByDistanceQueryVariables,
  UpdateVoxelDocument,
  type UpdateVoxelMutation,
  type UpdateVoxelMutationVariables,
  VoxelUpdateHistoryDocument,
  type VoxelUpdateHistoryQuery,
  type VoxelUpdateHistoryQueryVariables,
  VoxelUpdateHistoryConnectionDocument,
  type VoxelUpdateHistoryConnectionQuery,
  type VoxelUpdateHistoryConnectionQueryVariables,
  RollbackVoxelUpdatesDocument,
  type RollbackVoxelUpdatesMutation,
  type RollbackVoxelUpdatesMutationVariables,
  VoxelUpdateCountDocument,
  type VoxelUpdateCountQuery,
  type VoxelUpdateCountQueryVariables,
  DeleteVoxelUpdatesDocument,
  type DeleteVoxelUpdatesMutation,
  type DeleteVoxelUpdatesMutationVariables,
} from '../generated/graphql.js';

/**
 * A page of {@link VoxelsAPI.listByDistance}: per-chunk groups of voxel edits, the
 * `centerCoordinate`, the `limit` and `skip` applied, and `completeThrough`.
 *
 * `completeThrough` is the time up to which the read is complete (Application API
 * v2.97.0): pass it as `since` on the next read, with no margin of your own. It is `null`
 * from an Application API before v2.97.0, which does not answer it: there, pass the newest
 * `createdAt` you have read, less a few seconds, as before.
 */
export type VoxelUpdatesByDistance = Omit<
  ListVoxelUpdatesByDistanceQuery['listVoxelUpdatesByDistance'],
  'completeThrough'
> & { completeThrough: string | null };

/** `listVoxelUpdatesByDistance` as an Application API before v2.97.0 takes it: no `completeThrough`. */
const ListVoxelUpdatesByDistanceBeforeCompleteThrough = withoutField(
  ListVoxelUpdatesByDistanceDocument,
  'listVoxelUpdatesByDistance',
  'completeThrough',
);

/**
 * The most `deleteVoxelUpdates` calls {@link VoxelsAPI.deleteUntilComplete} makes unless it
 * is given its own `maxCalls`.
 */
export const VOXEL_UPDATES_DELETE_MAX_CALLS = 40;

/**
 * What {@link VoxelsAPI.deleteUntilComplete} did, over all the calls it made.
 */
export interface VoxelUpdatesDeletion {
  /** As the calls answered it: true when nothing was removed and the numbers are what a removal would remove. */
  dryRun: boolean;
  /** Edits removed over all the calls (BigInt as a decimal string). In a dry run, the edits that match. */
  edits: string;
  /**
   * The sum of each call's `chunks`. A chunk that two calls removed edits from is counted in
   * both, so this can be more than the chunks that held a matching edit. A dry run makes one
   * call and its number is exact.
   */
  chunks: number;
  /** How many `deleteVoxelUpdates` calls were made. */
  calls: number;
  /**
   * True when the last call answered `complete`: no matching edit is left. False when
   * `maxCalls` was reached first: call again with the same input.
   */
  complete: boolean;
}

/**
 * Voxel-edit queries and mutations for an app's world on the **game-api**: list,
 * distance scans, history, rollback, single-voxel writes, and counting and
 * removing recorded edits. Exposed as `client.voxels`.
 *
 * A "voxel edit" is one row of the `voxel_updates` log (a {@link Voxel}): the
 * app / chunk / local position that changed, the new voxel type, an optional
 * base64 state blob, and who/when. `getChunk` applies these edits to the chunk it
 * returns, as entries of its `voxelStates`; the packed grid itself is written only
 * by `updateChunk` (see {@link ChunksAPI}). For high-frequency
 * realtime edits prefer the UDP path (`client.udp.sendVoxelUpdate(...)`); use
 * this API for authoritative reads, audit history, and administrative rollback.
 *
 * Coordinate & encoding conventions:
 * - **Chunk coordinates** are int64 **decimal strings**; **voxel positions**
 *   (`location`) and voxel types are app-defined signed 16-bit ints; an app on
 *   the 16x16x16 dense grid uses `0-15` per axis and types `0-255`.
 * - `appId` / `userId` are `BigInt` sent and received as decimal strings.
 * - Voxel `state` blobs are **base64-encoded** binary.
 *
 * Every method requires an authenticated session (a Bearer token set via
 * `client.auth.login()` or `client.setToken()`); an app-scoped token may only
 * touch its own app, otherwise {@link CrowdyGraphQLError} is thrown
 * (`UNAUTHENTICATED` / `FORBIDDEN`). {@link VoxelsAPI.update} additionally
 * requires the `update_voxel_data` runtime permission, and
 * {@link VoxelsAPI.rollback}, {@link VoxelsAPI.count}, {@link VoxelsAPI.delete}
 * and {@link VoxelsAPI.deleteUntilComplete} the `manage_apps` permission
 * (`SCOPE_MISSING` / `FORBIDDEN`).
 */
export class VoxelsAPI {
  /**
   * False once an Application API refused `completeThrough` as a field it does not have
   * (one before v2.97.0): from then on this client asks without it, for its lifetime.
   */
  private completeThroughServed = true;

  constructor(private gql: GraphQLClient) {}

  /**
   * List the recorded voxel edits of a single chunk, one per voxel position,
   * ordered by position, a page at a time (optionally only those at/after a
   * timestamp). Read-only.
   *
   * @param input - {@link ListVoxelsInput}: `appId`, chunk `coordinates`, an
   *   optional inclusive `since` lower time bound (only edits with
   *   `createdAt >= since`), and `limit` (1-65,536, the default) / `skip`
   *   paging (ck-api v2.67.0; before it the list was newest first and
   *   unbounded). A page shorter than `limit` is the last.
   * @returns The matching {@link Voxel} edits (each `state` blob
   *   base64-encoded).
   * @throws {CrowdyGraphQLError} `BAD_USER_INPUT` (a `limit` outside
   *   `1-65,536`), `UNAUTHENTICATED` / `FORBIDDEN`.
   */
  async list(
    input: ListVoxelsQueryVariables['input']
  ): Promise<ListVoxelsQuery['listVoxels']> {
    const data = await this.gql.request(ListVoxelsDocument, { input });
    return data.listVoxels;
  }

  /**
   * List recorded voxel edits for the chunks of a region, grouped per chunk and
   * paginated over chunks: a cube (`centerCoordinate` ± `maxDistance`, by
   * increasing distance) or a box between two corners (`lowChunk` and
   * `highChunk`, at most 4,913 chunks, by x, y, z; ck-api v2.67.0). It reads
   * the edit log alone, so it returns edits in chunks whose grid was never
   * stored. Read-only.
   *
   * **Keeping a region current with `since` (18.44.0, Application API v2.97.0).**
   * Read the region once without `since`. From then on pass the
   * `completeThrough` of the last read as `since`, and add no margin of your
   * own. `completeThrough` is the time before which every edit of the region
   * was readable when the read began, so nothing dated earlier can still appear.
   * The next read returns again the edits dated at or after it, which you
   * already hold. For a read of several pages, send every page with the same
   * `since` and keep the FIRST page's `completeThrough`. It moves on while
   * nobody edits, so a read of an unchanged region returns nothing.
   *
   * **Against an Application API before v2.97.0 `completeThrough` is `null`,
   * and the read works as it did.** The first read asks for the field; an older
   * API refuses a field it does not have, and this client then asks again
   * without it, once, and asks without it for the rest of its lifetime. There,
   * pass the newest `createdAt` you have read, less a few seconds: an edit's
   * `createdAt` is taken before the edit becomes readable, so a read from
   * exactly the newest time can miss an edit dated just before it and stored
   * just after.
   *
   * A read with `since` reports a new edit, an edit written again and a
   * reverted edit ({@link rollback} stamps the revert with its own time). It
   * cannot report an edit that is no longer there: edits a whole-chunk write
   * replaced (the chunk's own time moves, so read `chunks.byDistance` with its
   * `since`) and edits {@link delete} removed (read the region again after a
   * delete). Pages are cut over the chunks that hold edits, so read the region
   * again after such a removal that happened while its pages were read.
   *
   * @param input - {@link ListVoxelUpdatesByDistanceInput}: `appId`, the
   *   region, optional `limit` (max **chunks**, not voxels — default 1000) /
   *   `skip` (default 0), and an optional `since` lower time bound.
   * @returns A {@link VoxelUpdatesByDistance}: per-chunk groups of voxel
   *   edits, `centerCoordinate` (for a box, its middle chunk), the
   *   `limit`/`skip` applied, and `completeThrough` (`null` from an Application
   *   API before v2.97.0).
   * @throws {CrowdyGraphQLError} `BAD_USER_INPUT` (e.g. `maxDistance` outside
   *   `1-8`, or a box over 4,913 chunks), `UNAUTHENTICATED`, or `FORBIDDEN`.
   */
  async listByDistance(
    input: ListVoxelUpdatesByDistanceQueryVariables['input']
  ): Promise<VoxelUpdatesByDistance> {
    if (this.completeThroughServed) {
      try {
        const data = await this.gql.request(ListVoxelUpdatesByDistanceDocument, { input });
        return data.listVoxelUpdatesByDistance;
      } catch (error) {
        // Only the one refusal that says this API has no such field. Anything else is the
        // caller's to see: the read is not sent twice for it.
        if (!refusedOnlyForUnknownField(error, 'VoxelUpdatesByDistanceResponse', 'completeThrough')) {
          throw error;
        }
        this.completeThroughServed = false;
      }
    }
    const data = await this.gql.request(ListVoxelUpdatesByDistanceBeforeCompleteThrough, { input });
    return { ...data.listVoxelUpdatesByDistance, completeThrough: null };
  }

  /**
   * Record (upsert) a single voxel edit in the `voxel_updates` log for one chunk.
   * **Writes world state**; `getChunk` returns the edit in the chunk's
   * `voxelStates` (the packed grid is written only by `updateChunk`). Requires
   * voxel-edit permission for the target region: active app access, the
   * `update_voxel_data` tier permission, and `update_voxel_data` on the most
   * specific grid covering the chunk. A chunk no grid covers is refused, and so
   * is one only the app's world grid covers while its wilderness is closed.
   *
   * An edit that cannot be recorded within 5 seconds is refused `PLATFORM_BUSY`
   * and nothing is written (Application API v2.97.0): `platformBusyOf(error)`
   * reads it, with the wait the API names. Send the edit again after that wait.
   *
   * @param input - {@link UpdateVoxelInput}: `appId`, chunk `coordinates`, the
   *   local voxel `location` and the `voxelType` to write (app-defined
   *   int16s), and an optional base64 `state` blob (at most 1,024 bytes).
   * @returns The resulting {@link Voxel}.
   * @throws {CrowdyGraphQLError} `SCOPE_MISSING` / `FORBIDDEN` (missing
   *   `update_voxel_data`), `BAD_USER_INPUT`, `UNAUTHENTICATED`, or
   *   `PLATFORM_BUSY` (nothing was written; `platformBusyOf`).
   */
  async update(
    input: UpdateVoxelMutationVariables['input']
  ): Promise<UpdateVoxelMutation['updateVoxel']> {
    const data = await this.gql.request(UpdateVoxelDocument, { input });
    return data.updateVoxel;
  }

  /**
   * Read entries from the immutable voxel edit history (`voxel_updates_history`)
   * for an app, newest first, optionally filtered by user id and a changed-at
   * time window. Read-only.
   *
   * @param args - Query variables:
   *   - `appId` — app whose history to read (`BigInt` decimal string).
   *   - `userId` — optional filter: only edits made by this user (decimal string).
   *   - `from` / `to` — optional inclusive changed-at time window (ISO-8601).
   *   - `limit` — **deprecated** max entries (default 500, range `1-50000`).
   *   - `offset` — **deprecated** entries to skip (default 0, range `0-1000000`).
   * @returns The matching {@link VoxelUpdateHistoryEvent} entries, newest first.
   * @throws {CrowdyGraphQLError} `UNAUTHENTICATED` / `FORBIDDEN`.
   * @remarks The `limit`/`offset` arguments use deprecated offset pagination.
   *   For large histories prefer the Relay-style `voxelUpdateHistoryConnection(first:,
   *   after:)` query (available on the schema via `client.graphql`) — page with
   *   `first` plus the previous page's `after` cursor. See
   *   https://docs.crowdedkingdoms.com/overview/pagination.
   */
  async history(
    args: VoxelUpdateHistoryQueryVariables
  ): Promise<VoxelUpdateHistoryQuery['voxelUpdateHistory']> {
    const data = await this.gql.request(VoxelUpdateHistoryDocument, args);
    return data.voxelUpdateHistory;
  }

  /**
   * Relay-style cursor pagination over the immutable voxel edit history — the
   * preferred alternative to {@link history} for large histories. Page with
   * `first` plus the previous page's `pageInfo.endCursor` as `after`; the
   * `appId` is required and `userId`/`from`/`to` filters are optional. See
   * https://docs.crowdedkingdoms.com/overview/pagination.
   *
   * @param args - `appId` plus optional `userId`/`from`/`to` filters and
   *   `first`/`after` cursor paging.
   * @returns A {@link VoxelUpdateHistoryConnection} (`edges { cursor node }`,
   *   `pageInfo`, `totalCount`).
   * @throws {CrowdyGraphQLError} `UNAUTHENTICATED` / `FORBIDDEN`.
   */
  async historyConnection(
    args: VoxelUpdateHistoryConnectionQueryVariables
  ): Promise<VoxelUpdateHistoryConnectionQuery['voxelUpdateHistoryConnection']> {
    const data = await this.gql.request(
      VoxelUpdateHistoryConnectionDocument,
      args,
    );
    return data.voxelUpdateHistoryConnection;
  }

  /**
   * Revert every voxel edit made by `userId` in `appId` between `from` and `to`,
   * returning one result per affected voxel. **Defaults to a dry run**
   * (`dryRun: true`) that only PREVIEWS the planned reversions without writing;
   * pass `dryRun: false` to actually apply them (**destructive** — mutates world
   * state). Privileged: requires the `manage_apps` permission on the org that
   * owns `appId` (super admins bypass). Requires game-api ≥ v0.10.3.
   *
   * A rollback too large to be recorded in time is refused `PLATFORM_BUSY` and
   * changes nothing (Application API v2.97.0; `platformBusyOf`): roll back a
   * shorter window.
   *
   * Pass `idempotencyKey` to make retries safe: replaying with the same key and
   * identical input returns the first result instead of re-applying, while the
   * same key with **different** input throws {@link CrowdyGraphQLError} with
   * `code === 'IDEMPOTENCY_CONFLICT'`. Keys expire server-side after 24h. Unlike
   * {@link ActorsAPI.delete}, the key is a **field on the input object**
   * ({@link RollbackVoxelUpdatesInput}), not a separate argument.
   *
   * @param input - {@link RollbackVoxelUpdatesInput}: `appId`, `userId` (decimal
   *   strings), the inclusive `from`/`to` window, `dryRun` (default `true`), and
   *   an optional `idempotencyKey`.
   * @returns One {@link RollbackVoxelEventResult} per affected voxel; each
   *   `applied` flag is `true` only when actually written (always `false` in a
   *   dry run).
   * @throws {CrowdyGraphQLError} `IDEMPOTENCY_CONFLICT`, `SCOPE_MISSING` /
   *   `FORBIDDEN` (missing `manage_apps`), `BAD_USER_INPUT`, or
   *   `UNAUTHENTICATED`.
   */
  async rollback(
    input: RollbackVoxelUpdatesMutationVariables['input']
  ): Promise<RollbackVoxelUpdatesMutation['rollbackVoxelUpdates']> {
    const data = await this.gql.request(RollbackVoxelUpdatesDocument, { input });
    return data.rollbackVoxelUpdates;
  }

  /**
   * Count an app's recorded voxel edits and the chunks that hold them, and
   * answer how recent the newest is (`voxelUpdateCount`; 18.42.0): every edit of
   * the app, or those in a box of chunks, those made in a time window, or both.
   * One edit is counted for each voxel position that holds one. Use it to see
   * how much a world's edit log holds, and how recent it is, before you read it
   * or remove from it. Read-only. Requires `manage_apps` on the app: call it
   * with an app token of an account that holds it, as {@link rollback}.
   *
   * **From 18.44.0 it needs Application API v2.97.0** (v2.95.0 before): it
   * selects `newestCreatedAt`, which an earlier API refuses.
   *
   * @param selection - {@link VoxelUpdateSelectionInput}: `appId`, an optional
   *   box (`lowChunk` and `highChunk`, both inclusive, of any size) and an
   *   optional time window (`from`, `to`, both inclusive, on each edit's
   *   `createdAt`). An edit carries the time of its last write: a position
   *   edited twice has the later time, and a reverted edit the time of the
   *   rollback.
   * @returns `edits` (BigInt as a decimal string), `chunks`, and
   *   `newestCreatedAt`: the newest `createdAt` among those edits, or null when
   *   none match.
   * @throws {CrowdyGraphQLError} `SCOPE_MISSING` / `FORBIDDEN` (missing
   *   `manage_apps`), `BAD_USER_INPUT`, or `UNAUTHENTICATED`.
   */
  async count(
    selection: VoxelUpdateCountQueryVariables['input']
  ): Promise<VoxelUpdateCountQuery['voxelUpdateCount']> {
    const data = await this.gql.request(VoxelUpdateCountDocument, { input: selection });
    return data.voxelUpdateCount;
  }

  /**
   * Remove an app's recorded voxel edits, whoever made them
   * (`deleteVoxelUpdates`; 18.42.0, Application API v2.95.0): those in a box of
   * chunks, those made in a time window, a box and a window together, or every
   * edit of the app (`everything: true`). Requires `manage_apps` on the app:
   * call it with an app token of an account that holds it, as {@link rollback}.
   *
   * - **A dry run unless you pass `dryRun: false`.** The Application API's
   *   default is a dry run, and this method sends `dryRun` only when you give
   *   it. A dry run removes nothing and answers what the same call with
   *   `dryRun: false` would remove.
   * - **`dryRun: false` is destructive.** Removed edits cannot be brought back,
   *   and a later {@link rollback} does not restore them.
   * - **No selection removes nothing.** With neither a box nor a time window
   *   the call is refused unless it says `everything: true`. `everything: true`
   *   together with a box or a window is refused too.
   * - **One call removes for a bounded time,** about 15 seconds at the longest.
   *   When `complete` is false, matching edits are left: call again with the
   *   same input until it is true ({@link deleteUntilComplete} does that). Keep
   *   the client's `timeout` above that time.
   *
   * Where an edit is removed, the chunk reads as it did before the edit: its
   * stored grid if it has one, otherwise whatever the game generates there.
   * Stored chunk grids are not touched. The edit history ({@link history})
   * keeps every edit and records each removal. A {@link listByDistance} read
   * with `since` does not report a removal, so a reader that keeps a region
   * current reads the region again afterwards. The chunks are announced to the
   * app's hubs as any voxel change is, unless one call removed edits from more
   * than 2,048 chunks.
   *
   * @param input - {@link DeleteVoxelUpdatesInput}: `appId`, the selection
   *   (`lowChunk` and `highChunk`, `from`, `to`, or `everything`) and `dryRun`.
   * @returns `dryRun`, `edits` (BigInt as a decimal string: removed by this
   *   call, or in a dry run the edits that match), `chunks` (removed from by
   *   this call, or in a dry run holding a matching edit) and `complete`
   *   (always true in a dry run).
   * @throws {CrowdyGraphQLError} `BAD_USER_INPUT` (no selection, or
   *   `everything` with one), `SCOPE_MISSING` / `FORBIDDEN` (missing
   *   `manage_apps`), or `UNAUTHENTICATED`.
   */
  async delete(
    input: DeleteVoxelUpdatesMutationVariables['input']
  ): Promise<DeleteVoxelUpdatesMutation['deleteVoxelUpdates']> {
    const data = await this.gql.request(DeleteVoxelUpdatesDocument, { input });
    return data.deleteVoxelUpdates;
  }

  /**
   * {@link delete}, called again with the same input until the answer is
   * `complete` or `maxCalls` calls were made, with the totals. For a removal
   * too large for one call. `dryRun` is passed as you give it, so this is a dry
   * run too unless the input says `dryRun: false`; a dry run completes in one
   * call. The input is copied once, before the first call: changing your object
   * while the calls run changes none of them.
   *
   * A call that fails stops the loop and its error is thrown. What the earlier
   * calls removed stays removed, and calling again with the same input removes
   * the rest. A selection that other clients keep adding edits to may never
   * complete: `maxCalls` bounds it.
   *
   * @param input - As {@link delete} takes it.
   * @param options - `maxCalls`: the most calls to make, 1 or more (default
   *   {@link VOXEL_UPDATES_DELETE_MAX_CALLS}).
   * @returns A {@link VoxelUpdatesDeletion}: the summed `edits` and `chunks`,
   *   how many `calls` were made, and whether the removal is `complete`.
   * @throws {RangeError} before any request for a `maxCalls` that is not a
   *   whole number of 1 or more.
   */
  async deleteUntilComplete(
    input: DeleteVoxelUpdatesMutationVariables['input'],
    options: { maxCalls?: number } = {},
  ): Promise<VoxelUpdatesDeletion> {
    const maxCalls = options.maxCalls ?? VOXEL_UPDATES_DELETE_MAX_CALLS;
    if (!Number.isInteger(maxCalls) || maxCalls < 1) {
      throw new RangeError('voxels.deleteUntilComplete takes a maxCalls that is a whole number of 1 or more');
    }
    // One copy, taken before the first call: every call sends what the caller gave then.
    // A caller that changes its object while the loop runs (its `dryRun` above all) changes
    // no call that is still to be made.
    const sent = Object.freeze({
      ...input,
      ...(input.lowChunk ? { lowChunk: Object.freeze({ ...input.lowChunk }) } : {}),
      ...(input.highChunk ? { highChunk: Object.freeze({ ...input.highChunk }) } : {}),
    });
    let edits = BigInt(0);
    let chunks = 0;
    let calls = 0;
    let dryRun = true;
    let complete = false;
    while (!complete && calls < maxCalls) {
      const answer = await this.delete(sent);
      calls += 1;
      edits += BigInt(answer.edits);
      chunks += answer.chunks;
      dryRun = answer.dryRun;
      complete = answer.complete;
    }
    return { dryRun, edits: edits.toString(), chunks, calls, complete };
  }
}
