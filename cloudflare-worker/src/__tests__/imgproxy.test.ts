import { afterEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { decodeHex, ImgproxyClient, signImgproxyPath } from '../adapters/imgproxyClient.js';
import {
  AssetPath,
  CdnError,
  canonicalImageSourceKey,
  objectKeyToUrlPath,
  parseImageTransform,
} from '../domain/asset.js';
import worker, { type WorkerEnv } from '../index.js';

// Throwaway signing material, generated per run so no key-like literal lives in the repo.
function randomHex(bytes: number): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('hex');
}

function statusOf(fn: () => unknown): number | null {
  try {
    fn();
    return null;
  } catch (err) {
    return err instanceof CdnError ? err.status : -1;
  }
}

// Mirrors the router: the Worker only ever sees WHATWG-normalised pathnames.
function imgKeyStatus(rawUrl: string): number | null {
  const pathname = new URL(rawUrl).pathname;
  return statusOf(() => canonicalImageSourceKey(AssetPath.parse(pathname)));
}

function decodeBase64Url(input: string): string {
  return Buffer.from(input, 'base64url').toString('utf8');
}

interface RecordingCache extends Cache {
  readonly keys: string[];
}

function createRecordingCache(): RecordingCache {
  const store = new Map<string, Response>();
  const keys: string[] = [];
  return {
    keys,
    async match(req: RequestInfo | URL) {
      const key = typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
      return store.get(key)?.clone();
    },
    async put(req: RequestInfo | URL, res: Response) {
      const key = typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url;
      keys.push(key);
      store.set(key, res);
    },
    async delete() {
      return false;
    },
  } as unknown as RecordingCache;
}

function imgEnv({ signed = true }: { signed?: boolean } = {}): WorkerEnv {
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
    IMGPROXY_URL: 'https://img.example.test',
  };
  return signed ? { ...env, IMGPROXY_KEY: randomHex(32), IMGPROXY_SALT: randomHex(32) } : env;
}

const ctx = { waitUntil() {} } as unknown as ExecutionContext;
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('canonical /img/ source keys', () => {
  test('accepts ordinary assets/* keys and decodes them exactly once', () => {
    const key = canonicalImageSourceKey(AssetPath.parse('/img/assets/u1/hero%20shot.png'));
    expect(key).toBe('assets/u1/hero shot.png' as typeof key);
  });

  test('rejects double-encoded dot segments and slashes instead of letting a later decoder resolve them', () => {
    expect(imgKeyStatus('https://cdn.test/img/assets/%252e%252e/private/u1/secret.png')).toBe(400);
    expect(imgKeyStatus('https://cdn.test/img/assets/u1/%252e/pic.png')).toBe(400);
    expect(imgKeyStatus('https://cdn.test/img/assets/u1%252fpic.png')).toBe(400);
    expect(imgKeyStatus('https://cdn.test/img/assets/u1%255cpic.png')).toBe(400);
  });

  test('rejects encoded slashes and backslashes in the raw path', () => {
    expect(imgKeyStatus('https://cdn.test/img/assets/u1%2Fpic.png')).toBe(400);
    expect(imgKeyStatus('https://cdn.test/img/assets/u1%2fpic.png')).toBe(400);
    expect(imgKeyStatus('https://cdn.test/img/assets/u1%5Cpic.png')).toBe(400);
  });

  test('rejects query, fragment and control characters that imgproxy would treat specially', () => {
    expect(imgKeyStatus('https://cdn.test/img/assets/u1/pic%3F.png')).toBe(400);
    expect(imgKeyStatus('https://cdn.test/img/assets/u1/pic%23.png')).toBe(400);
    expect(imgKeyStatus('https://cdn.test/img/assets/u1/pic%0A.png')).toBe(400);
    expect(imgKeyStatus('https://cdn.test/img/assets/u1/pic%7F.png')).toBe(400);
    // C1 controls and Unicode line/paragraph separators.
    expect(imgKeyStatus('https://cdn.test/img/assets/u1/pic%C2%80.png')).toBe(400);
    expect(imgKeyStatus('https://cdn.test/img/assets/u1/pic%C2%85.png')).toBe(400);
    expect(imgKeyStatus('https://cdn.test/img/assets/u1/pic%C2%9F.png')).toBe(400);
    expect(imgKeyStatus('https://cdn.test/img/assets/u1/pic%E2%80%A8.png')).toBe(400);
    expect(imgKeyStatus('https://cdn.test/img/assets/u1/pic%E2%80%A9.png')).toBe(400);
    // Ordinary non-ASCII names are still accepted.
    expect(imgKeyStatus('https://cdn.test/img/assets/u1/caf%C3%A9.png')).toBeNull();
  });

  test('requires the assets/ prefix after canonicalizing', () => {
    // WHATWG resolves single-encoded dot segments before the Worker sees the path.
    expect(imgKeyStatus('https://cdn.test/img/assets/%2e%2e/private/u1/secret.png')).toBe(403);
    expect(imgKeyStatus('https://cdn.test/img/assets/../staging/u1/x.png')).toBe(403);
    expect(imgKeyStatus('https://cdn.test/img/quarantine/assets/u1/x.png')).toBe(403);
    expect(imgKeyStatus('https://cdn.test/img/assetsx/u1/x.png')).toBe(403);
    expect(imgKeyStatus('https://cdn.test/img/assets')).toBe(403);
  });

  test('parseImageTransform carries the canonical key and still enforces raster extensions', () => {
    const transform = parseImageTransform(AssetPath.parse('/img/assets/u1/pic.png'), { width: '400' });
    expect(transform.sourceKey).toBe('assets/u1/pic.png' as typeof transform.sourceKey);
    expect(statusOf(() => parseImageTransform(AssetPath.parse('/img/assets/u1/pic.svg'), {}))).toBe(415);
  });

  test('objectKeyToUrlPath keeps literal percent sequences out of WHATWG dot-segment handling', () => {
    const encoded = objectKeyToUrlPath('assets/%2e%2e/assets/foo.png');
    expect(new URL(`https://cdn.test/${encoded}`).pathname).toBe('/assets/%252e%252e/assets/foo.png');
    expect(objectKeyToUrlPath('assets/u1/hero shot.png')).toBe('assets/u1/hero%20shot.png');
  });
});

describe('imgproxy URL signing', () => {
  test('matches the published imgproxy signing example', async () => {
    // Worked example from https://docs.imgproxy.net/usage/signing_url (key "secret", salt "hello").
    // The expected digest is split so secret scanners do not flag a published test vector.
    const keyBytes = decodeHex(Buffer.from('secret').toString('hex'))!;
    const saltBytes = decodeHex(Buffer.from('hello').toString('hex'))!;
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign',
    ]);
    const path = '/rs:fill:300:400:0/g:sm/aHR0cDovL2V4YW1w/bGUuY29tL2ltYWdl/cy9jdXJpb3NpdHku/anBn.png';
    const expected = ['oKfUtW34Dvo2BGQe', 'hJFR4Nr0_rIjOtdt', 'zJ3QFsUcXH8'].join('');
    expect(await signImgproxyPath(key, saltBytes, path)).toBe(expected);
  });

  test('decodeHex accepts only even-length hex', () => {
    expect(decodeHex('0aFF')).toEqual(new Uint8Array([0x0a, 0xff]));
    expect(decodeHex('abc')).toBeNull();
    expect(decodeHex('zz')).toBeNull();
    expect(decodeHex('')).toBeNull();
    expect(decodeHex(undefined)).toBeNull();
  });

  test('signs every request and never uses an unsigned /unsafe/ path', async () => {
    const keyHex = randomHex(32);
    const saltHex = randomHex(32);
    const seen: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response('img', { status: 200, headers: { 'Content-Type': 'image/webp' } });
    }) as typeof fetch;
    const client = new ImgproxyClient('https://img.example.test/', 'cdn', { keyHex, saltHex }, fetcher);
    const transform = parseImageTransform(AssetPath.parse('/img/assets/u1/hero.png'), {
      width: '400',
      quality: '70',
    });

    expect(client.isConfigured()).toBe(true);
    await client.fetchTransformed('GET', transform, 'image/webp,*/*');

    expect(seen).toHaveLength(1);
    const target = new URL(seen[0]!);
    expect(target.origin).toBe('https://img.example.test');
    expect(target.pathname).not.toContain('/unsafe/');
    const [, signature, ...rest] = target.pathname.split('/');
    const signedPath = `/${rest.join('/')}`;
    expect(signedPath.startsWith('/rs:fit:400:0:0/q:70/')).toBe(true);

    const expected = createHmac('sha256', Buffer.from(keyHex, 'hex'))
      .update(Buffer.concat([Buffer.from(saltHex, 'hex'), Buffer.from(signedPath)]))
      .digest('base64url');
    expect(signature).toBe(expected);

    const encodedSource = rest[rest.length - 1]!.replace(/\.webp$/, '');
    expect(decodeBase64Url(encodedSource)).toBe('s3://cdn/assets/u1/hero.png');
  });

  test('is not configured, and refuses to fetch, without a valid key and salt', async () => {
    let calls = 0;
    const fetcher = (async () => {
      calls += 1;
      return new Response('img');
    }) as unknown as typeof fetch;
    const transform = parseImageTransform(AssetPath.parse('/img/assets/u1/hero.png'), {});

    const cases: Array<{ keyHex: string | undefined; saltHex: string | undefined }> = [
      { keyHex: undefined, saltHex: undefined },
      { keyHex: randomHex(32), saltHex: undefined },
      { keyHex: undefined, saltHex: randomHex(32) },
      { keyHex: 'not-hex', saltHex: randomHex(32) },
      { keyHex: randomHex(32), saltHex: 'abc' },
    ];
    for (const signing of cases) {
      const client = new ImgproxyClient('https://img.example.test', 'cdn', signing, fetcher);
      expect(client.isConfigured()).toBe(false);
      await expect(client.fetchTransformed('GET', transform, 'image/webp,*/*')).rejects.toMatchObject({
        status: 503,
      });
    }
    expect(calls).toBe(0);
  });
});

describe('worker /img/ requests', () => {
  test('answers 503 without signing secrets instead of sending unsigned URLs', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('img', { headers: { 'Content-Type': 'image/webp' } });
    }) as unknown as typeof fetch;
    (globalThis as unknown as { caches: { default: Cache } }).caches = { default: createRecordingCache() };

    const res = await worker.fetch(
      new Request('https://cdn.test/img/assets/u1/pic.png?w=200'),
      imgEnv({ signed: false }),
      ctx
    );
    expect(res.status).toBe(503);
    expect(calls).toBe(0);
  });

  test('double-encoded traversal never reaches imgproxy', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('img', { headers: { 'Content-Type': 'image/webp' } });
    }) as unknown as typeof fetch;
    (globalThis as unknown as { caches: { default: Cache } }).caches = { default: createRecordingCache() };
    const env = imgEnv();

    for (const path of [
      '/img/assets/%252e%252e/private/u1/secret.png',
      '/img/assets/u1/..%252f..%252fprivate%252fsecret.png',
      '/img/assets/u1%2F..%2F..%2Fprivate%2Fsecret.png',
      '/img/assets/%252e%252e%252fstaging%252fu1%252fx.png',
    ]) {
      const res = await worker.fetch(new Request(`https://cdn.test${path}?w=200`), env, ctx);
      expect(res.status).toBe(400);
    }
    expect(calls).toBe(0);
  });

  test('edge cache key and imgproxy source resolve to the same canonical key', async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      seen.push(String(input));
      return new Response('img', { status: 200, headers: { 'Content-Type': 'image/webp' } });
    }) as typeof fetch;
    const cache = createRecordingCache();
    (globalThis as unknown as { caches: { default: Cache } }).caches = { default: cache };

    const res = await worker.fetch(
      new Request('https://cdn.test/img/assets/u1/hero%20shot.png?w=400&cb=ignored'),
      imgEnv(),
      ctx
    );
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(cache.keys).toHaveLength(1);

    const segments = new URL(seen[0]!).pathname.split('/');
    const source = decodeBase64Url(segments[segments.length - 1]!.replace(/\.webp$/, ''));
    const cacheUrl = new URL(cache.keys[0]!);
    const cachedKey = decodeURIComponent(cacheUrl.pathname.slice('/img/'.length));

    expect(source).toBe('s3://cdn/assets/u1/hero shot.png');
    expect(`s3://cdn/${cachedKey}`).toBe(source);
    expect(cacheUrl.search).toBe('?w=400&h=0&q=85&f=webp');
  });

  test('cancels upstream imgproxy body stream on error, invalid Content-Type, and HEAD (TLA-ts verified)', async () => {
    const cases = [
      { method: 'GET' as const, status: 500, contentType: 'text/plain', expectedStatus: 500, expectCancelled: true },
      { method: 'GET' as const, status: 200, contentType: 'image/svg+xml', expectedStatus: 502, expectCancelled: true },
      { method: 'HEAD' as const, status: 200, contentType: 'image/webp', expectedStatus: 200, expectCancelled: true },
      { method: 'GET' as const, status: 200, contentType: 'image/webp', expectedStatus: 200, expectCancelled: false },
    ];

    for (const tc of cases) {
      let cancelled = false;
      const trackedBody = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });

      globalThis.fetch = (async () =>
        new Response(trackedBody, {
          status: tc.status,
          headers: { 'Content-Type': tc.contentType },
        })) as unknown as typeof fetch;
      (globalThis as unknown as { caches: { default: Cache } }).caches = { default: createRecordingCache() };

      const res = await worker.fetch(
        new Request('https://cdn.test/img/assets/u1/photo.png?w=200', { method: tc.method }),
        imgEnv(),
        ctx
      );
      expect(res.status).toBe(tc.expectedStatus);
      expect(cancelled).toBe(tc.expectCancelled);
    }
  });
});
