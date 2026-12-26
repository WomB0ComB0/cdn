import { describe, expect, test } from 'bun:test';
import {
  assertSafeHttpsUrl,
  downloadPdfBounded,
  isPrivateOrReservedIp,
} from './ingest-open-pdf.js';

describe('open-PDF ingest SSRF redirect & stream safety (TLA-ts verified)', () => {
  test('blocks all IPv4-mapped IPv6 private/metadata forms (dotted and canonical hex)', () => {
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:172.16.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:100.64.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:7f00:1')).toBe(true); // 127.0.0.1
    expect(isPrivateOrReservedIp('::ffff:a9fe:a9fe')).toBe(true); // 169.254.169.254
    expect(isPrivateOrReservedIp('0:0:0:0:0:ffff:ac10:0001')).toBe(true); // 172.16.0.1
    expect(isPrivateOrReservedIp('64:ff9b::169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:1.1.1.1')).toBe(false);
    expect(isPrivateOrReservedIp('2606:4700:4700::1111')).toBe(false);
  });

  test('rejects unsafe redirect targets (non-default port, credentials, literal IP, http downgrade) before fetching them', async () => {
    const unsafeLocations = [
      'https://mirror.example.org:8443/book.pdf',
      'https://user:pass@mirror.example.org/book.pdf',
      'https://1.1.1.1/book.pdf',
      'https://[2606:4700:4700::1111]/book.pdf',
      'http://mirror.example.org/book.pdf',
    ];

    for (const location of unsafeLocations) {
      let fetchCalls = 0;
      const fetchFn = (async () => {
        fetchCalls += 1;
        return new Response(null, { status: 302, headers: { location } });
      }) as unknown as typeof fetch;

      await expect(
        downloadPdfBounded(new URL('https://books.example.org/open.pdf'), {
          fetchFn,
          assertHostFn: async () => undefined,
        })
      ).rejects.toThrow();

      // Must abort before ever dispatching a second fetch to the unsafe redirect target.
      expect(fetchCalls).toBe(1);
    }
  });

  test('cancels body reader when a stream throws mid-download', async () => {
    let readerCancelCalls = 0;
    let reads = 0;
    const fakeResponse = {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/pdf' }),
      body: {
        getReader() {
          return {
            async read() {
              reads += 1;
              if (reads === 1) {
                return { done: false, value: new Uint8Array([0x25, 0x50, 0x44, 0x46]) };
              }
              throw new Error('socket reset');
            },
            async cancel() {
              readerCancelCalls += 1;
            },
          };
        },
      },
    } as unknown as Response;

    const fetchFn = (async () => fakeResponse) as unknown as typeof fetch;

    await expect(
      downloadPdfBounded(new URL('https://books.example.org/open.pdf'), {
        fetchFn,
        assertHostFn: async () => undefined,
      })
    ).rejects.toThrow('socket reset');
    expect(readerCancelCalls).toBe(1);
  });

  test('accepts safe HTTPS URLs and rejects bracketed IPv6 literals directly', () => {
    expect(() => assertSafeHttpsUrl(new URL('https://books.example.org/a.pdf'))).not.toThrow();
    expect(() => assertSafeHttpsUrl(new URL('https://[::1]/a.pdf'))).toThrow('Refusing literal IP host');
  });
});
