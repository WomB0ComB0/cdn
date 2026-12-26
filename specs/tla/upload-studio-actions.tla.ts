/**
 * TLA-ts formal model (POST-FIX) for Upload Studio login, sign, and delete
 * async handlers in `cloudflare-worker/src/api/pages.ts`.
 *
 * Post-fix:
 *   - `accountEpoch` increments on every non-refresh `saveSession(...)`.
 *   - `loginRequestSeq` increments on every login submit; `login-form.onsubmit`
 *     ignores responses if `accountEpoch !== startEpoch || seq !== loginRequestSeq`.
 *   - `Sign 1h` and `Delete` capture `startAccountEpoch` before `confirm()` / `apiFetch()`
 *     and abort if `accountEpoch !== startAccountEpoch || !session?.access_token`.
 */

type User = 'none' | 'uA' | 'uB';
type ActionState = 'idle' | 'in_flight' | 'done';

export let activeUser: User = 'uA';
export let accountEpoch = 1;
export let loginRequestSeq = 0;

export let loginA: ActionState = 'idle';
export let loginAEpoch = 0;
export let loginASeq = 0;
export let sessionChangedAfterLoginAStart = false;

export let signA: ActionState = 'idle';
export let signAEpoch = 0;

export let deleteA: ActionState = 'idle';
export let deleteAEpoch = 0;

export let loginOverwroteNewerSession = false;
export let clipboardLeakedToWrongAccount = false;
export let staleDeleteTriggeredLoad = false;

export function startLoginA() {
  if (loginA !== 'idle') return;
  loginRequestSeq += 1;
  loginA = 'in_flight';
  loginAEpoch = accountEpoch;
  loginASeq = loginRequestSeq;
  sessionChangedAfterLoginAStart = false;
}

export function switchToB() {
  if (activeUser === 'uB' || accountEpoch >= 4) return;
  activeUser = 'uB';
  accountEpoch += 1;
  if (loginA === 'in_flight') {
    sessionChangedAfterLoginAStart = true;
  }
}

export function logout() {
  if (activeUser === 'none' || accountEpoch >= 4) return;
  activeUser = 'none';
  accountEpoch += 1;
  if (loginA === 'in_flight') {
    sessionChangedAfterLoginAStart = true;
  }
}

export function completeLoginA() {
  if (loginA !== 'in_flight') return;
  if (accountEpoch === loginAEpoch && loginASeq === loginRequestSeq) {
    if (sessionChangedAfterLoginAStart) {
      loginOverwroteNewerSession = true;
    }
    activeUser = 'uA';
    accountEpoch += 1;
  }
  loginA = 'done';
}

export function startSignA() {
  if (signA !== 'idle' || activeUser !== 'uA') return;
  signA = 'in_flight';
  signAEpoch = accountEpoch;
}

export function completeSignA() {
  if (signA !== 'in_flight') return;
  if (accountEpoch === signAEpoch && activeUser !== 'none') {
    if (activeUser !== 'uA') {
      clipboardLeakedToWrongAccount = true;
    }
  }
  signA = 'done';
}

export function startDeleteA() {
  if (deleteA !== 'idle' || activeUser !== 'uA') return;
  deleteA = 'in_flight';
  deleteAEpoch = accountEpoch;
}

export function completeDeleteA() {
  if (deleteA !== 'in_flight') return;
  if (accountEpoch === deleteAEpoch && activeUser !== 'none') {
    if (activeUser !== 'uA') {
      staleDeleteTriggeredLoad = true;
    }
  }
  deleteA = 'done';
}

export const noStaleLoginOverwrite = () => !loginOverwroteNewerSession;
export const noCrossAccountClipboardLeak = () => !clipboardLeakedToWrongAccount;
export const noStaleDeleteReload = () => !staleDeleteTriggeredLoad;
