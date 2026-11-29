import { describe, expect, test } from 'bun:test';
import { CDN_SW_JS, renderUploadStudioPage } from '../api/pages.js';

// A file shared to /upload-share can come from the OS share sheet or from a form on any other site,
// and the service worker cannot tell which. These tests pin the safe behaviour: the worker only
// stores the file, and the Upload Studio uploads it only after the signed-in user chooses Upload.

const ORIGIN = 'https://cdn.mikeodnis.dev';
const SHARE_CACHE = 'mike-cdn-share-v1';
const SHARED_FILE_KEY = '/_shared-file';
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);

class FakeCache {
  readonly entries = new Map<string, Response>();
  async put(key: string, res: Response): Promise<void> {
    this.entries.set(key, res);
  }
  async match(key: string): Promise<Response | undefined> {
    return this.entries.get(key)?.clone();
  }
  async delete(key: string): Promise<boolean> {
    return this.entries.delete(key);
  }
  async addAll(): Promise<void> {}
}

class FakeCacheStorage {
  readonly stores = new Map<string, FakeCache>();
  readonly deleted: string[] = [];
  async open(name: string): Promise<FakeCache> {
    let cache = this.stores.get(name);
    if (!cache) {
      cache = new FakeCache();
      this.stores.set(name, cache);
    }
    return cache;
  }
  async keys(): Promise<string[]> {
    return [...this.stores.keys()];
  }
  async delete(name: string): Promise<boolean> {
    this.deleted.push(name);
    return this.stores.delete(name);
  }
  async match(): Promise<undefined> {
    return undefined;
  }
  sharedEntry(): Response | undefined {
    return this.stores.get(SHARE_CACHE)?.entries.get(SHARED_FILE_KEY);
  }
}

async function storeShare(
  caches: FakeCacheStorage,
  share: { name: string; bytes: Uint8Array; type: string; sharedAt: number }
): Promise<void> {
  const cache = await caches.open(SHARE_CACHE);
  await cache.put(
    SHARED_FILE_KEY,
    new Response(share.bytes, {
      headers: {
        'Content-Type': share.type,
        'X-Shared-Filename': encodeURIComponent(share.name),
        'X-Shared-At': String(share.sharedAt),
      },
    })
  );
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

// ---------------------------------------------------------------------------------------------
// Service worker
// ---------------------------------------------------------------------------------------------

type Listener = (event: unknown) => void;

function loadServiceWorker(caches: FakeCacheStorage) {
  const listeners = new Map<string, Listener>();
  const networkCalls: unknown[] = [];
  const fakeSelf = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
    skipWaiting() {},
    clients: { claim: async () => {} },
  };
  // In a real service worker Response.redirect resolves a relative URL against the worker's URL.
  const SwResponse = class extends Response {
    static override redirect(url: string | URL, status?: number): Response {
      return Response.redirect(new URL(String(url), `${ORIGIN}/sw.js`).href, status);
    }
  };
  const fetchSpy = (...args: unknown[]) => {
    networkCalls.push(args);
    return Promise.reject(new Error('network disabled in test'));
  };
  new Function('self', 'caches', 'Response', 'fetch', CDN_SW_JS)(fakeSelf, caches, SwResponse, fetchSpy);
  const listener = (type: string): Listener => {
    const fn = listeners.get(type);
    if (!fn) throw new Error(`service worker has no ${type} listener`);
    return fn;
  };
  return { listener, networkCalls };
}

async function dispatchFetch(listener: Listener, request: Request): Promise<Response | undefined> {
  let responded: Promise<Response> | undefined;
  listener({ request, respondWith: (p: Promise<Response>) => (responded = p) });
  return responded ? await responded : undefined;
}

function sharePost(file?: File): Request {
  const form = new FormData();
  if (file) form.append('file', file);
  form.append('title', 'shared');
  return new Request(`${ORIGIN}/upload-share`, {
    method: 'POST',
    body: form,
    headers: { Referer: 'https://elsewhere.example/' },
  });
}

describe('Upload Studio service worker share handoff', () => {
  test('stores a shared file with a timestamp and opens /upload?shared=1, without uploading it', async () => {
    const caches = new FakeCacheStorage();
    const sw = loadServiceWorker(caches);

    const before = Date.now();
    const res = await dispatchFetch(
      sw.listener('fetch'),
      sharePost(new File(['shared bytes'], 'notes.txt', { type: 'text/plain' }))
    );
    const after = Date.now();

    expect(res?.status).toBe(303);
    expect(res?.headers.get('Location')).toBe(`${ORIGIN}/upload?shared=1`);
    const stored = caches.sharedEntry();
    expect(stored).toBeDefined();
    expect(await stored?.clone().text()).toBe('shared bytes');
    expect(stored?.headers.get('X-Shared-Filename')).toBe('notes.txt');
    const sharedAt = Number(stored?.headers.get('X-Shared-At'));
    expect(sharedAt).toBeGreaterThanOrEqual(before);
    expect(sharedAt).toBeLessThanOrEqual(after);
    // The worker never talks to the media API; uploading is the page's job, after a click.
    expect(sw.networkCalls).toHaveLength(0);
    expect(CDN_SW_JS).not.toContain('/v1/media');
  });

  test('a new share replaces the stored one, and a share without a file leaves nothing behind', async () => {
    const caches = new FakeCacheStorage();
    const sw = loadServiceWorker(caches);

    await dispatchFetch(sw.listener('fetch'), sharePost(new File(['first'], 'a.txt', { type: 'text/plain' })));
    await dispatchFetch(sw.listener('fetch'), sharePost(new File(['second'], 'b.txt', { type: 'text/plain' })));
    expect(await caches.sharedEntry()?.clone().text()).toBe('second');

    const res = await dispatchFetch(sw.listener('fetch'), sharePost());
    expect(res?.status).toBe(303);
    expect(caches.sharedEntry()).toBeUndefined();
  });

  test('activate drops older shell caches and keeps the pending share', async () => {
    const caches = new FakeCacheStorage();
    await caches.open('mike-cdn-shell-v1');
    await caches.open('mike-cdn-shell-v2');
    await caches.open('unrelated-cache');
    await storeShare(caches, { name: 'a.png', bytes: PNG_BYTES, type: 'image/png', sharedAt: Date.now() });
    const sw = loadServiceWorker(caches);

    let pending: Promise<unknown> | undefined;
    sw.listener('activate')({ waitUntil: (p: Promise<unknown>) => (pending = p) });
    await pending;

    expect(await caches.keys()).toEqual(['mike-cdn-shell-v2', 'unrelated-cache', SHARE_CACHE]);
  });
});

// ---------------------------------------------------------------------------------------------
// Upload Studio page
// ---------------------------------------------------------------------------------------------

class FakeClassList {
  private readonly names: Set<string>;
  constructor(initial: string) {
    this.names = new Set(initial.split(/\s+/).filter(Boolean));
  }
  add(...names: string[]): void {
    for (const n of names) this.names.add(n);
  }
  remove(...names: string[]): void {
    for (const n of names) this.names.delete(n);
  }
  contains(name: string): boolean {
    return this.names.has(name);
  }
  toggle(name: string, force?: boolean): boolean {
    const on = force ?? !this.names.has(name);
    if (on) this.names.add(name);
    else this.names.delete(name);
    return on;
  }
}

type Handler = ((event?: unknown) => unknown) | null;

class FakeElement {
  textContent = '';
  innerHTML = '';
  value = '';
  disabled = false;
  className = '';
  readonly style: Record<string, string> = {};
  readonly classList: FakeClassList;
  onclick: Handler = null;
  private readonly parts = new Map<string, FakeElement>();
  constructor(classes = '') {
    this.classList = new FakeClassList(classes);
  }
  get hidden(): boolean {
    return this.classList.contains('hidden');
  }
  querySelector(selector: string): FakeElement {
    let el = this.parts.get(selector);
    if (!el) {
      el = new FakeElement();
      this.parts.set(selector, el);
    }
    return el;
  }
  prepend(): void {}
  append(): void {}
  appendChild(): void {}
  click(): void {}
  focus(): void {}
}

interface FetchCall {
  readonly url: string;
  readonly init: RequestInit;
}

function newSession() {
  // Built at runtime so no credential-shaped literal lands in the repo.
  return {
    access_token: `test-access-${crypto.randomUUID()}`,
    refresh_token: `test-refresh-${crypto.randomUUID()}`,
    user: { email: 'owner@example.test' },
  };
}

function loadUploadStudio(opts: { search: string; caches: FakeCacheStorage; session?: object }) {
  const html = renderUploadStudioPage();
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  if (!script) throw new Error('no inline script on the Upload Studio page');

  // One fake element per id in the markup, with its initial classes and selected option.
  const elements = new Map<string, FakeElement>();
  for (const tag of html.matchAll(/<[a-z]+\b([^>]*)>/g)) {
    const attrs = tag[1] ?? '';
    const id = /\bid="([^"]+)"/.exec(attrs)?.[1];
    if (!id) continue;
    const el = new FakeElement(/\bclass="([^"]*)"/.exec(attrs)?.[1] ?? '');
    el.disabled = /\sdisabled\b/.test(attrs);
    elements.set(id, el);
  }
  for (const select of html.matchAll(/<select id="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const selected = /<option value="([^"]+)" selected>/.exec(select[2] ?? '')?.[1];
    const el = elements.get(select[1] ?? '');
    if (el && selected) el.value = selected;
  }

  const stored = new Map<string, string>();
  if (opts.session) stored.set('mike_cdn_session_v1', JSON.stringify(opts.session));
  const location = { search: opts.search };
  const fetchCalls: FetchCall[] = [];
  const fetchSpy = async (url: string, init: RequestInit = {}): Promise<Response> => {
    fetchCalls.push({ url, init });
    if (url.endsWith('/v1/media/upload')) return Response.json({ url: `${ORIGIN}/private/u/x.png` });
    if (url.includes('/v1/media/assets')) return Response.json({ assets: [] });
    if (url.endsWith('/v1/core/auth/logout')) return new Response(null, { status: 204 });
    return new Response('not found', { status: 404 });
  };

  const globals: Record<string, unknown> = {
    document: {
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: () => new FakeElement(),
    },
    window: { caches: opts.caches, addEventListener() {} },
    navigator: {},
    localStorage: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => stored.set(k, v),
      removeItem: (k: string) => stored.delete(k),
    },
    location,
    history: {
      replaceState: (_state: unknown, _title: string, url: string) => {
        location.search = new URL(url, ORIGIN).search;
      },
    },
    caches: opts.caches,
    fetch: fetchSpy,
    setTimeout: () => 0,
    clearTimeout: () => {},
    confirm: () => false,
    prompt: () => null,
  };
  new Function(...Object.keys(globals), script)(...Object.values(globals));

  const el = (id: string): FakeElement => {
    const found = elements.get(id);
    if (!found) throw new Error(`no #${id} on the Upload Studio page`);
    return found;
  };
  const uploads = () => fetchCalls.filter((c) => c.url.endsWith('/v1/media/upload'));
  const shareReady = () => waitFor(() => !el('share-card').hidden && !el('share-upload-btn').disabled, 'share card');
  return { el, location, uploads, shareReady };
}

describe('Upload Studio shared-file review', () => {
  test('the share card defaults to private in the markup', () => {
    const html = renderUploadStudioPage();
    const select = /<select id="share-visibility"[^>]*>([\s\S]*?)<\/select>/.exec(html)?.[1] ?? '';
    expect(select).toContain('<option value="private" selected>');
    expect(select).not.toMatch(/value="public" selected/);
    expect(html).toMatch(/<button id="share-upload-btn"[^>]*\sdisabled>/);
  });

  test('a shared file is shown with its name, size and type, and waits for an Upload click', async () => {
    const caches = new FakeCacheStorage();
    await storeShare(caches, { name: 'photo.png', bytes: PNG_BYTES, type: 'image/png', sharedAt: Date.now() });
    const session = newSession();
    const page = loadUploadStudio({ search: '?shared=1', caches, session });

    await page.shareReady();
    await settle();
    expect(page.uploads()).toHaveLength(0);
    expect(page.el('share-name').textContent).toBe('photo.png');
    expect(page.el('share-meta').textContent).toBe('16 B · image/png');
    expect(page.el('share-visibility').value).toBe('private');
    expect(page.location.search).toBe('');
    expect(caches.sharedEntry()).toBeUndefined();

    page.el('share-upload-btn').onclick?.();
    await waitFor(() => page.uploads().length === 1, 'upload request');
    const call = page.uploads()[0];
    const body = call?.init.body as FormData;
    expect(body.get('visibility')).toBe('private');
    expect((body.get('file') as File).name).toBe('photo.png');
    expect(new Headers(call?.init.headers).get('Authorization')).toBe(`Bearer ${session.access_token}`);
    expect(page.el('share-card').hidden).toBe(true);
  });

  test('public is used only when the user picks it', async () => {
    const caches = new FakeCacheStorage();
    await storeShare(caches, { name: 'photo.png', bytes: PNG_BYTES, type: 'image/png', sharedAt: Date.now() });
    const page = loadUploadStudio({ search: '?shared=1', caches, session: newSession() });

    await page.shareReady();
    page.el('share-visibility').value = 'public';
    page.el('share-upload-btn').onclick?.();
    await waitFor(() => page.uploads().length === 1, 'upload request');
    expect((page.uploads()[0]?.init.body as FormData).get('visibility')).toBe('public');
  });

  test('Discard drops the shared file without uploading it', async () => {
    const caches = new FakeCacheStorage();
    await storeShare(caches, { name: 'photo.png', bytes: PNG_BYTES, type: 'image/png', sharedAt: Date.now() });
    const page = loadUploadStudio({ search: '?shared=1', caches, session: newSession() });

    await page.shareReady();
    page.el('share-discard-btn').onclick?.();
    expect(page.el('share-card').hidden).toBe(true);
    page.el('share-upload-btn').onclick?.();
    await settle();
    expect(page.uploads()).toHaveLength(0);
  });

  test('an expired share is thrown away and never shown', async () => {
    const caches = new FakeCacheStorage();
    await storeShare(caches, {
      name: 'photo.png',
      bytes: PNG_BYTES,
      type: 'image/png',
      sharedAt: Date.now() - 11 * 60 * 1000,
    });
    const page = loadUploadStudio({ search: '?shared=1', caches, session: newSession() });

    await waitFor(() => caches.sharedEntry() === undefined, 'stale share removal');
    await settle();
    expect(page.el('share-card').hidden).toBe(true);
    expect(page.uploads()).toHaveLength(0);
  });

  test('a share that arrives before sign-in still asks first after signing in', async () => {
    const caches = new FakeCacheStorage();
    await storeShare(caches, { name: 'photo.png', bytes: PNG_BYTES, type: 'image/png', sharedAt: Date.now() });
    const page = loadUploadStudio({ search: '?shared=1', caches });

    await settle();
    expect(page.el('share-card').hidden).toBe(true);
    expect(page.location.search).toBe('?shared=1');
    expect(caches.sharedEntry()).toBeDefined();

    page.el('manual-token').value = newSession().access_token;
    page.el('manual-token-btn').onclick?.();
    await waitFor(() => !page.el('share-card').hidden, 'share card after sign-in');
    await settle();
    expect(page.uploads()).toHaveLength(0);
  });

  test('signing out clears the stored share and the card', async () => {
    const caches = new FakeCacheStorage();
    await storeShare(caches, { name: 'photo.png', bytes: PNG_BYTES, type: 'image/png', sharedAt: Date.now() });
    const page = loadUploadStudio({ search: '?shared=1', caches, session: newSession() });
    await page.shareReady();

    // A second share arrives in the background before the user signs out.
    await storeShare(caches, { name: 'later.png', bytes: PNG_BYTES, type: 'image/png', sharedAt: Date.now() });
    page.el('logout-btn').onclick?.();
    await settle();

    expect(caches.deleted).toContain(SHARE_CACHE);
    expect(caches.sharedEntry()).toBeUndefined();
    expect(page.el('share-card').hidden).toBe(true);
    page.el('share-upload-btn').onclick?.();
    await settle();
    expect(page.uploads()).toHaveLength(0);
  });

  test('a shared file that fails the pre-flight check cannot be uploaded', async () => {
    const caches = new FakeCacheStorage();
    await storeShare(caches, {
      name: 'page.png',
      bytes: new TextEncoder().encode('<!doctype html><script>1</script>'),
      type: 'image/png',
      sharedAt: Date.now(),
    });
    const page = loadUploadStudio({ search: '?shared=1', caches, session: newSession() });

    await waitFor(() => !page.el('share-error').hidden, 'pre-flight error');
    expect(page.el('share-error').textContent).toContain('Cannot upload');
    expect(page.el('share-upload-btn').disabled).toBe(true);
    page.el('share-upload-btn').onclick?.();
    await settle();
    expect(page.uploads()).toHaveLength(0);
  });

  test('bidi and control characters in a shared name are neutralised before display', async () => {
    const caches = new FakeCacheStorage();
    await storeShare(caches, {
      name: 'invoice‮gnp.exe',
      bytes: PNG_BYTES,
      type: 'image/png',
      sharedAt: Date.now(),
    });
    const page = loadUploadStudio({ search: '?shared=1', caches, session: newSession() });

    await waitFor(() => !page.el('share-error').hidden, 'pre-flight error');
    expect(page.el('share-name').textContent).toBe('invoice�gnp.exe');
    expect(page.el('share-upload-btn').disabled).toBe(true);
  });
});
