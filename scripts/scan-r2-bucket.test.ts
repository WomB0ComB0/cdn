import { describe, expect, test } from 'bun:test';
import { CopyObjectCommand, DeleteObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import {
  isObjectGoneOrChangedError,
  purgeCloudflareUrls,
  quarantineObject,
} from './scan-r2-bucket.js';

describe('R2 bucket scanner quarantine safety (TLA-ts regression)', () => {
  test('pins CopySourceIfMatch to the scanned ETag before deleting the live key', async () => {
    const sent: unknown[] = [];
    const client: Pick<S3Client, 'send'> = {
      send: (async (command: unknown) => {
        sent.push(command);
        return {};
      }) as S3Client['send'],
    };

    const quarantined = await quarantineObject(
      client,
      'cdn-bucket',
      'assets/u1/bad.pdf',
      'abc123',
      ['pdf:js'],
      '"etag-v1"'
    );

    expect(quarantined).toBe(true);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBeInstanceOf(CopyObjectCommand);
    expect((sent[0] as CopyObjectCommand).input.CopySourceIfMatch).toBe('"etag-v1"');
    expect(sent[1]).toBeInstanceOf(DeleteObjectCommand);
    expect((sent[1] as DeleteObjectCommand).input.Key).toBe('assets/u1/bad.pdf');
  });

  test('aborts without deleting when ETag PreconditionFailed (412) shows a newer clean replacement', async () => {
    const sent: unknown[] = [];
    const client: Pick<S3Client, 'send'> = {
      send: (async (command: unknown) => {
        sent.push(command);
        const err = Object.assign(new Error('PreconditionFailed'), {
          name: 'PreconditionFailed',
          $metadata: { httpStatusCode: 412 },
        });
        throw err;
      }) as S3Client['send'],
    };

    const quarantined = await quarantineObject(
      client,
      'cdn-bucket',
      'assets/u1/replaced.png',
      'abc123',
      ['magic:mismatch'],
      '"etag-v1"'
    );

    expect(quarantined).toBe(false);
    // Must NEVER issue DeleteObjectCommand after CopySourceIfMatch fails.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(CopyObjectCommand);
  });

  test('aborts cleanly without deleting when object vanished (NoSuchKey / 404)', async () => {
    const sent: unknown[] = [];
    const client: Pick<S3Client, 'send'> = {
      send: (async (command: unknown) => {
        sent.push(command);
        throw Object.assign(new Error('NoSuchKey'), {
          name: 'NoSuchKey',
          $metadata: { httpStatusCode: 404 },
        });
      }) as S3Client['send'],
    };

    const quarantined = await quarantineObject(
      client,
      'cdn-bucket',
      'assets/u1/vanished.png',
      'abc123',
      ['magic:mismatch'],
      '"etag-v1"'
    );

    expect(quarantined).toBe(false);
    expect(sent).toHaveLength(1);
  });

  test('rethrows unexpected storage errors instead of swallowing outages', async () => {
    const client: Pick<S3Client, 'send'> = {
      send: (async () => {
        throw Object.assign(new Error('InternalError'), {
          name: 'InternalError',
          $metadata: { httpStatusCode: 500 },
        });
      }) as S3Client['send'],
    };

    expect(isObjectGoneOrChangedError({ name: 'InternalError', $metadata: { httpStatusCode: 500 } })).toBe(false);
    await expect(
      quarantineObject(client, 'cdn-bucket', 'assets/u1/outage.png', 'abc123', ['pdf:js'], '"etag-v1"')
    ).rejects.toThrow('InternalError');
  });

  test('purgeCloudflareUrls cancels every response body and isolates throwing batches', async () => {
    const cancelledCounts = [0, 0];
    const makeTrackedResponse = (status: number, idx: number) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"success":true}'));
        },
        cancel() {
          cancelledCounts[idx] = (cancelledCounts[idx] ?? 0) + 1;
        },
      });
      return new Response(body, { status });
    };

    const urls = Array.from({ length: 65 }, (_, i) => `https://cdn.example/assets/file-${i}.png`);
    let call = 0;
    const fetcher = (async () => {
      call += 1;
      if (call === 1) return makeTrackedResponse(200, 0);
      if (call === 2) throw new Error('network timeout');
      return makeTrackedResponse(200, 1);
    }) as unknown as typeof fetch;

    const purged = await purgeCloudflareUrls(urls, {
      zoneId: 'zone-1',
      apiToken: 'tok-1',
      fetcher,
    });

    await Promise.resolve();
    // Batch 1 (30 URLs) and Batch 3 (5 URLs) succeeded even though Batch 2 threw.
    expect(call).toBe(3);
    expect(purged).toHaveLength(35);
    expect(purged[0]).toBe('https://cdn.example/assets/file-0.png');
    expect(purged[34]).toBe('https://cdn.example/assets/file-64.png');
    // Both response bodies were cancelled.
    expect(cancelledCounts).toEqual([1, 1]);
  });
});
