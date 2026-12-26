/**
 * TLA-ts formal model of Upload Studio `apiFetch()` (401 retry) + `loadAssets()` + `saveSession()`
 * in `cloudflare-worker/src/api/pages.ts` (post-fix).
 *
 * Models:
 *   - Two users (`uA`, `uB`) plus signed-out (`none`)
 *   - `apiFetch` guarded by `accountEpoch === startAccountEpoch` before & after refresh
 *   - `loadAssets` guarded by `accountEpoch === startAccountEpoch && seq === assetsRequestSeq`
 *   - `saveSession` clearing `assets` and bumping `accountEpoch` & `assetsRequestSeq` on non-refresh changes
 *
 * Safety invariants:
 *   1. `noCrossUserApiRetry`: A request started by `uA` never retries with `uB`'s credentials.
 *   2. `noCrossUserOrStaleAssets`: Displayed `assets` never belong to a previous user after
 *      logout/switch, nor revert to `listA_v1` after a newer load already displayed `listA_v2`.
 */

type User = 'none' | 'uA' | 'uB';
type AssetSnapshot = 'empty' | 'listA_v1' | 'listA_v2' | 'listB_v1';
type FetchPhase = 'idle' | 'in_flight' | 'got_401' | 'retried' | 'done';
type LoadId = 'l1' | 'l2';
type LoadPhase = 'idle' | 'in_flight' | 'done';

export let session: User = 'uA';
export let accountEpoch = 1;
export let assetsRequestSeq = 0;
export let serverAssetsA: 'listA_v1' | 'listA_v2' = 'listA_v1';
export let displayedAssets: AssetSnapshot = 'empty';
export let displayedAVersion = 0;

export let reqPhase: FetchPhase = 'idle';
export let reqOwner: User = 'none';
export let reqStartEpoch = 0;
export let crossUserRetryHappened = false;

export let loadPhase: Record<LoadId, LoadPhase> = { l1: 'idle', l2: 'idle' };
export let loadOwner: Record<LoadId, User> = { l1: 'none', l2: 'none' };
export let loadData: Record<LoadId, AssetSnapshot> = { l1: 'empty', l2: 'empty' };
export let loadEpoch: Record<LoadId, number> = { l1: 0, l2: 0 };
export let loadSeq: Record<LoadId, number> = { l1: 0, l2: 0 };

// --- Session Transitions ---

export const signOut = () => {
  if (session === 'none' || accountEpoch >= 4) return;
  session = 'none';
  accountEpoch += 1;
  assetsRequestSeq += 1;
  displayedAssets = 'empty';
  displayedAVersion = 0;
};

export const signInAsB = () => {
  if (session === 'uB' || accountEpoch >= 4) return;
  session = 'uB';
  accountEpoch += 1;
  assetsRequestSeq += 1;
  displayedAssets = 'empty';
  displayedAVersion = 0;
};

export const deleteAssetForA = () => {
  if (serverAssetsA !== 'listA_v1') return;
  serverAssetsA = 'listA_v2';
};

// --- `apiFetch` 401 Retry ---

export const startApiFetch = () => {
  if (reqPhase !== 'idle' || session === 'none') return;
  reqPhase = 'in_flight';
  reqOwner = session;
  reqStartEpoch = accountEpoch;
};

export const apiFetchGets401 = () => {
  if (reqPhase !== 'in_flight') return;
  reqPhase = 'got_401';
};

export const apiFetchRetry = () => {
  if (reqPhase !== 'got_401') return;
  if (accountEpoch === reqStartEpoch && session !== 'none') {
    if (session !== reqOwner) {
      crossUserRetryHappened = true;
    }
    reqPhase = 'retried';
  } else {
    reqPhase = 'done';
  }
};

// --- `loadAssets` ---

export const startLoadAssets = (l: LoadId) => {
  if (loadPhase[l] !== 'idle' || session === 'none') return;
  assetsRequestSeq += 1;
  loadPhase[l] = 'in_flight';
  loadOwner[l] = session;
  loadEpoch[l] = accountEpoch;
  loadSeq[l] = assetsRequestSeq;
  loadData[l] = session === 'uA' ? serverAssetsA : 'listB_v1';
};

export const finishLoadAssets = (l: LoadId) => {
  if (loadPhase[l] !== 'in_flight') return;
  if (accountEpoch === loadEpoch[l] && loadSeq[l] === assetsRequestSeq && session !== 'none') {
    displayedAssets = loadData[l];
    if (displayedAssets === 'listA_v2') displayedAVersion = 2;
    else if (displayedAssets === 'listA_v1' && displayedAVersion < 1) displayedAVersion = 1;
  }
  loadPhase[l] = 'done';
};

// --- Safety Invariants ---

export const noCrossUserApiRetry = () => !crossUserRetryHappened;

export const noCrossUserOrStaleAssets = () => {
  if (session === 'none' && displayedAssets !== 'empty') return false;
  if (session === 'uB' && (displayedAssets === 'listA_v1' || displayedAssets === 'listA_v2')) return false;
  if (session === 'uA' && displayedAssets === 'listB_v1') return false;
  if (session === 'uA' && displayedAVersion === 2 && displayedAssets === 'listA_v1') return false;
  return true;
};
