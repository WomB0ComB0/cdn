/**
 * TLA-ts formal model of Upload Studio `consumeSharedFile()`, `uploadFile()`, and `saveSession()`
 * in `cloudflare-worker/src/api/pages.ts` (post-fix).
 *
 * Post-fix:
 *   - `saveSession` (non-refresh) bumps `accountEpoch`, clears `#queue`, and hides `#share-card`.
 *   - `consumeSharedFile` and `showSharedFile` check `accountEpoch === startAccountEpoch && session`
 *     after every await (`cache.match`, `res.blob`, `preflightValidateFile`).
 *   - `uploadFile` checks `accountEpoch === startAccountEpoch && session` before `apiFetch` and
 *     before committing UI state.
 *
 * Safety invariants:
 *   1. `noCrossUserUpload`: A file queued for upload by `uA` is never uploaded under `uB` or signed-out.
 *   2. `noCrossUserOrSignedOutShareCard`: A shared file consumed under `uA` never opens under `uB` or signed-out.
 *   3. `noCrossUserQueueLeak`: Upload queue rows belonging to `uA` never remain visible after sign-out/switch.
 */

type User = 'none' | 'uA' | 'uB';
type SharePhase = 'idle' | 'reading_blob' | 'done';
type UploadPhase = 'idle' | 'preflighting' | 'uploaded' | 'aborted';

export let session: User = 'uA';
export let accountEpoch = 1;

export let sharePhase: SharePhase = 'idle';
export let shareStartOwner: User = 'none';
export let shareStartEpoch = 0;
export let shareCardOwner: User = 'none';

export let uploadPhase: UploadPhase = 'idle';
export let uploadOwner: User = 'none';
export let uploadStartEpoch = 0;
export let uploadedAsCrossUser = false;
export let queueOwner: User = 'none';

// --- Session Transitions ---

export const signOut = () => {
  if (session === 'none' || accountEpoch >= 3) return;
  session = 'none';
  accountEpoch += 1;
  shareCardOwner = 'none';
  queueOwner = 'none';
};

export const switchToUserB = () => {
  if (session === 'uB' || accountEpoch >= 3) return;
  session = 'uB';
  accountEpoch += 1;
  shareCardOwner = 'none';
  queueOwner = 'none';
};

// --- `consumeSharedFile()` ---

export const startConsumeShare = () => {
  if (sharePhase !== 'idle' || session === 'none') return;
  sharePhase = 'reading_blob';
  shareStartOwner = session;
  shareStartEpoch = accountEpoch;
};

export const finishConsumeShare = () => {
  if (sharePhase !== 'reading_blob') return;
  if (accountEpoch === shareStartEpoch && session !== 'none') {
    shareCardOwner = shareStartOwner;
  }
  sharePhase = 'done';
};

// --- `uploadFile()` ---

export const startUpload = () => {
  if (uploadPhase !== 'idle' || session === 'none') return;
  uploadPhase = 'preflighting';
  uploadOwner = session;
  uploadStartEpoch = accountEpoch;
  queueOwner = session;
};

export const finishPreflightAndUpload = () => {
  if (uploadPhase !== 'preflighting') return;
  if (accountEpoch === uploadStartEpoch && session !== 'none') {
    if (session !== uploadOwner) {
      uploadedAsCrossUser = true;
    }
    uploadPhase = 'uploaded';
  } else {
    uploadPhase = 'aborted';
  }
};

// --- Safety Invariants ---

export const noCrossUserUpload = () => !uploadedAsCrossUser;

export const noCrossUserOrSignedOutShareCard = () =>
  shareCardOwner === 'none' || shareCardOwner === session;

export const noCrossUserQueueLeak = () =>
  queueOwner === 'none' || queueOwner === session;
