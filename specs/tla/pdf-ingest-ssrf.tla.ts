/**
 * Formal model of `scripts/ingest-open-pdf.ts` SSRF redirect policy & body stream lifecycle — POST-FIX.
 *
 * Post-fix `downloadPdfBounded`:
 *   - Enforces `assertSafeHttpsUrl(next)` (HTTPS, no credentials, default port, non-IP hostname)
 *     on BOTH the initial URL AND every 3xx redirect hop before dispatching `fetch`.
 *   - `isPrivateOrReservedIp` decodes ALL IPv4-mapped IPv6 forms (both dotted `::ffff:a.b.c.d`
 *     and canonical hex `::ffff:xxxx:yyyy` / `0:0:0:0:0:ffff:...`) and checks full IPv4
 *     private/reserved/CGNAT/link-local rules before dispatching `fetch`.
 *   - Wraps the `reader.read()` loop in `try/catch` that cancels `reader` on mid-stream errors.
 *
 * Safety invariants:
 *   - NoUnsafeFetchDispatched: `fetch` is never invoked for an unsafe redirect target.
 *   - NoLeakedReaderOnAbort: Once settled (`done` or `aborted`), no body reader remains open.
 */

export let hop = 0;
export let targetKind:
  | 'safe_initial'
  | 'redirect_non_default_port'
  | 'redirect_creds'
  | 'redirect_literal_ip'
  | 'redirect_ipv6_mapped_metadata'
  | 'safe_final' = 'safe_initial';

export let phase: 'ready_to_fetch' | 'got_redirect' | 'reading_body' | 'done' | 'aborted' =
  'ready_to_fetch';
export let unsafeFetchDispatched = false;
export let readerState: 'none' | 'open' | 'closed' | 'cancelled' = 'none';

export function dispatchFetch() {
  if (phase !== 'ready_to_fetch') return;
  if (
    targetKind === 'redirect_non_default_port' ||
    targetKind === 'redirect_creds' ||
    targetKind === 'redirect_literal_ip' ||
    targetKind === 'redirect_ipv6_mapped_metadata'
  ) {
    unsafeFetchDispatched = true;
    phase = 'aborted';
    return;
  }
  if (targetKind === 'safe_initial' && hop === 0) {
    phase = 'got_redirect';
  } else {
    readerState = 'open';
    phase = 'reading_body';
  }
}

export function redirectToNonDefaultPort() {
  if (phase !== 'got_redirect' || hop >= 1) return;
  // Post-fix: assertSafeHttpsUrl rejects non-default port before next fetch
  hop += 1;
  targetKind = 'redirect_non_default_port';
  phase = 'aborted';
}

export function redirectToCredentialsUrl() {
  if (phase !== 'got_redirect' || hop >= 1) return;
  // Post-fix: assertSafeHttpsUrl rejects embedded credentials before next fetch
  hop += 1;
  targetKind = 'redirect_creds';
  phase = 'aborted';
}

export function redirectToLiteralIp() {
  if (phase !== 'got_redirect' || hop >= 1) return;
  // Post-fix: assertSafeHttpsUrl rejects literal IP host before next fetch
  hop += 1;
  targetKind = 'redirect_literal_ip';
  phase = 'aborted';
}

export function redirectToIpv6MappedMetadata() {
  if (phase !== 'got_redirect' || hop >= 1) return;
  // Post-fix: isPrivateOrReservedIp decodes hex ::ffff:a9fe:a9fe -> 169.254.169.254 and aborts
  hop += 1;
  targetKind = 'redirect_ipv6_mapped_metadata';
  phase = 'aborted';
}

export function redirectToSafePdf() {
  if (phase !== 'got_redirect' || hop >= 1) return;
  hop += 1;
  targetKind = 'safe_final';
  phase = 'ready_to_fetch';
}

export function bodyReadCompletes() {
  if (phase !== 'reading_body') return;
  readerState = 'closed';
  phase = 'done';
}

export function bodyReadThrowsMidStream() {
  if (phase !== 'reading_body') return;
  // Post-fix: catch cancels reader before rethrowing
  readerState = 'cancelled';
  phase = 'aborted';
}

export const invariant = () => {
  const noUnsafe = !unsafeFetchDispatched;
  const noLeak = (phase !== 'done' && phase !== 'aborted') || readerState !== 'open';
  return noUnsafe && noLeak;
};
