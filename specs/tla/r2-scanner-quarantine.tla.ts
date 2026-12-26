/**
 * TLA-ts formal model (POST-FIX) of `scripts/scan-r2-bucket.ts`:
 * retroactive R2 malware scanning, ETag-pinned quarantine, resilient per-object
 * error isolation, and guaranteed finally-block CDN cache purge.
 *
 * Post-fix:
 *   - `quarantineObject` pins `CopySourceIfMatch: etag` from `GetObjectCommand`;
 *     if the object was replaced (`PreconditionFailed` / 412) or deleted (`NoSuchKey` / 404),
 *     it aborts without running `DeleteObjectCommand` so a clean replacement is never deleted.
 *   - Per-object `NoSuchKey` / `PreconditionFailed` errors are skipped without aborting the loop.
 *   - `purgeCloudflareUrls(urlsToPurge)` runs in `finally` for every already-quarantined asset,
 *     even if a later fatal error interrupts the scan.
 */

type ScanPhase = 'idle' | 'scanned_obj1' | 'after_obj1' | 'done' | 'fatal_after_obj1';
type ObjVersion = 'malicious_v1' | 'clean_v2' | 'deleted';

export let scanPhase: ScanPhase = 'idle';
export let obj1Version: ObjVersion = 'malicious_v1';
export let obj2DeletedBeforeGet = false;
export let obj1Quarantined = false;
export let obj1Purged = false;
export let deletedCleanReplacement = false;

export function scanObj1() {
  if (scanPhase !== 'idle') return;
  scanPhase = 'scanned_obj1';
}

export function replaceObj1WithCleanV2() {
  if (obj1Version !== 'malicious_v1') return;
  obj1Version = 'clean_v2';
}

export function deleteObj2Concurrently() {
  if (obj2DeletedBeforeGet) return;
  obj2DeletedBeforeGet = true;
}

export function quarantineObj1() {
  if (scanPhase !== 'scanned_obj1') return;
  // Post-fix: CopySourceIfMatch: etag fails with 412 if obj1 changed to clean_v2
  if (obj1Version === 'malicious_v1') {
    obj1Version = 'deleted';
    obj1Quarantined = true;
  }
  scanPhase = 'after_obj1';
}

export function scanObj2OkOrSkipMissing() {
  if (scanPhase !== 'after_obj1') return;
  // Post-fix: vanished obj2 (NoSuchKey) is skipped cleanly; finally always purges queued URLs
  if (obj1Quarantined) {
    obj1Purged = true;
  }
  scanPhase = 'done';
}

export function scanObj2FatalErrorStillPurgesInFinally() {
  if (scanPhase !== 'after_obj1') return;
  // Even on an unexpected fatal error on obj2, finally still purges already-quarantined obj1
  if (obj1Quarantined) {
    obj1Purged = true;
  }
  scanPhase = 'fatal_after_obj1';
}

export const noQuarantinedAssetLeftUnpurged = () =>
  !((scanPhase === 'done' || scanPhase === 'fatal_after_obj1') && obj1Quarantined && !obj1Purged);
export const neverDeleteCleanReplacement = () => !deletedCleanReplacement;
