import { describe, expect, test } from 'bun:test';
import { renderUploadStudioPage } from '../api/pages.js';

// The Upload Studio's inline script is written inside a TypeScript template literal. A template
// literal turns `\s` into `s` and `\u0000` into a raw control character, so a regex written there
// reaches the browser broken unless the template keeps its backslashes.
const inlineScript = (): string => {
  const html = renderUploadStudioPage();
  const match = /<script>([\s\S]*?)<\/script>/.exec(html);
  if (!match?.[1]) throw new Error('no inline script on the Upload Studio page');
  return match[1];
};

describe('Upload Studio inline script', () => {
  test('parses as JavaScript, so the page can run at all', () => {
    expect(() => new Function(inlineScript())).not.toThrow();
  });

  test('keeps the regex escapes as written', () => {
    const script = inlineScript();
    expect(script).toContain(String.raw`/[\u0000-\u001F\u007F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/`);
    expect(script).toContain(String.raw`const HTML_PREFIX_RE = /^\s*(?:<!doctype\s+html|<html\b|<script\b|<iframe\b|<\?php\b)/i;`);
    expect(script).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
  });

  test('still fills in the API and CDN origins', () => {
    const script = inlineScript();
    expect(script).toContain("const API = 'https://api.mikeodnis.dev';");
    expect(script).toContain("const CDN = 'https://cdn.mikeodnis.dev';");
  });

  test('detaches in-flight refreshPromise on session change and guards finally identity (TLA-ts regression)', () => {
    const script = inlineScript();
    expect(script).toContain('refreshPromise = null;');
    expect(script).toContain('if (refreshPromise === pending) refreshPromise = null;');
  });

  test('guards apiFetch retries and loadAssets commits against account switches and stale reloads (TLA-ts regression)', () => {
    const script = inlineScript();
    expect(script).toContain('const startAccountEpoch = accountEpoch;');
    expect(script).toContain('accountEpoch === startAccountEpoch && session?.refresh_token');
    expect(script).toContain('if (refreshed && accountEpoch === startAccountEpoch) return apiFetch(path, opts, false);');
    expect(script).toContain('if (accountEpoch !== startAccountEpoch || seq !== assetsRequestSeq || !session?.access_token) return;');
    expect(script).toContain("{ isRefresh: true }");
    expect(script).toContain("$('asset-list').innerHTML = '';");
  });

  test('guards uploadFile and consumeSharedFile against sign-out/account switches and clears queue/share on session change (TLA-ts regression)', () => {
    const script = inlineScript();
    expect(script).toContain("$('queue').innerHTML = '';");
    expect(script).toContain('if (accountEpoch !== startAccountEpoch || !session?.access_token) return;');
    expect(script).toContain('if (pendingShare !== file || accountEpoch !== startAccountEpoch || !session?.access_token) return;');
  });

  test('guards login-form, Sign 1h, and Delete handlers against stale responses and duplicate deletes (TLA-ts regression)', () => {
    const script = inlineScript();
    expect(script).toContain('let loginRequestSeq = 0;');
    expect(script).toContain('const seq = ++loginRequestSeq;');
    expect(script).toContain('if (accountEpoch !== startAccountEpoch || seq !== loginRequestSeq) return;');
    expect(script).toContain('const deletingAssetIds = new Set();');
    expect(script).toContain('deletingAssetIds.clear();');
    expect(script).toContain('if (accountEpoch !== startAccountEpoch || !session?.access_token || deletingAssetIds.has(a.id)) return;');
  });
});
