import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertPrivateReportAllowed,
  describeError,
  privateReport,
  publishReport,
  reasonCategory,
  redactFinding,
  resolveRefKey,
  type RedactedFinding,
  type ScanFinding,
  type ScanReport,
} from './lib/scan-report.js';
import { sha256Hex } from './lib/security-scanner.js';

// Synthetic values only; the ref key is built at runtime so no secret-shaped literal is committed.
const stableKey = () => resolveRefKey({ SCAN_REPORT_REF_KEY: `${crypto.randomUUID()}${crypto.randomUUID()}` });

function privateFinding(): ScanFinding {
  const sha256 = sha256Hex(new TextEncoder().encode(`synthetic-${crypto.randomUUID()}`));
  return {
    key: `private/${crypto.randomUUID()}/${sha256.slice(0, 32)}.zip`,
    size: 48_213,
    sha256,
    reasons: [
      'zip_double_extension:Quarterly-Statement.pdf.exe',
      'zip_unsafe_path:/home/someone/notes.txt',
      'zip_dangerous_entry_ext:exe',
      'clamav:Win.Test.EICAR_HDB-1',
    ],
    quarantined: true,
  };
}

function publicFinding(): ScanFinding {
  const sha256 = sha256Hex(new TextEncoder().encode('public-synthetic'));
  return {
    key: `assets/${crypto.randomUUID()}/${sha256.slice(0, 32)}.svg`,
    size: 912,
    sha256,
    reasons: ['svg_active_content'],
    quarantined: false,
  };
}

function report(findings: ScanFinding[]): ScanReport {
  return {
    scannedAt: '2026-01-01T04:23:00.000Z',
    bucket: 'cdn',
    prefixes: ['assets/', 'private/'],
    totalScanned: 12,
    skippedOversized: 1,
    clamavAvailable: true,
    yaraAvailable: false,
    dryRun: false,
    quarantinedCount: 2,
    purgedUrls: [],
    findings,
  };
}

describe('R2 scan report redaction', () => {
  test('a private finding keeps only its prefix, an HMAC ref and reason categories', () => {
    const finding = privateFinding();
    const refKey = stableKey();

    const out = redactFinding(finding, refKey) as RedactedFinding;
    expect(out).toEqual({
      key: 'private/[redacted]',
      ref: out.ref,
      reasons: ['zip_double_extension', 'zip_unsafe_path', 'zip_dangerous_entry_ext', 'clamav'],
      quarantined: true,
      redacted: true,
    });
    expect(out.ref).toMatch(/^[0-9a-f]{16}$/);

    // Nothing that identifies the object or its contents survives serialisation.
    const json = JSON.stringify(out);
    const [, userId, leaf] = finding.key.split('/');
    for (const secret of [finding.key, userId, leaf, finding.sha256, finding.sha256.slice(0, 8), 'Quarterly', 'notes.txt', 'EICAR']) {
      expect(json).not.toContain(String(secret));
    }
    expect(Object.keys(out)).not.toContain('size');
    expect(Object.keys(out)).not.toContain('sha256');
  });

  test('refs are stable under one key and unlinkable without it', () => {
    const finding = privateFinding();
    const keyA = stableKey();

    const first = redactFinding(finding, keyA) as RedactedFinding;
    const again = redactFinding(finding, keyA) as RedactedFinding;
    const otherKey = redactFinding(finding, stableKey()) as RedactedFinding;
    const perRunA = redactFinding(finding, resolveRefKey({})) as RedactedFinding;
    const perRunB = redactFinding(finding, resolveRefKey({})) as RedactedFinding;

    expect(again.ref).toBe(first.ref);
    expect(otherKey.ref).not.toBe(first.ref);
    expect(perRunA.ref).not.toBe(perRunB.ref);
    expect(resolveRefKey({}).scope).toBe('run');
    expect(keyA.scope).toBe('stable');
  });

  test('a short SCAN_REPORT_REF_KEY is rejected', () => {
    expect(() => resolveRefKey({ SCAN_REPORT_REF_KEY: 'too-short' })).toThrow(/at least 32 characters/);
    expect(resolveRefKey({ SCAN_REPORT_REF_KEY: '   ' }).scope).toBe('run');
  });

  test('public assets/ findings stay in full, everything else is redacted', () => {
    const pub = publicFinding();
    expect(redactFinding(pub, stableKey())).toEqual(pub);

    const refKey = stableKey();
    for (const [key, prefix] of [
      ['staging/u/abc.png', 'staging/[redacted]'],
      ['quarantine/private/u/abc.png', 'quarantine/[redacted]'],
      ['loose-object.bin', '[redacted]'],
      ['/private/u/abc.png', '[redacted]'],
    ] as const) {
      const out = redactFinding({ ...pub, key }, refKey) as RedactedFinding;
      expect(out.key, key).toBe(prefix);
      expect(out.redacted, key).toBe(true);
      expect(JSON.stringify(out), key).not.toContain(pub.sha256);
    }
  });

  test('reason categories drop everything after the first colon', () => {
    expect(reasonCategory('malwarebazaar:AgentTesla')).toBe('malwarebazaar');
    expect(reasonCategory('yara:rule_one,rule_two')).toBe('yara');
    expect(reasonCategory('pdf_active_object:/JavaScript')).toBe('pdf_active_object');
    expect(reasonCategory('magic_mismatch:ext=png,detected=zip')).toBe('magic_mismatch');
    expect(reasonCategory('zip_too_many_entries:70000')).toBe('zip_too_many_entries');
    expect(reasonCategory('empty_file')).toBe('empty_file');
    expect(reasonCategory('Weird Reason <b>')).toBe('other');
    expect(reasonCategory('')).toBe('other');
  });

  test('the published report keeps the totals and redacts only non-public findings', () => {
    const priv = privateFinding();
    const pub = publicFinding();
    const refKey = stableKey();

    const out = publishReport(report([priv, pub]), refKey);
    expect(out.totalScanned).toBe(12);
    expect(out.quarantinedCount).toBe(2);
    expect(out.refScope).toBe('stable');
    expect(out.findings[1]).toEqual(pub);
    const json = JSON.stringify(out);
    expect(json).not.toContain(priv.key);
    expect(json).not.toContain(priv.sha256);
  });

  test('the local private report keeps full detail plus the same ref the public report shows', () => {
    const priv = privateFinding();
    const refKey = stableKey();

    const published = publishReport(report([priv]), refKey).findings[0] as RedactedFinding;
    const full = privateReport(report([priv]), refKey).findings[0];
    expect(full).toEqual({ ...priv, ref: published.ref });
  });

  test('--private-report is refused in CI and allowed locally', () => {
    expect(() => assertPrivateReportAllowed({ GITHUB_ACTIONS: 'true' })).toThrow(/refused in CI/);
    expect(() => assertPrivateReportAllowed({ CI: 'true' })).toThrow(/refused in CI/);
    expect(() => assertPrivateReportAllowed({})).not.toThrow();
  });

  test('the scanner exits before touching R2 when --private-report is passed in CI', () => {
    const out = path.join(fs.mkdtempSync(path.join(import.meta.dir, '.tmp-scan-')), 'private.json');
    try {
      const run = Bun.spawnSync([process.execPath, 'scan-r2-bucket.ts', `--private-report=${out}`], {
        cwd: import.meta.dir,
        env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', GITHUB_ACTIONS: 'true' },
      });
      expect(run.exitCode).toBe(1);
      expect(run.stderr.toString()).toContain('--private-report is for local runs only and is refused in CI');
      expect(fs.existsSync(out)).toBe(false);
    } finally {
      fs.rmSync(path.dirname(out), { recursive: true, force: true });
    }
  });

  test('error lines carry only the name and message', () => {
    const err = Object.assign(new Error('The specified key does not exist.'), {
      name: 'NoSuchKey',
      Key: 'private/u/leaf.png',
      $response: { body: '<Key>private/u/leaf.png</Key>' },
    });
    expect(describeError(err)).toBe('NoSuchKey: The specified key does not exist.');
    expect(describeError({ Key: 'private/u/leaf.png' })).toBe('unknown error');
  });

  test('the nightly workflow uploads only the redacted report and never asks for the private one', () => {
    const workflow = fs
      .readFileSync(path.join(import.meta.dir, '..', '.github', 'workflows', 'cdn-security-scan.yml'), 'utf8')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    expect(workflow).not.toContain('--private-report');
    expect(workflow).toContain('--report=../r2-security-report.json');
    const uploadStep = workflow.slice(workflow.indexOf('actions/upload-artifact'));
    expect(uploadStep).toMatch(/path: r2-security-report\.json\s*$/m);
  });
});
