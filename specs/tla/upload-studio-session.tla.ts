/**
 * TLA-ts formal model of `cloudflare-worker/src/api/pages.ts` Upload Studio
 * `refreshAccessToken()` + `saveSession()` session-switching concurrency.
 *
 * Models:
 *   - User A (`"uA"`) starts a token refresh (`refreshPromise` = `r1`).
 *   - While `r1` is in flight, User A signs out and User B (`"uB"`) signs in.
 *   - User B's `apiFetch` gets 401 and calls `refreshAccessToken()`.
 *
 * Safety invariants:
 *   1. `noCrossUserRefreshCoalescing`: User B must NEVER coalesce onto User A's in-flight refresh promise.
 *   2. `noStaleSessionResurrection`: Once logged out (`uiUser === "none"`) or switched to `"uB"`,
 *      User A's stale refresh response must never overwrite `uiUser` back to `"uA"`.
 */

type User = "none" | "uA" | "uB";
type RefreshSlot = "r1" | "r2";
type RefreshPhase = "idle" | "in_flight";

let uiUser: User = "uA";
let sessionEpoch = 0;

let activePromise: "none" | RefreshSlot = "none";
let rPhase: Record<RefreshSlot, RefreshPhase> = { r1: "idle", r2: "idle" };
let rOwner: Record<RefreshSlot, User> = { r1: "none", r2: "none" };
let rStartEpoch: Record<RefreshSlot, number> = { r1: 0, r2: 0 };

// Ghost flags:
let crossUserCoalesced = false;
let leftUA = false;

export const startRefresh = (slot: RefreshSlot) => {
	if (uiUser === "none") return;
	if (activePromise !== "none") {
		// Current code: `if (!refreshPromise)` is false -> caller coalesces onto `activePromise`!
		if (rOwner[activePromise] !== uiUser) {
			crossUserCoalesced = true;
		}
		return;
	}
	if (rPhase[slot] !== "idle") return;
	rPhase[slot] = "in_flight";
	rOwner[slot] = uiUser;
	rStartEpoch[slot] = sessionEpoch;
	activePromise = slot;
};

export const refreshSucceeds = (slot: RefreshSlot) => {
	if (rPhase[slot] !== "in_flight") return;
	if (sessionEpoch === rStartEpoch[slot] && uiUser !== "none") {
		if (sessionEpoch < 4) sessionEpoch += 1;
		uiUser = rOwner[slot];
		// `saveSession` detaches `refreshPromise`
		activePromise = "none";
	}
	rPhase[slot] = "idle";
	rOwner[slot] = "none";
	// Fixed `.finally`: only clears `refreshPromise` if it still points to `pending`
	if (activePromise === slot) {
		activePromise = "none";
	}
};

export const logout = () => {
	if (uiUser === "none" || sessionEpoch >= 4) return;
	if (uiUser === "uA") leftUA = true;
	sessionEpoch += 1;
	// Fixed `saveSession(null)`: detaches old session's `refreshPromise`
	activePromise = "none";
	uiUser = "none";
};

export const loginAsB = () => {
	if (uiUser !== "none" || sessionEpoch >= 4) return;
	sessionEpoch += 1;
	// Fixed `saveSession(sessionB)`: detaches any prior `refreshPromise`
	activePromise = "none";
	uiUser = "uB";
};

// --- Safety Invariants ---

export const noCrossUserRefreshCoalescing = (): boolean => !crossUserCoalesced;

export const noStaleSessionResurrection = (): boolean =>
	!(leftUA && uiUser === "uA");
