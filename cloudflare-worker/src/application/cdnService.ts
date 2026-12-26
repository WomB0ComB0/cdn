import {
  AssetPath,
  CdnError,
  type HttpMethod,
  objectKeyToUrlPath,
  parseImageTransform,
  parseSignedRequest,
} from '../domain/asset.js';
import type {
  ClockPort,
  EdgeCachePort,
  ImageProxyPort,
  ObjectStorePort,
  SignatureVerifierPort,
  StoredObject,
} from '../domain/ports.js';

export interface CdnServiceConfig {
  readonly cacheTtlImmutable: number;
  readonly cacheTtlPrivate: number;
  readonly signingConfigured: boolean;
}

export interface CdnServiceDeps {
  readonly objectStore: ObjectStorePort;
  readonly edgeCache: EdgeCachePort;
  readonly signatureVerifier: SignatureVerifierPort;
  readonly imageProxy: ImageProxyPort;
  readonly clock: ClockPort;
  readonly config: CdnServiceConfig;
}

async function cancelBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return;
  try {
    await body.cancel();
  } catch {
    // Ignore already-closed/errored stream cancel failures on teardown.
  }
}

export class CdnService {
  constructor(private readonly deps: CdnServiceDeps) {}

  health(): { status: 'healthy'; service: 'cdn-worker' } {
    return { status: 'healthy', service: 'cdn-worker' };
  }

  async servePublicAsset(request: Request, method: HttpMethod, asset: AssetPath): Promise<Response> {
    const hasRange = request.headers.has('range');
    // Canonicalize cache key without query strings so ?cb=<random> cannot bypass Edge Cache and hammer R2.
    const reqUrl = new URL(request.url);
    // Encode the key per segment so literal `%2e%2e` or `%2f` in a key cannot collapse onto another key's cache entry.
    const cacheKey = new Request(`${reqUrl.origin}/${objectKeyToUrlPath(asset.objectKey)}`, { method: 'GET' });
    if (!hasRange && method === 'GET') {
      const cached = await this.deps.edgeCache.match(cacheKey);
      if (cached) {
        return cached;
      }
    }

    const object =
      method === 'HEAD'
        ? await this.deps.objectStore.head(asset.objectKey)
        : await this.deps.objectStore.get(asset.objectKey, {
            headers: request.headers,
            includeConditional: true,
          });

    if (!object) {
      throw new CdnError(404, 'Not Found');
    }

    const response = this.buildObjectResponse(object, method, hasRange, {
      cacheControl: `public, max-age=${this.deps.config.cacheTtlImmutable}, immutable`,
      cdnCacheControl: `public, max-age=${this.deps.config.cacheTtlImmutable}`,
    });

    if (response.status === 200 && method === 'GET') {
      this.deps.edgeCache.put(cacheKey, response.clone());
    }

    return response;
  }

  async servePrivateAsset(
    request: Request,
    method: HttpMethod,
    asset: AssetPath,
    url: URL
  ): Promise<Response> {
    if (!this.deps.config.signingConfigured) {
      throw new CdnError(500, 'Signing secret not configured');
    }

    const nowSeconds = this.deps.clock.nowSeconds();
    const signed = parseSignedRequest(
      asset,
      url.searchParams.get('sig'),
      url.searchParams.get('exp'),
      nowSeconds
    );

    const valid = await this.deps.signatureVerifier.verify(
      signed.pathname,
      signed.expiresRaw,
      signed.signature
    );
    if (!valid) {
      throw new CdnError(403, 'Invalid signature');
    }

    const object =
      method === 'HEAD'
        ? await this.deps.objectStore.head(signed.objectKey)
        : await this.deps.objectStore.get(signed.objectKey, {
            headers: request.headers,
            includeConditional: false,
          });

    if (!object) {
      throw new CdnError(404, 'Not Found');
    }

    // Never let the browser keep serving a signed object after its signature has expired.
    const remainingSeconds = Math.max(0, signed.expiresUnix - nowSeconds);
    const maxAge = Math.min(this.deps.config.cacheTtlPrivate, remainingSeconds);
    return this.buildObjectResponse(object, method, request.headers.has('range'), {
      cacheControl: `private, max-age=${maxAge}, no-transform`,
      cdnCacheControl: 'no-store',
      isPrivate: true,
    });
  }

  async serveTransformedImage(
    _request: Request,
    method: HttpMethod,
    asset: AssetPath,
    url: URL
  ): Promise<Response> {
    // Validate and canonicalize the key first so malformed or non-assets/* paths are rejected the same way
    // whether or not imgproxy is configured.
    const transform = parseImageTransform(asset, {
      width: url.searchParams.get('w'),
      height: url.searchParams.get('h'),
      quality: url.searchParams.get('q'),
      format: url.searchParams.get('f'),
    });

    if (!this.deps.imageProxy.isConfigured()) {
      throw new CdnError(503, 'Image proxy not configured');
    }

    // Canonicalize cache key from sanitized transform params only so arbitrary ?cb= cannot bust Edge Cache / DoS imgproxy.
    // The same canonical sourceKey is what imgproxy is asked to fetch, so cache entry and upstream object always match.
    const cacheKey = new Request(
      `${url.origin}/img/${objectKeyToUrlPath(transform.sourceKey)}?w=${transform.width}&h=${transform.height}&q=${transform.quality}&f=${transform.format}`,
      { method: 'GET' }
    );
    if (method === 'GET') {
      const cached = await this.deps.edgeCache.match(cacheKey);
      if (cached) {
        return cached;
      }
    }

    // Derive canonical Accept header from explicit transform.format rather than forwarding arbitrary client Accept,
    // preventing Accept-header cache poisoning if imgproxy enforces AVIF/WebP detection.
    const canonicalMime = `image/${transform.format === 'jpg' ? 'jpeg' : transform.format}`;
    const upstream = await this.deps.imageProxy.fetchTransformed(method, transform, `${canonicalMime},*/*`);
    if (!upstream.ok) {
      await cancelBody(upstream.body);
      throw new CdnError(upstream.status, 'Image processing failed');
    }

    const upstreamCT = (upstream.headers.get('Content-Type') || '').toLowerCase();
    if (!upstreamCT.startsWith('image/') || upstreamCT.includes('svg')) {
      await cancelBody(upstream.body);
      throw new CdnError(502, 'Invalid upstream image content type');
    }

    // Allowlist only safe media headers from upstream imgproxy (never forward Set-Cookie / Server / X-Powered-By).
    const headers = new Headers();
    headers.set('Content-Type', upstreamCT);
    const upstreamLen = upstream.headers.get('Content-Length');
    if (upstreamLen) headers.set('Content-Length', upstreamLen);
    const upstreamEtag = upstream.headers.get('ETag');
    if (upstreamEtag) headers.set('ETag', upstreamEtag);
    const ttl = this.deps.config.cacheTtlImmutable;
    headers.set('Cache-Control', `public, max-age=${ttl}, immutable`);
    headers.set('CDN-Cache-Control', `public, max-age=${ttl}`);
    applySecurityHeaders(headers);
    applyCorsHeaders(headers);

    if (method === 'HEAD') {
      await cancelBody(upstream.body);
    }

    const response = new Response(method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers,
    });

    if (method === 'GET' && upstream.status === 200) {
      this.deps.edgeCache.put(cacheKey, response.clone());
    }

    return response;
  }

  private buildObjectResponse(
    object: StoredObject,
    method: HttpMethod,
    hasRange: boolean,
    cache: { cacheControl: string; cdnCacheControl?: string; isPrivate?: boolean }
  ): Response {
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set('ETag', object.etag);
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Cache-Control', cache.cacheControl);
    if (cache.cdnCacheControl) {
      headers.set('CDN-Cache-Control', cache.cdnCacheControl);
    }
    if (cache.isPrivate) {
      // Prevent leaking signed ?exp=&sig= query params in Referer headers or search engine indexes
      headers.set('Referrer-Policy', 'no-referrer');
      headers.set('X-Robots-Tag', 'noindex, nofollow');
    }
    applySecurityHeaders(headers);
    applyCorsHeaders(headers);

    if (method === 'GET' && !object.hasBody) {
      return new Response(null, { status: 304, headers });
    }

    let status = 200;
    if (
      hasRange &&
      object.range &&
      object.range.length > 0 &&
      object.range.offset >= 0 &&
      object.range.offset + object.range.length <= object.size
    ) {
      const { offset, length } = object.range;
      headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${object.size}`);
      headers.set('Content-Length', String(length));
      status = 206;
    } else {
      headers.set('Content-Length', String(object.size));
    }

    const body = method === 'HEAD' ? null : (object.body as BodyInit | null);
    return new Response(body, { status, headers });
  }
}

// Media types a browser renders inline without ever running script from the CDN origin. Anything else
// (HTML, SVG, XML/XSL, unknown or missing types) is served as a sandboxed download.
const INLINE_SAFE_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/apng',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'audio/flac',
  'font/woff',
  'font/woff2',
  'font/ttf',
  'font/otf',
  'text/plain',
  'text/css',
  'text/javascript',
  'application/javascript',
  'application/json',
  'application/pdf',
]);

// A single `type/subtype` of RFC 9110 token characters, surrounded only by HTTP whitespace (space, tab).
const MEDIA_TYPE_ESSENCE_RE = /^[ \t]*([!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+)[ \t]*(?:;|$)/i;

/**
 * Returns the media type essence, or null when the header is not exactly one well-formed media type.
 * Browsers split Content-Type on commas and use the last valid type, so a value such as
 * `text/plain;a=b, text/html` must never be read as `text/plain`.
 */
function contentTypeEssence(raw: string | null): string | null {
  if (!raw || raw.includes(',')) {
    return null;
  }
  const match = MEDIA_TYPE_ESSENCE_RE.exec(raw);
  return match ? match[1]!.toLowerCase() : null;
}

export function applySecurityHeaders(headers: Headers): void {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
  if (!headers.get('Content-Type')) {
    headers.set('Content-Type', 'application/octet-stream');
  }
  const essence = contentTypeEssence(headers.get('Content-Type'));

  if (essence === null || !INLINE_SAFE_CONTENT_TYPES.has(essence)) {
    // Force download and sandbox anything that could become an active document on the CDN origin.
    // Subresource loads (<img>, <script>, @font-face) ignore Content-Disposition, so embedding still works.
    headers.set('Content-Disposition', 'attachment');
    headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
  } else if (essence === 'application/pdf') {
    // Restrict PDF responses from executing HTML/form/script contexts while keeping native PDF viewing functional
    headers.set('Content-Security-Policy', "default-src 'none'; base-uri 'none'; form-action 'none'");
  }
}

export function applyCorsHeaders(headers: Headers): void {
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set(
    'Access-Control-Expose-Headers',
    'ETag, Content-Length, Content-Range, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After'
  );
}
