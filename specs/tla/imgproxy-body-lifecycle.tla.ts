/**
 * Formal model of `CdnService.serveTransformedImage` upstream response body lifecycle — POST-FIX.
 *
 * Post-fix `serveTransformedImage` cancels `upstream.body` on every path that does not hand
 * the stream directly to the returned `Response`:
 *   - `!upstream.ok` -> `cancelBody(upstream.body)` then throw `CdnError`
 *   - invalid `Content-Type` (non-`image/*` or `svg`) -> `cancelBody(upstream.body)` then throw `CdnError(502)`
 *   - `method === 'HEAD'` -> `cancelBody(upstream.body)` before returning `new Response(null, ...)`
 *   - `method === 'GET'` valid image -> forwards `upstream.body` to the returned `Response` (never cancelled)
 *
 * Invariants:
 *   - Once `serveTransformedImage` settles (`returned` or `thrown`), `bodyState !== 'open'`.
 *   - A successful GET response always forwards the upstream body (`bodyState === 'forwarded'`).
 */

export let reqMethod: 'GET' | 'HEAD' | 'none' = 'none';
export let bodyState: 'none' | 'open' | 'forwarded' | 'cancelled' = 'none';
export let phase: 'idle' | 'fetched' | 'returned' | 'thrown' = 'idle';
export let upstreamOk = false;
export let validImageCT = false;

export function fetchGetOkValidImage() {
  if (phase !== 'idle') return;
  reqMethod = 'GET';
  upstreamOk = true;
  validImageCT = true;
  bodyState = 'open';
  phase = 'fetched';
}

export function fetchGetUpstreamError() {
  if (phase !== 'idle') return;
  reqMethod = 'GET';
  upstreamOk = false;
  validImageCT = false;
  bodyState = 'open';
  phase = 'fetched';
}

export function fetchGetInvalidContentType() {
  if (phase !== 'idle') return;
  reqMethod = 'GET';
  upstreamOk = true;
  validImageCT = false;
  bodyState = 'open';
  phase = 'fetched';
}

export function fetchHeadWithUnexpectedBody() {
  if (phase !== 'idle') return;
  reqMethod = 'HEAD';
  upstreamOk = true;
  validImageCT = true;
  bodyState = 'open';
  phase = 'fetched';
}

export function handleUpstreamResponse() {
  if (phase !== 'fetched') return;
  if (!upstreamOk) {
    bodyState = 'cancelled';
    phase = 'thrown';
    return;
  }
  if (!validImageCT) {
    bodyState = 'cancelled';
    phase = 'thrown';
    return;
  }
  if (reqMethod === 'HEAD') {
    bodyState = 'cancelled';
    phase = 'returned';
    return;
  }
  bodyState = 'forwarded';
  phase = 'returned';
}

export const invariant = () => {
  const noLeakedBody = (phase !== 'returned' && phase !== 'thrown') || bodyState !== 'open';
  const getForwardsBody = !(phase === 'returned' && reqMethod === 'GET') || bodyState === 'forwarded';
  return noLeakedBody && getForwardsBody;
};
