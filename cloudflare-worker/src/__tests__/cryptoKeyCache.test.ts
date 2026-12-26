import { describe, expect, spyOn, test } from 'bun:test';
import { HmacSignatureVerifier } from '../adapters/hmacSignatureVerifier.js';
import { ImgproxyClient } from '../adapters/imgproxyClient.js';
import { AssetPath, parseImageTransform } from '../domain/asset.js';

describe('CryptoKey cache transient-failure recovery (TLA-ts regression)', () => {
  test('HmacSignatureVerifier clears cachedKeyPromise on transient importKey failure and recovers', async () => {
    const secret = `transient-hmac-secret-${crypto.randomUUID()}`;
    const verifier = new HmacSignatureVerifier(secret);
    const originalImportKey = crypto.subtle.importKey.bind(crypto.subtle);
    let calls = 0;

    const spy = spyOn(crypto.subtle, 'importKey').mockImplementation(((...args: Parameters<typeof crypto.subtle.importKey>) => {
      calls += 1;
      if (calls === 1) {
        return Promise.reject(new Error('transient subtle crypto failure'));
      }
      return originalImportKey(...args);
    }) as typeof crypto.subtle.importKey);

    try {
      await expect(verifier.verify('/private/u1/file.png', '9999999999', 'bad')).rejects.toThrow(
        'transient subtle crypto failure'
      );
      // Second call must retry importKey rather than returning the poisoned rejected promise.
      const verified = await verifier.verify('/private/u1/file.png', '9999999999', 'bad');
      expect(verified).toBe(false);
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  test('ImgproxyClient clears cachedKeyPromise on transient importKey failure and recovers', async () => {
    const keyHex = Buffer.from(`imgproxy-key-${crypto.randomUUID()}`).toString('hex');
    const saltHex = Buffer.from('imgproxy-salt').toString('hex');
    const fetchedUrls: string[] = [];
    const client = new ImgproxyClient(
      'https://imgproxy.internal',
      'media-bucket',
      { keyHex, saltHex },
      (async (input: string | URL | Request) => {
        fetchedUrls.push(String(input));
        return new Response('ok', { status: 200, headers: { 'Content-Type': 'image/webp' } });
      }) as typeof fetch
    );
    const transform = parseImageTransform(AssetPath.parse('/img/assets/u1/pic.png'), { width: '200' });
    const originalImportKey = crypto.subtle.importKey.bind(crypto.subtle);
    let calls = 0;

    const spy = spyOn(crypto.subtle, 'importKey').mockImplementation(((...args: Parameters<typeof crypto.subtle.importKey>) => {
      calls += 1;
      if (calls === 1) {
        return Promise.reject(new Error('transient imgproxy importKey failure'));
      }
      return originalImportKey(...args);
    }) as typeof crypto.subtle.importKey);

    try {
      await expect(client.fetchTransformed('GET', transform, 'image/webp')).rejects.toThrow(
        'transient imgproxy importKey failure'
      );
      const res = await client.fetchTransformed('GET', transform, 'image/webp');
      expect(res.ok).toBe(true);
      expect(fetchedUrls).toHaveLength(1);
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });
});
