/**
 * Continuous retroactive security scanner for all live Cloudflare R2 objects (`assets/*`, `private/*`).
 *
 * Checks every object against:
 *   1. Static magic-byte parity, PDF active-content & polyglot scan, SVG XSS/XXE scan, ZIP central-dir scan.
 *   2. Hash-only threat intelligence lookup via MalwareBazaar (abuse.ch) — zero content leakage for `/private/*`.
 *   3. Local ClamAV (`clamscan`) when installed (auto-updated via `freshclam` in CI).
 *   4. Local YARA (`yara`) when installed and `--yara-rules=<path>` is passed.
 *
 * On detection with `--quarantine`, atomically copies the object to `quarantine/<key>` (unservable by
 * `cdn-worker`), deletes the live key, and optionally purges Cloudflare Zone Cache (`--purge-cache`).
 *
 * The printed report and `--report=<path>` are redacted (see `lib/scan-report.ts`), because the nightly
 * job's log and artifact are public: findings outside `assets/` carry only an HMAC ref and reason
 * categories. `--private-report=<path>` additionally writes the unredacted report for a local run; it
 * is refused in CI. Set SCAN_REPORT_REF_KEY (32+ characters) to make refs match across runs.
 *
 * Usage:
 *   bun run scan-r2-bucket.ts --dry-run
 *   bun run scan-r2-bucket.ts --quarantine --purge-cache --fail-on-findings
 *   bun run scan-r2-bucket.ts --dry-run --private-report=./r2-private-report.json   # local only
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  type GetObjectCommandOutput,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  checkMalwareBazaarHash,
  isBinaryAvailable,
  runClamScan,
  runYaraScan,
  scanBufferSecurity,
} from './lib/security-scanner.js';
import {
  assertPrivateReportAllowed,
  describeError,
  privateReport,
  publishReport,
  resolveRefKey,
  type ScanFinding,
  type ScanReport,
} from './lib/scan-report.js';

const MAX_SCAN_OBJECT_BYTES = 50 * 1024 * 1024; // 50 MiB cap per object
const CDN_PUBLIC_ORIGIN = (process.env['CDN_BASE_URL'] || 'https://cdn.mikeodnis.dev').replace(
  /\/+$/,
  ''
);

function requireEnv(name: string, fallbackName?: string): string {
  const value = process.env[name] || (fallbackName ? process.env[fallbackName] : undefined);
  if (!value || value.trim() === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value.trim();
}

function getArgValue(prefix: string): string | undefined {
  const arg = process.argv.find((a) => a.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : undefined;
}

async function listLiveKeys(
  client: S3Client,
  bucket: string,
  prefixes: readonly string[],
  limit: number
): Promise<Array<{ readonly key: string; readonly size: number }>> {
  const out: Array<{ readonly key: string; readonly size: number }> = [];
  for (const prefix of prefixes) {
    let continuationToken: string | undefined;
    for (;;) {
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        })
      );
      for (const obj of page.Contents ?? []) {
        if (!obj.Key || obj.Key.endsWith('/')) continue;
        out.push({ key: obj.Key, size: obj.Size ?? 0 });
        if (limit > 0 && out.length >= limit) return out;
      }
      if (!page.IsTruncated || !page.NextContinuationToken) break;
      continuationToken = page.NextContinuationToken;
    }
  }
  return out;
}

export function isObjectGoneOrChangedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    name?: unknown;
    Code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const name = typeof err.name === 'string' ? err.name : '';
  const code = typeof err.Code === 'string' ? err.Code : '';
  const status = err.$metadata?.httpStatusCode;
  return (
    name === 'NoSuchKey' ||
    name === 'NotFound' ||
    name === 'PreconditionFailed' ||
    code === 'NoSuchKey' ||
    code === 'PreconditionFailed' ||
    status === 404 ||
    status === 412
  );
}

export async function quarantineObject(
  client: Pick<S3Client, 'send'>,
  bucket: string,
  key: string,
  sha256: string,
  reasons: readonly string[],
  etag?: string
): Promise<boolean> {
  const quarantineKey = `quarantine/${key.replace(/^\/+/, '')}`;
  const encodedSource = `${bucket}/${key
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')}`;
  const trimmedEtag = etag?.trim();
  try {
    await client.send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: encodedSource,
        ...(trimmedEtag ? { CopySourceIfMatch: trimmedEtag } : {}),
        Key: quarantineKey,
        MetadataDirective: 'REPLACE',
        Metadata: {
          'original-key': key,
          sha256,
          'quarantined-at': new Date().toISOString(),
          'quarantine-reason': reasons.join('; ').slice(0, 512),
        },
      })
    );
  } catch (error) {
    // If the object was deleted or replaced with a newer version since scan, abort without
    // deleting the live key so a clean replacement is never destroyed.
    if (isObjectGoneOrChangedError(error)) {
      return false;
    }
    throw error;
  }
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  return true;
}

export async function purgeCloudflareUrls(
  urls: readonly string[],
  options: {
    readonly zoneId?: string;
    readonly apiToken?: string;
    readonly fetcher?: typeof fetch;
  } = {}
): Promise<readonly string[]> {
  const zoneId = (options.zoneId ?? process.env['CLOUDFLARE_ZONE_ID'])?.trim();
  const apiToken = (options.apiToken ?? process.env['CLOUDFLARE_API_TOKEN'])?.trim();
  const fetcher = options.fetcher ?? fetch;
  if (!zoneId || !apiToken || urls.length === 0) return [];

  const purged: string[] = [];
  // Cloudflare purge_cache accepts up to 30 URLs per request.
  for (let i = 0; i < urls.length; i += 30) {
    const chunk = urls.slice(i, i + 30);
    let res: Response | undefined;
    try {
      res = await fetcher(`https://api.cloudflare.com/client/v4/zones/${zoneId}/purge_cache`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ files: chunk }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        purged.push(...chunk);
      }
    } catch (err) {
      console.error('Cloudflare purge batch failed:', describeError(err));
    } finally {
      void res?.body?.cancel().catch(() => undefined);
    }
  }
  return purged;
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run') || !args.has('--quarantine');
  const shouldQuarantine = args.has('--quarantine') && !args.has('--dry-run');
  const shouldPurge = args.has('--purge-cache') && shouldQuarantine;
  const failOnFindings = args.has('--fail-on-findings');
  const skipHashIntel = args.has('--skip-hash-intel');
  const prefixArg = getArgValue('--prefix=');
  const yaraRulesPath = getArgValue('--yara-rules=');
  const limitRaw = getArgValue('--limit=');
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 0;
  const reportOut = getArgValue('--report=');
  const privateReportOut = getArgValue('--private-report=');
  if (privateReportOut) {
    assertPrivateReportAllowed(process.env);
  }
  const refKey = resolveRefKey(process.env);

  const accountId = requireEnv('R2_ACCOUNT_ID', 'CLOUDFLARE_ACCOUNT_ID');
  const accessKeyId = requireEnv('R2_ACCESS_KEY_ID');
  const secretAccessKey = requireEnv('R2_SECRET_ACCESS_KEY');
  const bucket = process.env['R2_BUCKET_NAME']?.trim() || 'cdn';
  const malwareBazaarAuthKey = process.env['MALWAREBAZAAR_AUTH_KEY']?.trim();

  const prefixes = prefixArg ? [prefixArg] : ['assets/', 'private/'];
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });

  const clamavAvailable = isBinaryAvailable('clamscan');
  const yaraAvailable = Boolean(yaraRulesPath && isBinaryAvailable('yara'));
  const objects = await listLiveKeys(client, bucket, prefixes, limit);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdn-r2-scan-'));
  const findings: ScanFinding[] = [];
  const urlsToPurge: string[] = [];
  let totalScanned = 0;
  let skippedOversized = 0;
  let quarantinedCount = 0;

  let purgedUrls: readonly string[] = [];

  try {
    for (const obj of objects) {
      if (obj.size > MAX_SCAN_OBJECT_BYTES) {
        skippedOversized += 1;
        continue;
      }

      let getOut: GetObjectCommandOutput;
      try {
        getOut = await client.send(new GetObjectCommand({ Bucket: bucket, Key: obj.key }));
      } catch (error) {
        // Object deleted concurrently between ListObjectsV2 and GetObject: skip without aborting scan.
        if (isObjectGoneOrChangedError(error)) {
          continue;
        }
        throw error;
      }
      const rawBytes = getOut.Body ? await getOut.Body.transformToByteArray() : new Uint8Array();
      totalScanned += 1;

      const staticScan = scanBufferSecurity({
        filename: path.posix.basename(obj.key),
        contentType: getOut.ContentType,
        bytes: rawBytes,
      });
      const reasons = [...staticScan.findings];

      if (!skipHashIntel) {
        const mb = await checkMalwareBazaarHash(staticScan.sha256, {
          authKey: malwareBazaarAuthKey,
        });
        if (mb.malicious) {
          reasons.push(`malwarebazaar:${mb.signature ?? 'hit'}`);
        }
      }

      if (clamavAvailable || yaraAvailable) {
        const tmpFile = path.join(tmpDir, `${staticScan.sha256.slice(0, 16)}.bin`);
        fs.writeFileSync(tmpFile, rawBytes);
        try {
          if (clamavAvailable) {
            const clam = runClamScan(tmpFile);
            if (clam.infected) {
              reasons.push(`clamav:${clam.detail ?? 'infected'}`);
            }
          }
          if (yaraAvailable && yaraRulesPath) {
            const yara = runYaraScan(tmpFile, yaraRulesPath);
            if (yara.matched) {
              reasons.push(`yara:${yara.rules.join(',')}`);
            }
          }
        } finally {
          fs.rmSync(tmpFile, { force: true });
        }
      }

      if (reasons.length > 0) {
        let quarantined = false;
        if (shouldQuarantine) {
          quarantined = await quarantineObject(
            client,
            bucket,
            obj.key,
            staticScan.sha256,
            reasons,
            getOut.ETag
          );
          if (quarantined) {
            quarantinedCount += 1;
            if (obj.key.startsWith('assets/')) {
              urlsToPurge.push(`${CDN_PUBLIC_ORIGIN}/${obj.key}`);
            }
          }
        }
        findings.push({
          key: obj.key,
          size: obj.size,
          sha256: staticScan.sha256,
          reasons,
          quarantined,
        });
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    // Always purge already-quarantined public assets even if a later error interrupts the scan.
    if (shouldPurge && urlsToPurge.length > 0) {
      try {
        purgedUrls = await purgeCloudflareUrls(urlsToPurge);
      } catch (purgeErr) {
        console.error('Cloudflare purge after quarantine failed:', describeError(purgeErr));
      }
    }
  }

  const report: ScanReport = {
    scannedAt: new Date().toISOString(),
    bucket,
    prefixes,
    totalScanned,
    skippedOversized,
    clamavAvailable,
    yaraAvailable,
    dryRun,
    quarantinedCount,
    purgedUrls,
    findings,
  };

  // The job log and the uploaded artifact are public, so both get only the redacted report.
  const published = JSON.stringify(publishReport(report, refKey), null, 2);
  console.log(published);
  if (reportOut) {
    fs.writeFileSync(path.resolve(reportOut), `${published}\n`, 'utf8');
  }
  if (privateReportOut) {
    fs.writeFileSync(
      path.resolve(privateReportOut),
      `${JSON.stringify(privateReport(report, refKey), null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 }
    );
  }

  if (failOnFindings && findings.length > 0) {
    process.exit(2);
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    // Name and message only: an S3 error object can carry the object key from the response body.
    console.error('R2 continuous security scan failed:', describeError(error));
    process.exit(1);
  });
}
