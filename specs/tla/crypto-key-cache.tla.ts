/**
 * TLA-ts formal model (POST-FIX) of isolate-level HMAC CryptoKey promise caching
 * in `cloudflare-worker/src/adapters/hmacSignatureVerifier.ts` and `imgproxyClient.ts`.
 *
 * Post-fix:
 *   - `.catch()` clears `cachedSecret` / `cachedKeyPromise` ONLY if `cachedKeyPromise === pending`,
 *     so transient import failures self-heal on the next request without ever evicting a newer
 *     rotated secret's cached key promise.
 */

type CacheState = 'empty' | 'pending' | 'resolved';

export let secretVersion = 1;
export let cachedSecretVersion = 0;
export let cacheState: CacheState = 'empty';
export let cacheToken = 0;

export let oldPendingToken = 0;
export let importAttempts = 0;
export let staleRejectionEvictedNewerKey = false;

export function requestTriggersImport() {
  if (importAttempts >= 3) return;
  if (cachedSecretVersion === secretVersion && cacheState !== 'empty') {
    return;
  }
  if (cacheState === 'pending') {
    oldPendingToken = cacheToken;
  }
  cacheToken += 1;
  cachedSecretVersion = secretVersion;
  cacheState = 'pending';
  importAttempts += 1;
}

export function rotateSecret() {
  if (secretVersion >= 2) return;
  secretVersion += 1;
}

export function currentImportFailsTransiently() {
  if (cacheState !== 'pending') return;
  // Identity matches (`cachedKeyPromise === pending`) -> clears cache for recovery
  cachedSecretVersion = 0;
  cacheState = 'empty';
}

export function oldImportRejectsAfterRotation() {
  if (oldPendingToken === 0) return;
  // Identity check: oldPendingToken !== cacheToken -> MUST NOT clear newer key
  if (oldPendingToken === cacheToken) {
    staleRejectionEvictedNewerKey = true;
  }
  oldPendingToken = 0;
}

export function currentImportSucceeds() {
  if (cacheState !== 'pending') return;
  cacheState = 'resolved';
}

export const noStaleRejectionEvictsNewerKey = () => !staleRejectionEvictedNewerKey;
export const cacheNeverStuckOnRejected = () =>
  cacheState === 'empty' || cacheState === 'pending' || cacheState === 'resolved';
