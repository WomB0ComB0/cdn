import { CdnError, encodeBase64Url, type ImageTransform } from '../domain/asset.js';
import type { ImageProxyPort, ImageProxyResponse } from '../domain/ports.js';

const ENCODER = new TextEncoder();
const DEFAULT_IMGPROXY_TIMEOUT_MS = 10_000;
const HEX_RE = /^(?:[0-9a-f]{2})+$/i;

export interface ImgproxySigningSecrets {
  /** Hex-encoded key, same value as imgproxy's IMGPROXY_KEY. */
  readonly keyHex: string | undefined;
  /** Hex-encoded salt, same value as imgproxy's IMGPROXY_SALT. */
  readonly saltHex: string | undefined;
}

export function decodeHex(hex: string | undefined): Uint8Array | null {
  if (!hex || !HEX_RE.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

// Isolate-level cache so the HMAC CryptoKey is imported once rather than on every /img/ request.
let cachedKeyHex: string | null = null;
let cachedKeyPromise: Promise<CryptoKey> | null = null;

function getSigningKey(keyHex: string, keyBytes: Uint8Array): Promise<CryptoKey> {
  if (cachedKeyHex === keyHex && cachedKeyPromise) {
    return cachedKeyPromise;
  }
  cachedKeyHex = keyHex;
  const pending = crypto.subtle
    .importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    .catch((err) => {
      if (cachedKeyPromise === pending) {
        cachedKeyHex = null;
        cachedKeyPromise = null;
      }
      throw err;
    });
  cachedKeyPromise = pending;
  return pending;
}

/**
 * imgproxy URL signature: URL-safe Base64 (no padding) of HMAC-SHA256(key, salt + path), where path is
 * everything after the signature segment, including its leading slash.
 * See https://docs.imgproxy.net/usage/signing_url
 */
export async function signImgproxyPath(key: CryptoKey, salt: Uint8Array, path: string): Promise<string> {
  const pathBytes = ENCODER.encode(path);
  const message = new Uint8Array(salt.byteLength + pathBytes.byteLength);
  message.set(salt, 0);
  message.set(pathBytes, salt.byteLength);
  const mac = await crypto.subtle.sign('HMAC', key, message);
  return encodeBase64Url(new Uint8Array(mac));
}

export class ImgproxyClient implements ImageProxyPort {
  private readonly keyHex: string | undefined;
  private readonly keyBytes: Uint8Array | null;
  private readonly saltBytes: Uint8Array | null;

  constructor(
    private readonly baseUrl: string | undefined,
    private readonly bucketName: string | undefined,
    signing: ImgproxySigningSecrets,
    private readonly fetcher: typeof fetch = fetch,
    private readonly timeoutMs: number = DEFAULT_IMGPROXY_TIMEOUT_MS
  ) {
    this.keyHex = signing.keyHex;
    this.keyBytes = decodeHex(signing.keyHex);
    this.saltBytes = decodeHex(signing.saltHex);
  }

  // Fail closed: without a valid key/salt pair the Worker never sends an unsigned URL to imgproxy.
  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.bucketName && this.keyBytes && this.saltBytes);
  }

  async fetchTransformed(
    method: 'GET' | 'HEAD',
    transform: ImageTransform,
    acceptHeader: string
  ): Promise<ImageProxyResponse> {
    if (!this.isConfigured() || !this.keyHex || !this.keyBytes || !this.saltBytes) {
      throw new CdnError(503, 'Image proxy not configured');
    }

    // transform.sourceKey is canonical (no `%`, `?`, `#`, `\` or dot segments), so imgproxy resolves
    // exactly this key whether or not it percent-decodes the source URL path.
    const sourceUrl = `s3://${this.bucketName}/${transform.sourceKey}`;
    const encodedSource = encodeBase64Url(ENCODER.encode(sourceUrl));
    const path = `/rs:fit:${transform.width}:${transform.height}:0/q:${transform.quality}/${encodedSource}.${transform.format}`;
    const key = await getSigningKey(this.keyHex, this.keyBytes);
    const signature = await signImgproxyPath(key, this.saltBytes, path);
    const base = (this.baseUrl || '').replace(/\/+$/, '');
    const target = `${base}/${signature}${path}`;
    // Call fetch unbound: workerd throws "Illegal invocation" when the global fetch runs with `this`
    // set to another object, which is what `this.fetcher(...)` would do.
    const fetcher = this.fetcher;

    try {
      const upstream = await fetcher(target, {
        method,
        headers: { Accept: acceptHeader },
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      return {
        ok: upstream.ok,
        status: upstream.status,
        headers: upstream.headers,
        body: upstream.body,
      };
    } catch (err) {
      if (err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new CdnError(504, 'Image proxy timed out');
      }
      throw new CdnError(502, 'Image proxy unavailable');
    }
  }
}
