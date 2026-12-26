import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apiFetch, saveSession, type Session } from './cdn-upload.js';
import { checkMalwareBazaarHash } from './lib/security-scanner.js';

function trackedResponse(status: number, bodyText: string, onCancel: () => void): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(bodyText));
        controller.close();
      },
      cancel: onCancel,
    }),
    { status, headers: { 'Content-Type': 'application/json' } }
  );
}

describe('cdn-upload auth refresh & scanner body lifecycle (TLA-ts verified)', () => {
  test('rebuilds request init via factory and cancels discarded 401 body on token refresh', async () => {
    let currentSession: Session = {
      access_token: 'expired-access',
      refresh_token: 'valid-refresh',
      email: 'dev@example.test',
    };
    let res1Cancelled = false;
    let factoryCalls = 0;
    const seenBodies: unknown[] = [];
    const seenAuths: string[] = [];

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/core/auth/refresh')) {
        return new Response(
          JSON.stringify({ access_token: 'fresh-access', refresh_token: 'fresh-refresh' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      seenBodies.push(init?.body);
      seenAuths.push(new Headers(init?.headers).get('Authorization') ?? '');
      if (seenAuths.length === 1) {
        return trackedResponse(401, '{"error":"expired"}', () => {
          res1Cancelled = true;
        });
      }
      return new Response(JSON.stringify({ url: 'https://cdn.test/assets/u1/a.png' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const res = await apiFetch(
      '/v1/media/upload',
      () => {
        factoryCalls += 1;
        return { method: 'POST', body: `fresh-body-${factoryCalls}` };
      },
      true,
      {
        fetchFn,
        loadSessionFn: () => currentSession,
        saveSessionFn: (next) => {
          currentSession = next;
        },
        apiOrigin: 'https://api.example.test',
      }
    );

    expect(res.status).toBe(201);
    expect(factoryCalls).toBe(2);
    expect(seenBodies).toEqual(['fresh-body-1', 'fresh-body-2']);
    expect(seenAuths).toEqual(['Bearer expired-access', 'Bearer fresh-access']);
    expect(res1Cancelled).toBe(true);
    expect(currentSession.access_token).toBe('fresh-access');
    expect(currentSession.refresh_token).toBe('fresh-refresh');
  });

  test('cancels failed refresh response body and preserves existing session', async () => {
    let currentSession: Session = {
      access_token: 'expired-access',
      refresh_token: 'revoked-refresh',
    };
    let saveCalls = 0;
    let refCancelled = false;

    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/v1/core/auth/refresh')) {
        return trackedResponse(401, '{"error":"revoked"}', () => {
          refCancelled = true;
        });
      }
      return new Response('{"error":"expired"}', { status: 401 });
    }) as unknown as typeof fetch;

    const res = await apiFetch('/v1/media/assets', { method: 'GET' }, true, {
      fetchFn,
      loadSessionFn: () => currentSession,
      saveSessionFn: (next) => {
        saveCalls += 1;
        currentSession = next;
      },
      apiOrigin: 'https://api.example.test',
    });

    expect(res.status).toBe(401);
    expect(refCancelled).toBe(true);
    expect(saveCalls).toBe(0);
    expect(currentSession.access_token).toBe('expired-access');
  });

  test('refuses to overwrite session or retry when refresh returns malformed JSON without access_token', async () => {
    let currentSession: Session = {
      access_token: 'expired-access',
      refresh_token: 'valid-refresh',
    };
    let saveCalls = 0;
    let uploadCalls = 0;

    const fetchFn = (async (input: string | URL | Request) => {
      if (String(input).endsWith('/v1/core/auth/refresh')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      uploadCalls += 1;
      return new Response('{"error":"expired"}', { status: 401 });
    }) as unknown as typeof fetch;

    const res = await apiFetch('/v1/media/assets', { method: 'GET' }, true, {
      fetchFn,
      loadSessionFn: () => currentSession,
      saveSessionFn: (next) => {
        saveCalls += 1;
        currentSession = next;
      },
      apiOrigin: 'https://api.example.test',
    });

    expect(res.status).toBe(401);
    expect(uploadCalls).toBe(1);
    expect(saveCalls).toBe(0);
    expect(currentSession.access_token).toBe('expired-access');
  });

  test('writes session atomically with 0600 permissions and no leftover tmp files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdn-upload-session-'));
    try {
      const sessionPath = path.join(tmpDir, 'session.json');
      saveSession({ access_token: 'tok-1', refresh_token: 'ref-1' }, sessionPath);
      const stat = fs.statSync(sessionPath);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(sessionPath, 'utf8'))).toEqual({
        access_token: 'tok-1',
        refresh_token: 'ref-1',
      });
      expect(fs.readdirSync(tmpDir)).toEqual(['session.json']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('checkMalwareBazaarHash cancels response body on non-OK HTTP status', async () => {
    let cancelled = false;
    const result = await checkMalwareBazaarHash('a'.repeat(64), {
      fetcher: async () =>
        trackedResponse(503, 'service unavailable', () => {
          cancelled = true;
        }),
    });

    expect(result.checked).toBe(false);
    expect(cancelled).toBe(true);
  });
});
