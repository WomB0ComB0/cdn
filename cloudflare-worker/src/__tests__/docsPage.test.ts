import { beforeEach, describe, expect, test } from 'bun:test';
import {
  SCALAR_API_REFERENCE_INTEGRITY,
  SCALAR_API_REFERENCE_URL,
  SCALAR_API_REFERENCE_VERSION,
} from '../api/pages.js';
import worker, { type WorkerEnv } from '../index.js';

// /docs runs a third-party bundle on the same origin as the Upload Studio, so the bundle is
// pinned to one exact file, checked with SRI, and is the only outside script the CSP allows.

const ctx = { waitUntil() {} } as unknown as ExecutionContext;

const env: WorkerEnv = {
  R2_BUCKET_NAME: 'cdn',
  R2_BUCKET: {
    async get() {
      return null;
    },
    async head() {
      return null;
    },
  } as unknown as R2Bucket,
};

function fetchDocs(method: 'GET' | 'HEAD' = 'GET'): Promise<Response> {
  return worker.fetch(new Request('https://cdn.mikeodnis.dev/docs', { method }), env, ctx);
}

function parseCsp(header: string): Map<string, string[]> {
  return new Map(
    header
      .split(';')
      .map((d) => d.trim().split(/\s+/))
      .filter((parts) => parts[0])
      .map((parts) => [parts[0] ?? '', parts.slice(1)])
  );
}

type Script = { attrs: Record<string, string>; body: string };

function scripts(html: string): Script[] {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map((m) => ({
    attrs: Object.fromEntries(
      [...(m[1] ?? '').matchAll(/([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'))?/g)].map((a) => [
        a[1] ?? '',
        a[2] ?? a[3] ?? '',
      ])
    ),
    body: m[2] ?? '',
  }));
}

describe('/docs Scalar API reference', () => {
  beforeEach(() => {
    (globalThis as unknown as { caches: { default: Cache } }).caches = {
      default: {
        async match() {
          return undefined;
        },
        async put() {},
        async delete() {
          return false;
        },
      } as unknown as Cache,
    };
  });

  test('pins one exact Scalar release that ships in the npm package', () => {
    expect(SCALAR_API_REFERENCE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(SCALAR_API_REFERENCE_URL).toBe(
      `https://cdn.jsdelivr.net/npm/@scalar/api-reference@${SCALAR_API_REFERENCE_VERSION}/dist/browser/standalone.js`
    );
    // sha384 is 48 bytes, so 64 base64 characters with no padding.
    expect(SCALAR_API_REFERENCE_INTEGRITY).toMatch(/^sha384-[A-Za-z0-9+/]{64}$/);
  });

  test('loads the pinned bundle with integrity and anonymous CORS, never @latest', async () => {
    const res = await fetchDocs();
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('@latest');

    const external = scripts(html).filter((s) => s.attrs['src']);
    expect(external).toHaveLength(1);
    expect(external[0]?.attrs).toMatchObject({
      src: SCALAR_API_REFERENCE_URL,
      integrity: SCALAR_API_REFERENCE_INTEGRITY,
      crossorigin: 'anonymous',
    });
  });

  test('has no inline script code, since the CSP allows none', async () => {
    const html = await (await fetchDocs()).text();
    const inline = scripts(html).filter((s) => !s.attrs['src']);
    expect(inline.length).toBeGreaterThan(0); // the data-configuration holder
    for (const s of inline) {
      expect(s.body.trim()).toBe('');
    }
  });

  test('CSP allows exactly the pinned script URL and no other jsDelivr or font hosts', async () => {
    for (const method of ['GET', 'HEAD'] as const) {
      const header = (await fetchDocs(method)).headers.get('Content-Security-Policy') ?? '';
      const csp = parseCsp(header);
      expect(csp.get('script-src'), method).toEqual(["'self'", SCALAR_API_REFERENCE_URL]);
      expect(csp.get('style-src'), method).toEqual(["'self'", "'unsafe-inline'"]);
      expect(csp.get('font-src'), method).toEqual(["'self'", 'data:']);
      expect(csp.get('connect-src'), method).toEqual([
        "'self'",
        'https://api.mikeodnis.dev',
        'https://cdn.mikeodnis.dev',
      ]);
      expect(csp.get('object-src'), method).toEqual(["'none'"]);
      expect(csp.get('base-uri'), method).toEqual(["'self'"]);
      expect(csp.get('frame-ancestors'), method).toEqual(["'none'"]);

      const sources = [...csp.values()].flat();
      expect(sources, method).not.toContain('https://cdn.jsdelivr.net');
      expect(sources.filter((s) => s.includes('jsdelivr')), method).toEqual([
        SCALAR_API_REFERENCE_URL,
      ]);
      expect(header, method).not.toMatch(/googleapis|gstatic|'unsafe-eval'/);
    }
  });
});
