/**
 * Report shapes for `scan-r2-bucket.ts`, and the redaction that runs before a report is printed or
 * uploaded.
 *
 * The nightly scan runs in a public repository, so its log and its artifact are public. Findings for
 * public objects (`assets/*`, already served to anyone) stay in full. Every other finding, mainly
 * `private/*`, is reduced to its top-level prefix, an HMAC reference and reason categories: no object
 * key, size, SHA-256, ZIP entry name or signature name.
 *
 * A short slice of the key's leaf is not used as the reference, because the leaf is derived from the
 * file's SHA-256 and would let anyone confirm that a file they already hold is stored.
 */

import { createHmac, randomBytes } from 'node:crypto';

export interface ScanFinding {
  readonly key: string;
  readonly size: number;
  readonly sha256: string;
  readonly reasons: readonly string[];
  readonly quarantined: boolean;
}

export interface ScanReport {
  readonly scannedAt: string;
  readonly bucket: string;
  readonly prefixes: readonly string[];
  readonly totalScanned: number;
  readonly skippedOversized: number;
  readonly clamavAvailable: boolean;
  readonly yaraAvailable: boolean;
  readonly dryRun: boolean;
  readonly quarantinedCount: number;
  readonly purgedUrls: readonly string[];
  readonly findings: readonly ScanFinding[];
}

/** A finding for a non-public object, safe to print in a public log. */
export interface RedactedFinding {
  readonly key: string;
  readonly ref: string;
  readonly reasons: readonly string[];
  readonly quarantined: boolean;
  readonly redacted: true;
}

export type PublishedFinding = ScanFinding | RedactedFinding;

export type RefScope = 'stable' | 'run';

export interface PublishedScanReport extends Omit<ScanReport, 'findings'> {
  /** `stable`: refs use SCAN_REPORT_REF_KEY and match across runs. `run`: refs use a per-run key. */
  readonly refScope: RefScope;
  readonly findings: readonly PublishedFinding[];
}

/** The full report plus each finding's ref, written only by a local `--private-report` run. */
export interface PrivateScanReport extends Omit<ScanReport, 'findings'> {
  readonly refScope: RefScope;
  readonly findings: ReadonlyArray<ScanFinding & { readonly ref: string }>;
}

export interface RefKey {
  readonly key: Uint8Array;
  readonly scope: RefScope;
}

const PUBLIC_PREFIX = 'assets/';
const MIN_REF_KEY_LENGTH = 32;
const REF_HEX_LENGTH = 16;
const REASON_CATEGORY_RE = /^[a-z0-9_]{1,64}$/;

type Env = Readonly<Record<string, string | undefined>>;

/** Objects under `assets/` are public on the CDN, so their findings can be published in full. */
export function isPublicObjectKey(key: string): boolean {
  return key.startsWith(PUBLIC_PREFIX);
}

/**
 * The category of a scanner reason: the part before the first `:`. The rest can carry ZIP entry
 * names, PDF object text, or malware signature names, so it is dropped.
 */
export function reasonCategory(reason: string): string {
  const name = reason.split(':', 1)[0] ?? '';
  return REASON_CATEGORY_RE.test(name) ? name : 'other';
}

/** A keyed, truncated HMAC-SHA256 of the object key. */
export function objectRef(key: string, refKey: RefKey): string {
  return createHmac('sha256', refKey.key).update(key, 'utf8').digest('hex').slice(0, REF_HEX_LENGTH);
}

/**
 * SCAN_REPORT_REF_KEY makes refs stable across runs, so the owner can match a ref to a key with a
 * local `--private-report` run. Without it each run uses a random key, and refs only tell findings
 * in the same report apart.
 */
export function resolveRefKey(env: Env): RefKey {
  const configured = env['SCAN_REPORT_REF_KEY']?.trim();
  if (!configured) {
    return { key: new Uint8Array(randomBytes(32)), scope: 'run' };
  }
  if (configured.length < MIN_REF_KEY_LENGTH) {
    throw new Error(`SCAN_REPORT_REF_KEY must be at least ${MIN_REF_KEY_LENGTH} characters`);
  }
  return { key: new TextEncoder().encode(configured), scope: 'stable' };
}

export function redactFinding(finding: ScanFinding, refKey: RefKey): PublishedFinding {
  if (isPublicObjectKey(finding.key)) {
    return finding;
  }
  const slash = finding.key.indexOf('/');
  const prefix = slash > 0 ? finding.key.slice(0, slash + 1) : '';
  return {
    key: `${prefix}[redacted]`,
    ref: objectRef(finding.key, refKey),
    reasons: [...new Set(finding.reasons.map(reasonCategory))],
    quarantined: finding.quarantined,
    redacted: true,
  };
}

/** The report as printed to the job log and written to the uploaded artifact. */
export function publishReport(report: ScanReport, refKey: RefKey): PublishedScanReport {
  return {
    ...report,
    refScope: refKey.scope,
    findings: report.findings.map((f) => redactFinding(f, refKey)),
  };
}

export function privateReport(report: ScanReport, refKey: RefKey): PrivateScanReport {
  return {
    ...report,
    refScope: refKey.scope,
    findings: report.findings.map((f) => ({ ...f, ref: objectRef(f.key, refKey) })),
  };
}

/**
 * `--private-report` writes unredacted keys and hashes to a local file. In CI that file could end up
 * in a public artifact or log, so it is refused there.
 */
export function assertPrivateReportAllowed(env: Env): void {
  if (env['GITHUB_ACTIONS'] === 'true' || env['CI'] === 'true') {
    throw new Error('--private-report is for local runs only and is refused in CI');
  }
}

/** An error line for the public log: name and message only, never the SDK's attached response fields. */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  return 'unknown error';
}
