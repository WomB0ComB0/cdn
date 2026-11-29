import { describe, expect, test } from 'bun:test';
import { applySecurityHeaders, CdnService } from '../application/cdnService.js';
import { AssetPath } from '../domain/asset.js';
import type { EdgeCachePort, ObjectStorePort, StoredObject } from '../domain/ports.js';

function headersFor(contentType: string | null): Headers {
  const headers = new Headers();
  if (contentType !== null) headers.set('Content-Type', contentType);
  applySecurityHeaders(headers);
  return headers;
}

const SANDBOX_CSP = "default-src 'none'; sandbox";

describe('applySecurityHeaders inline allowlist', () => {
  test.each([
    'text/xsl',
    'application/xslt+xml',
    'image/svg+xml',
    'text/html; charset=utf-8',
    'application/xhtml+xml',
    'text/xml',
    'application/xml',
    'application/zip',
    'application/octet-stream',
    'application/x-unknown',
    'multipart/x-mixed-replace',
    'image/pngx',
    'text/plain-evil',
  ])('serves %s as a sandboxed attachment', (contentType) => {
    const headers = headersFor(contentType);
    expect(headers.get('Content-Disposition')).toBe('attachment');
    expect(headers.get('Content-Security-Policy')).toBe(SANDBOX_CSP);
    expect(headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  test.each([
    // Browsers use the last valid comma-separated type, so these would render as HTML.
    'text/plain;charset=gbk, text/html',
    'image/png;x=y, text/html',
    'image/png, text/html',
    'text/plain;a=",", text/html',
    // Only space and tab are HTTP whitespace; anything else makes the type unparseable to a browser.
    '\fimage/png',
    'text/plain\v',
    'image/png ',
    'image/png extra',
    '/png',
    'image/',
  ])('serves malformed or multi-valued type %p as a sandboxed attachment', (contentType) => {
    const headers = headersFor(contentType);
    expect(headers.get('Content-Disposition')).toBe('attachment');
    expect(headers.get('Content-Security-Policy')).toBe(SANDBOX_CSP);
    expect(headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  test('treats a missing Content-Type as opaque bytes', () => {
    const headers = headersFor(null);
    expect(headers.get('Content-Type')).toBe('application/octet-stream');
    expect(headers.get('Content-Disposition')).toBe('attachment');
    expect(headers.get('Content-Security-Policy')).toBe(SANDBOX_CSP);
  });

  test.each([
    'image/png',
    'IMAGE/JPEG; foo=bar',
    'image/webp',
    'image/avif',
    'video/mp4',
    'audio/mpeg',
    'font/woff2',
    'text/plain; charset=utf-8',
    'text/plain ;charset="utf-8"',
    '\timage/png\t',
    'text/css',
    'application/json',
  ])('renders %p inline', (contentType) => {
    const headers = headersFor(contentType);
    expect(headers.get('Content-Disposition')).toBeNull();
    expect(headers.get('Content-Security-Policy')).toBeNull();
    expect(headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  test('keeps PDFs inline with a script-free CSP', () => {
    const headers = headersFor('application/pdf');
    expect(headers.get('Content-Disposition')).toBeNull();
    expect(headers.get('Content-Security-Policy')).toBe(
      "default-src 'none'; base-uri 'none'; form-action 'none'"
    );
  });
});

function storedObject(body: string, contentType: string): StoredObject {
  return {
    size: body.length,
    etag: '"etag"',
    body,
    hasBody: true,
    writeHttpMetadata(headers: Headers) {
      headers.set('Content-Type', contentType);
    },
  };
}

function memoryStore(objects: Record<string, StoredObject>): ObjectStorePort {
  return {
    async get(key) {
      return objects[key] ?? null;
    },
    async head(key) {
      return objects[key] ?? null;
    },
  };
}

function memoryCache(): EdgeCachePort {
  const store = new Map<string, Response>();
  return {
    async match(request) {
      return store.get(request.url)?.clone();
    },
    put(request, response) {
      store.set(request.url, response);
    },
  };
}

const NOW = 1_800_000_000;
// Any value matching the signature format works: the verifier stub below accepts it.
const FAKE_SIG = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');

function serviceWith(objects: Record<string, StoredObject>, cacheTtlPrivate = 3600): CdnService {
  return new CdnService({
    objectStore: memoryStore(objects),
    edgeCache: memoryCache(),
    signatureVerifier: { verify: async () => true },
    imageProxy: {
      isConfigured: () => false,
      fetchTransformed: async () => {
        throw new Error('not used');
      },
    },
    clock: { nowSeconds: () => NOW },
    config: { cacheTtlImmutable: 31536000, cacheTtlPrivate, signingConfigured: true },
  });
}

async function privateCacheControl(service: CdnService, exp: number): Promise<Response> {
  const path = '/private/u1/doc.pdf';
  const url = new URL(`https://cdn.test${path}?exp=${exp}&sig=${FAKE_SIG}`);
  return service.servePrivateAsset(new Request(url), 'GET', AssetPath.parse(path), url);
}

describe('private response caching', () => {
  const objects = { 'private/u1/doc.pdf': storedObject('pdf', 'application/pdf') };

  test('caps browser max-age at the remaining signature lifetime', async () => {
    const res = await privateCacheControl(serviceWith(objects), NOW + 120);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=120, no-transform');
    expect(res.headers.get('CDN-Cache-Control')).toBe('no-store');
  });

  test('uses the configured TTL when the signature outlives it', async () => {
    const res = await privateCacheControl(serviceWith(objects), NOW + 86_400);
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=3600, no-transform');
  });

  test('allows no browser caching for a signature expiring this second', async () => {
    const res = await privateCacheControl(serviceWith(objects), NOW);
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=0, no-transform');
  });
});

describe('public edge cache keys', () => {
  test('a key containing literal %2e%2e cannot occupy another object cache entry', async () => {
    const service = serviceWith({
      'assets/%2e%2e/assets/foo.png': storedObject('other-object', 'image/png'),
      'assets/foo.png': storedObject('expected-object', 'image/png'),
    });

    // Raw path /assets/%252e%252e/assets/foo.png decodes once to the literal key above.
    const trickyUrl = new URL('https://cdn.test/assets/%252e%252e/assets/foo.png');
    const tricky = await service.servePublicAsset(
      new Request(trickyUrl),
      'GET',
      AssetPath.parse(trickyUrl.pathname)
    );
    expect(await tricky.text()).toBe('other-object');

    const normalUrl = new URL('https://cdn.test/assets/foo.png');
    const normal = await service.servePublicAsset(
      new Request(normalUrl),
      'GET',
      AssetPath.parse(normalUrl.pathname)
    );
    expect(await normal.text()).toBe('expected-object');
  });
});
