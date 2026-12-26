/**
 * TLA-ts formal model of `cloudflare-worker/src/adapters/cfRateLimiter.ts`
 * (`CloudflareRateLimiter.check` + `IsolateSlidingWindowCounter.consume`).
 *
 * Models discrete windows `{0, 1}` with `LIMIT = 2`, two concurrent requests (`r1`, `r2`)
 * awaiting the Cloudflare native `binding.limit()` call, and falling back to
 * `IsolateSlidingWindowCounter` on transient binding errors.
 */

type ReqId = "r1" | "r2";
type ReqPhase = "idle" | "awaiting_binding";

const LIMIT = 2;

let clock: 0 | 1 = 0;
let reqPhase: Record<ReqId, ReqPhase> = { r1: "idle", r2: "idle" };
let reqStartedWindow: Record<ReqId, 0 | 1> = { r1: 0, r2: 0 };

// `IsolateSlidingWindowCounter` bucket for one scoped key
let bucketExists = false;
let bucketWindowStart: 0 | 1 = 0;
let bucketPrevCount = 0;
let bucketCurrCount = 0;

let allowedInWin1 = 0;
let maxBucketWindow: 0 | 1 = 0;

function isolateConsume(callWindow: 0 | 1): boolean {
	let targetWindow: 0 | 1 = callWindow;
	let prev = 0;
	let curr = 0;
	// Fixed `IsolateSlidingWindowCounter.consume`: never regress backwards in time
	if (bucketExists && callWindow <= bucketWindowStart) {
		targetWindow = bucketWindowStart;
		prev = bucketPrevCount;
		curr = bucketCurrCount;
	} else if (bucketExists && bucketWindowStart === callWindow - 1) {
		prev = bucketCurrCount;
		curr = 0;
	}

	const est = curr;
	if (est + 1 > LIMIT) {
		bucketExists = true;
		bucketWindowStart = targetWindow;
		if (targetWindow > maxBucketWindow) maxBucketWindow = targetWindow;
		bucketPrevCount = prev;
		bucketCurrCount = curr;
		return false;
	}

	bucketExists = true;
	bucketWindowStart = targetWindow;
	if (targetWindow > maxBucketWindow) maxBucketWindow = targetWindow;
	bucketPrevCount = prev;
	bucketCurrCount = curr + 1;
	return true;
}

export const tickToWindow1 = () => {
	if (clock === 1) return;
	clock = 1;
};

export const startBindingCheck = (r: ReqId) => {
	if (reqPhase[r] !== "idle") return;
	reqPhase[r] = "awaiting_binding";
	reqStartedWindow[r] = clock;
};

export const bindingErrorsAndFallsBack = (r: ReqId) => {
	if (reqPhase[r] !== "awaiting_binding") return;
	// Fixed `CloudflareRateLimiter.check`: captures fresh `this.nowMs()` (`clock`) after catch
	const ok = isolateConsume(clock);
	if (ok && clock === 1) {
		allowedInWin1 += 1;
	}
	reqPhase[r] = "idle";
};

export const directFallbackCheck = () => {
	const ok = isolateConsume(clock);
	if (ok && clock === 1) {
		allowedInWin1 += 1;
	}
};

// --- Safety Invariants ---

export const bucketWindowNeverRegresses = (): boolean =>
	!bucketExists || bucketWindowStart >= maxBucketWindow;

export const window1LimitNotExceeded = (): boolean => allowedInWin1 <= LIMIT;
