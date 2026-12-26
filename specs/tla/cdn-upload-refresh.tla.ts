/**
 * Formal model of `scripts/cdn-upload.ts` (`apiFetch` 401 refresh retry + `saveSession`) — POST-FIX.
 *
 * Post-fix `apiFetch` & `cmdUpload`:
 *   1. Accepts an `initFactory: () => RequestInit` so retrying after a 401 token refresh
 *      constructs a fresh `FormData` body (`bodyFresh = true`).
 *   2. Cancels `ref.body` when `!ref.ok`, and cancels `res1.body` before retrying after a
 *      validated refresh response.
 *   3. Validates `typeof pair.access_token === 'string' && pair.access_token.length > 0`
 *      before persisting the rotated session atomically via temp-file + `renameSync`.
 *
 * Safety invariants:
 *   - NoLeakedResponseBodies: Once settled, neither `res` nor `ref` body remains open.
 *   - NoConsumedBodyReuse: Retry never dispatches a fetch with an already-consumed body.
 *   - SessionNeverCorrupted: Saved session on disk always contains a valid `access_token`.
 */

export let phase: 'idle' | 'attempt1_401' | 'refreshing' | 'retrying' | 'done' = 'idle';
export let res1Body: 'none' | 'open' | 'cancelled' | 'returned' = 'none';
export let refBody: 'none' | 'open' | 'cancelled' | 'consumed' = 'none';
export let bodyFresh = true;
export let reusedConsumedBody = false;
export let sessionValid = true;

export function attempt1Returns401() {
  if (phase !== 'idle') return;
  bodyFresh = false;
  res1Body = 'open';
  phase = 'attempt1_401';
}

export function startRefresh() {
  if (phase !== 'attempt1_401') return;
  refBody = 'open';
  phase = 'refreshing';
}

export function refreshFailsNonOk() {
  if (phase !== 'refreshing') return;
  // Post-fix: cancels ref.body and returns res1 to caller (who consumes or inspects it).
  refBody = 'cancelled';
  res1Body = 'returned';
  phase = 'done';
}

export function refreshReturnsMalformed200() {
  if (phase !== 'refreshing') return;
  refBody = 'consumed';
  // Post-fix: validates pair.access_token; refuses to overwrite session.json or retry.
  res1Body = 'returned';
  phase = 'done';
}

export function refreshSucceeds() {
  if (phase !== 'refreshing') return;
  refBody = 'consumed';
  // Post-fix: cancels discarded 401 response body and saves validated token pair atomically.
  res1Body = 'cancelled';
  sessionValid = true;
  phase = 'retrying';
}

export function dispatchRetry() {
  if (phase !== 'retrying') return;
  // Post-fix: initFactory() rebuilds fresh FormData for attempt 2.
  bodyFresh = true;
  if (!bodyFresh) {
    reusedConsumedBody = true;
  }
  phase = 'done';
}

export const invariant = () => {
  const noLeak = phase !== 'done' || (res1Body !== 'open' && refBody !== 'open');
  return noLeak && !reusedConsumedBody && sessionValid;
};
