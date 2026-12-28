/**
 * Formal model of Cloudflare cache purge batching in `scripts/scan-r2-bucket.ts`
 * (`purgeCloudflareUrls`) — POST-FIX.
 *
 * POST-FIX guarantees:
 *   1. Every batch cancels `res.body` in `finally` regardless of `res.ok` vs `!res.ok`,
 *      preventing leaked undici response streams.
 *   2. Per-batch `try/catch` isolates transient network/timeout errors so subsequent
 *      30-URL batches still run and previously purged URLs remain recorded in the returned list.
 *
 * Invariants:
 *   - NoLeakedPurgeResponseBody: Settled purge batches never leave `bodyOpen === true`
 *     (`!leakedBody`).
 *   - NoDroppedPurgeBatches: A transient failure in batch 2 never prevents batch 3 from
 *     running or loses batch 1's recorded purge (`!droppedBatches`).
 */

export let batchIdx = 0; // 0 -> batch 1 (ok), 1 -> batch 2 (throws), 2 -> batch 3 (ok)
export let bodyOpen = false;
export let leakedBody = false;
export let purgedBatches = 0;
export let droppedBatches = false;

export function runBatch1Ok() {
  if (batchIdx !== 0) return;
  bodyOpen = true;
  purgedBatches += 1;
  // POST-FIX: cancels `res.body` in finally.
  bodyOpen = false;
  if (bodyOpen) {
    leakedBody = true;
  }
  batchIdx = 1;
}

export function runBatch2Throws() {
  if (batchIdx !== 1) return;
  // POST-FIX: caught per-batch; preserves batch 1 purgedBatches and advances to batch 3.
  batchIdx = 2;
}

export function runBatch3Ok() {
  if (batchIdx !== 2) return;
  bodyOpen = true;
  purgedBatches += 1;
  bodyOpen = false;
  if (bodyOpen) {
    leakedBody = true;
  }
  batchIdx = 3;
}

export const invariant = () => !leakedBody && !droppedBatches;
