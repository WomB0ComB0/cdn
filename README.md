# Edge CDN — `cdn.mikeodnis.dev`

[![CI](https://img.shields.io/github/actions/workflow/status/WomB0ComB0/cdn/test.yml?branch=main&label=CI)](https://github.com/WomB0ComB0/cdn/actions/workflows/test.yml)
[![Status](https://img.shields.io/badge/Status-status.mikeodnis.dev-4bde81?logo=betterstack&logoColor=white)](https://status.mikeodnis.dev)
[![Release](https://img.shields.io/github/v/release/WomB0ComB0/cdn)](https://github.com/WomB0ComB0/cdn/releases)
[![License](https://img.shields.io/github/license/WomB0ComB0/cdn)](LICENSE)

Production Edge CDN for `mikeodnis.dev` powered by **Cloudflare Workers** + **Cloudflare R2**, architected with **Hexagonal Architecture (Ports & Adapters)** in strict TypeScript, using [`@resq-systems/types`](https://github.com/resq-software/npm) & [`@resq-systems/logger`](https://github.com/resq-software/npm), native **Cloudflare Edge Rate Limiting bindings** + weighted sliding-window isolate fallback, Workers Logs & Traces observability, a **Live Console** base route + **Upload Studio PWA** (`/upload`), **Android TWA APK** + desktop CLI uploaders, LLM/AEO & RFC 9116 discovery endpoints, and paired with [`WomB0ComB0/api`](https://github.com/WomB0ComB0/api) (`api.mikeodnis.dev`).

> **Single Source of Truth**: Core Auth (`core-service`), Go Hexagonal Media uploads & HMAC signing (`media-service`), Hasura GraphQL, and the Caddy TLS/routing gateway (`gateway`) live in [`WomB0ComB0/api`](https://github.com/WomB0ComB0/api). This repository is focused exclusively on the **Edge CDN Worker**, R2 static asset scripts, and the optional `imgproxy` transform container.

---

## System Topology (Edge + Control Plane)

![Unified API Gateway and Edge CDN Topology](./docs/diagrams/platform-architecture.svg)

*Interactive standalone diagram: [`docs/diagrams/platform-architecture.html`](./docs/diagrams/platform-architecture.html)*

---

## Worker Hexagonal Architecture (Ports & Adapters)

Mirrors [`WomB0ComB0/go-hexagonal`](https://github.com/WomB0ComB0/go-hexagonal) and `api/services/media`. Layer dependency boundaries are enforced automatically on every test run via [`cloudflare-worker/src/__tests__/architecture.test.ts`](./cloudflare-worker/src/__tests__/architecture.test.ts):

- `src/domain/*` has **zero** imports from `application/`, `adapters/`, `api/`, `node:*`, or `@cloudflare/*`.
- `src/application/*` depends **only** on `domain/` models & ports — never on concrete adapters or HTTP routing.

```mermaid
flowchart TB
    Entry["src/index.ts\nComposition Root (WorkerEnv + ExecutionContext)"]

    subgraph Primary["Primary / Driving Adapter"]
        Router["src/api/router.ts\nHTTP Dispatch · Tiered Rate Limit · Method Guard · CORS · @resq-systems/logger"]
    end

    subgraph App["Application Layer (Use Cases)"]
        Service["src/application/cdnService.ts\nservePublicAsset · servePrivateAsset · serveTransformedImage\nSVG/XML CSP Sandbox · nosniff · Range/206 · ETag/304"]
    end

    subgraph Domain["Domain Core (Pure TS — Zero Runtime / SDK Imports)"]
        Models["src/domain/asset.ts & rateLimit.ts\nBranded ObjectKey · Pathname · UnixSeconds (@resq-systems/types)\nAssetPath · SignedRequest · ImageTransform · CdnRateLimitPolicy · CdnError"]
        Ports["src/domain/ports.ts\nObjectStorePort · EdgeCachePort · SignatureVerifierPort · ImageProxyPort · RateLimiterPort · ClockPort"]
    end

    subgraph Secondary["Secondary / Driven Adapters"]
        R2Adapter["src/adapters/r2ObjectStore.ts\nCloudflare R2Bucket (Range + onlyIf)"]
        CacheAdapter["src/adapters/cfEdgeCache.ts\ncaches.default + ctx.waitUntil()"]
        HmacAdapter["src/adapters/hmacSignatureVerifier.ts\nIsolate-cached CryptoKey · Timing-Safe HMAC-SHA256"]
        ImgAdapter["src/adapters/imgproxyClient.ts\nHTTP fetch · 10s AbortSignal timeout -> 504/502"]
        RlAdapter["src/adapters/cfRateLimiter.ts\nCloudflare RateLimit Bindings + Isolate Sliding-Window Fallback"]
    end

    Entry --> Router & Service & R2Adapter & CacheAdapter & HmacAdapter & ImgAdapter & RlAdapter
    Router --> Service & RlAdapter
    Service --> Models & Ports
    R2Adapter -.->|"implements"| Ports
    CacheAdapter -.->|"implements"| Ports
    HmacAdapter -.->|"implements"| Ports
    ImgAdapter -.->|"implements"| Ports
    RlAdapter -.->|"implements"| Ports
```

---

## Request Flows (Public Edge Cache vs. Signed Private Assets)

```mermaid
sequenceDiagram
    participant Client
    participant MediaAPI as api.mikeodnis.dev<br/>(Go media-service)
    participant Worker as cdn.mikeodnis.dev<br/>(cdn-worker)
    participant Cache as Edge Cache<br/>(caches.default)
    participant R2 as Cloudflare R2 (cdn)

    rect rgba(37, 198, 138, 0.08)
        Note over Client,R2: Public Asset Flow (/assets/*)
        Client->>Worker: GET /assets/<uid>/<hash>.png
        Worker->>Cache: caches.default.match(request)
        alt Edge Cache Hit
            Cache-->>Worker: Cached immutable Response
            Worker-->>Client: 200 OK (public, max-age=31536000, immutable)
        else Edge Cache Miss
            Worker->>R2: R2_BUCKET.get("assets/<uid>/<hash>.png", { range, onlyIf })
            R2-->>Worker: Object stream + ETag + metadata
            Worker->>Cache: ctx.waitUntil(cache.put(...))
            Worker-->>Client: 200 / 206 / 304 + nosniff (+ CSP sandbox if SVG/XML)
        end
    end

    rect rgba(56, 142, 235, 0.08)
        Note over Client,R2: Private Asset Flow (/private/*)
        Client->>MediaAPI: POST /v1/media/sign { key: "private/<uid>/<file>", expires_in: 120 }
        Note over MediaAPI: HMAC-SHA256(SIGNING_SECRET, "/private/<uid>/<file>:<exp>")<br/>unpadded Base64URL
        MediaAPI-->>Client: { url: "https://cdn.mikeodnis.dev/private/...?exp=...&sig=..." }

        Client->>Worker: GET /private/<uid>/<file>?exp=...&sig=...
        Worker->>Worker: parseSignedRequest() + cached CryptoKey timingSafeEqual()
        alt Missing, expired, or invalid signature
            Worker-->>Client: 403 Forbidden
        else Valid signature
            Worker->>R2: R2_BUCKET.get("private/<uid>/<file>", { range })
            R2-->>Worker: Object stream + ETag
            Worker-->>Client: 200 / 206 (private, CDN-Cache-Control: no-store, no-referrer, noindex)
        end
    end
```

---

## Automated CI/CD Pipeline

```mermaid
flowchart LR
    Push["Push / PR to main"]

    subgraph TestWF["CI & Security Checks (.github/workflows/test.yml)"]
        WCI["worker-ci\nBun typecheck · unit & Hexagonal tests\nwrangler deploy --dry-run (bundle size)"]
        SA["security-audit\nbun audit --audit-level=high\ncommitted .env / key guard"]
        VC["validate-compose\ndocker compose config -q"]
    end

    subgraph DeployWF["Deploy CDN Worker (.github/workflows/deploy.yml)"]
        Dep["Test & Deploy\nbunx wrangler deploy\n(CLOUDFLARE_API_TOKEN)"]
        Smoke["Post-Deploy Live Smoke Check\n/health -> 200\nunsigned /private/* -> 403\nHSTS & nosniff verified"]
    end

    Push --> WCI & SA & VC
    Push -->|"cloudflare-worker/** on main"| Dep --> Smoke
```

Weekly grouped dependency PRs are managed automatically via [`.github/dependabot.yml`](./.github/dependabot.yml) (`bun` + `github-actions`). All workflows are audited with `zizmor` (`0` findings) with 40-char commit SHA pinning and `persist-credentials: false`.

### SemVer Releases (`.github/workflows/release.yml`)

Pushing an annotated SemVer tag (`vX.Y.Z`) or triggering `workflow_dispatch` runs typecheck, unit + Hexagonal tests, `bun audit --audit-level=high`, builds a reproducible `cdn-worker-vX.Y.Z.tar.gz` + `SHA256SUMS.txt`, deploys to Cloudflare Workers production with live smoke verification, and publishes a GitHub Release with categorized notes ([`.github/release.yml`](./.github/release.yml)).

---

## Security & Performance Controls

![Security and Edge Trust Boundaries](./docs/diagrams/security-trust-boundaries.svg)

*Interactive standalone diagrams: [`docs/diagrams/security-trust-boundaries.html`](./docs/diagrams/security-trust-boundaries.html) · [`docs/diagrams/presigned-upload-sequence.html`](./docs/diagrams/presigned-upload-sequence.html)*

| Control | Implementation | Protection / Benefit |
| :--- | :--- | :--- |
| **Tiered Per-Visitor Edge Rate Limiting** | [`rateLimit.ts`](./cloudflare-worker/src/domain/rateLimit.ts) + [`cfRateLimiter.ts`](./cloudflare-worker/src/adapters/cfRateLimiter.ts) | Native Cloudflare `ratelimits` bindings (`/img/*` 60/60s, `/private/*` 120/60s, `/assets/*` 300/60s) keyed by constant-time verified `X-Gateway-Proxy-Secret` + `X-Gateway-Client-IP` behind Railway Caddy (falling back to edge `CF-Connecting-IP`), with IPv4 clients keyed by address and IPv6 clients by /64 prefix ([`clientIp.ts`](./cloudflare-worker/src/domain/clientIp.ts)), bounded weighted sliding-window isolate fallback, and IETF `RateLimit-*` + `Retry-After` headers |
| **SVG / XML Sandboxing & Attachment Guard** | [`cdnService.ts`](./cloudflare-worker/src/application/cdnService.ts) | Renders only an allowlist of passive types inline; everything else (SVG, HTML, XML/XSL, unknown) gets `Content-Disposition: attachment` plus `Content-Security-Policy: default-src 'none'; sandbox`, and `X-Content-Type-Options: nosniff` on every response (incl. `404`/`405`/errors) |
| **Isolate-Cached HMAC Verification & Private Hygiene** | [`hmacSignatureVerifier.ts`](./cloudflare-worker/src/adapters/hmacSignatureVerifier.ts) + [`cdnService.ts`](./cloudflare-worker/src/application/cdnService.ts) | Pre-crypto regex bounds on `exp`/`sig`, isolate-cached WebCrypto `CryptoKey` + `timingSafeEqual`, plus `CDN-Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and `X-Robots-Tag: noindex, nofollow` on `/private/*` |
| **Path Traversal, Quarantine & Transform Allowlist** | [`asset.ts`](./cloudflare-worker/src/domain/asset.ts) + [`cdnService.ts`](./cloudflare-worker/src/application/cdnService.ts) | Rejects malformed percent-encoding, `..`, `//`, `\`, NUL & bidi runes (`400`); unconfirmed `staging/*` objects are never servable (`404`); `/img/*` fail-closes to raster `assets/*` only (`403` on non-`assets/*`, `415` on SVG/PDF/ZIP), derives canonical `Accept` from explicit `f`, strips query-busters from edge cache keys, and rejects upstream SVG (`502`) |
| **Client Pre-Flight Upload Safety & Session Hygiene** | [`pages.ts`](./cloudflare-worker/src/api/pages.ts) + [`cdn-upload.ts`](./scripts/cdn-upload.ts) | Local WSTG-BUSL-08/09 magic-byte + entity-decoded SVG scanning before bytes leave the device (`@resq-systems/security` in CLI), single-flight refresh with `sessionEpoch` logout-race protection, server-side logout revocation, same-origin `sw.js` with `100 MiB` share cap, and Web Share Target files held for review (private by default, uploaded only after an explicit click, expired after 10 minutes, cleared on sign-out) |
| **Branded Domain Types** | [`@resq-systems/types`](https://github.com/resq-software/npm) | Nominal `ObjectKey`, `Pathname`, `UnixSeconds` brands + curried range guards (`isInRange`, `isNonEmptyString`) |
| **Bounded Upstream Timeout & Loopback `imgproxy`** | [`imgproxyClient.ts`](./cloudflare-worker/src/adapters/imgproxyClient.ts) + [`docker-compose.yml`](./docker-compose.yml) | `AbortSignal.timeout(10_000)` (`504`/`502`), allowlisted upstream headers, HMAC-SHA256 signed imgproxy URLs (`503` until `IMGPROXY_KEY`/`IMGPROXY_SALT` secrets are set), optional imgproxy v4 bound to `127.0.0.1:8080` that requires signatures and only reads `s3://cdn/assets/` |
| **O(1) Edge Delivery** | [`cfEdgeCache.ts`](./cloudflare-worker/src/adapters/cfEdgeCache.ts) + [`r2ObjectStore.ts`](./cloudflare-worker/src/adapters/r2ObjectStore.ts) | Non-blocking `ctx.waitUntil(cache.put(...))` with query-stripped canonical keys, bounded `Range`/`206` streaming, `HEAD` without body reads, `ETag`/`304` conditional caching |
| **Zero-Vulnerability Bundle** | [`test.yml`](./.github/workflows/test.yml) | Verified by `bun audit --audit-level=high` (`0` vulnerabilities), `zizmor` (`0` findings), symlink-contained bulk R2 scripts, and strict TypeScript + Hexagonal architecture boundary tests |
| **LLM / AEO & Standards Discovery** | [`discovery.ts`](./cloudflare-worker/src/api/discovery.ts) + [`brandAssets.ts`](./cloudflare-worker/src/api/brandAssets.ts) | Serves `/llms.txt`, `/llms-full.txt`, `/openapi.yaml`, `/.well-known/security.txt`, `/.well-known/assetlinks.json`, `/robots.txt`, `/sitemap.xml`, `Link` headers, Wolf-Mark icons, and 1200×630 OpenGraph cards (`CORP: cross-origin`) |

---

## Routes

### Asset Delivery & Health

| Route | Methods | Rate Limit | Behavior |
| :--- | :--- | :--- | :--- |
| `/health` | `GET` | Exempt | Worker liveness check (`{"status":"healthy","service":"cdn-worker"}`, `no-store`, `nosniff`) |
| `/health/metrics` | `GET` | Exempt | Worker liveness + rate-limiter observability metrics (`no-store`, `nosniff`) |
| `/assets/<key>` | `GET`, `HEAD`, `OPTIONS` | `300 / 60s` | Public immutable R2 delivery (`public, max-age=31536000, immutable`), canonical query-stripped Edge Cache, `ETag`/`304`, `Range`/`206`, inline only for an allowlist of passive types (raster images, audio/video, fonts, text, JSON, PDF); everything else (HTML, SVG, XML/XSL, unknown) is a sandboxed `attachment` |
| `/private/<key>?exp=&sig=` | `GET`, `HEAD`, `OPTIONS` | `120 / 60s` | Timing-safe HMAC-SHA256 signed private R2 delivery (`CDN-Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow`) |
| `/img/assets/<key>?w=&h=&q=&f=` | `GET`, `HEAD`, `OPTIONS` | `60 / 60s` | On-the-fly raster image transforms via `imgproxy` (`403` on non-`assets/*`, `415` on SVG/PDF/ZIP, `w`/`h` `0–4096`, `q` `10–100`, `f` `webp\|avif\|jpg\|jpeg\|png`, canonical cache key & `Accept`) |

### Portal, Upload Studio PWA, Discovery & Brand Assets

| Route | Methods | Behavior |
| :--- | :--- | :--- |
| `/` | `GET`, `HEAD` | Content-negotiated: Live Console HTML docs + live `/health/metrics` + JSON-LD (`SoftwareApplication`, `FAQPage`) for browsers; JSON service descriptor for `Accept: application/json` clients |
| `/docs` | `GET`, `HEAD` | Interactive **Scalar OpenAPI 3.1** visualizer rendering `/openapi.yaml` (`deepSpace` dark theme); the Scalar bundle is pinned to one version with SRI, and the CSP allows only that script URL |
| `/upload` | `GET`, `HEAD` | Installable **Upload Studio PWA** (JWT login + refresh rotation or Bearer token, drag-and-drop, camera capture, clipboard paste, Android Share Sheet receiver, public/private uploads, 1-tap signed URLs & asset manager) |
| `/manifest.webmanifest`, `/sw.js` | `GET`, `HEAD` | PWA manifest with **Web Share Target API** (`POST /upload-share`) + Service Worker handoff |
| `/llms.txt`, `/llms-full.txt`, `/openapi.yaml` | `GET`, `HEAD` | Concise and full LLM/AEO guides + OpenAPI 3.1 contract |
| `/.well-known/security.txt`, `/robots.txt`, `/sitemap.xml` | `GET`, `HEAD` | RFC 9116 disclosure policy, explicit AI crawler rules (`GPTBot`, `OAI-SearchBot`, `ClaudeBot`, `PerplexityBot`), XML sitemap |
| `/.well-known/assetlinks.json` | `GET`, `HEAD` | Android Digital Asset Links verifying the `dev.mikeodnis.cdn` TWA APK |
| `/favicon.ico`, `/icon.svg`, `/apple-touch-icon.png`, `/icon-192.png`, `/icon-512.png` | `GET`, `HEAD` | Live Console Wolf-Mark favicons, Apple Touch icon, and maskable PWA icons (`CORP: cross-origin`) |
| `/opengraph-image`, `/opengraph-image.png`, `/twitter-image`, `/twitter-image.png` | `GET`, `HEAD` | 1200×630 Live Console OpenGraph & Twitter `summary_large_image` social preview cards (`CORP: cross-origin`) |

---

## Upload Anywhere (Web/Mobile PWA, Android APK & Desktop CLI)

### 1. Web & Mobile PWA (zero install build)
Open **`https://cdn.mikeodnis.dev/upload`** on Android Chrome, iOS Safari, or Desktop Chromium and choose **Install app** / **Add to Home Screen**. Supports camera capture, clipboard paste, drag-and-drop, and Android Share Sheet handoff.

### 2. Sideloadable Android TWA APK (`dev.mikeodnis.cdn`)
Builds a signed, zipaligned Trusted Web Activity APK wrapping `https://cdn.mikeodnis.dev/upload` with native Android Share Sheet integration and full-screen Digital Asset Links verification (requires JDK 17/21, Android SDK with `platforms/android-36`, and Bun):

```bash
./scripts/build-android-apk.sh
# Outputs: ./android-twa/mike-cdn-upload.apk (gitignored)
# Local release keystore stored at ~/.config/mike-cdn/android-upload.keystore (chmod 600, gitignored)
adb install -r ./android-twa/mike-cdn-upload.apk
```

### 3. Desktop / Terminal CLI (Bun)
Upload files from any terminal with `@resq-systems/security` local WSTG-BUSL-08/09 pre-flight validation, persistent JWT refresh (`~/.config/mike-cdn/session.json`, `chmod 600`), and automatic clipboard copy (`wl-copy` / `xclip` / `pbcopy`):

```bash
bun run scripts/cdn-upload.ts login <your-email>
bun run scripts/cdn-upload.ts ./screenshot.png --copy
bun run scripts/cdn-upload.ts ./invoice.pdf --private --copy
bun run scripts/cdn-upload.ts list
```

---

## Quick Start

### Prerequisites
- [Bun](https://bun.sh) `1.4+`
- Cloudflare account with R2 bucket `cdn`

```bash
cd cloudflare-worker
bun install
bun run typecheck                  # Strict TypeScript check
bun test                           # Unit tests + Hexagonal boundary checks
bunx wrangler deploy --dry-run     # Verify Worker bundle size
bun run dev                        # Local Wrangler dev server
```

### Production Deployment

```bash
cd cloudflare-worker
bunx wrangler secret put SIGNING_SECRET        # Must match api.mikeodnis.dev SIGNING_SECRET
bunx wrangler secret put GATEWAY_PROXY_SECRET  # Shared with Railway Caddy gateway for per-visitor IP rate limits
bunx wrangler deploy
```

Pushes to `main` touching `cloudflare-worker/**` automatically run typecheck, unit + Hexagonal tests, `wrangler deploy`, and live smoke verification via GitHub Actions (`CLOUDFLARE_API_TOKEN`).

---

## Directory Layout

```text
cdn/
├── .github/
│   ├── dependabot.yml                        # Weekly grouped updates (bun + actions)
│   ├── release.yml                           # Categorized GitHub release notes config
│   └── workflows/
│       ├── test.yml                          # Typecheck, tests, dry-run bundle, bun audit, zizmor
│       ├── deploy.yml                        # Production Worker deploy + live smoke test
│       ├── release.yml                       # SemVer release workflow + checksums + deploy
│       └── upload-assets.yml                 # Bulk static R2 upload + manifest artifact
├── cloudflare-worker/
│   ├── src/
│   │   ├── domain/
│   │   │   ├── asset.ts                      # Branded value objects, sanitization, CdnError
│   │   │   ├── rateLimit.ts                  # Pure tiered rate-limit policies & IETF headers
│   │   │   ├── clientIp.ts                   # Rate-limit client key (IPv4 as-is, IPv6 by /64)
│   │   │   └── ports.ts                      # Outbound port interfaces (incl. RateLimiterPort)
│   │   ├── application/
│   │   │   └── cdnService.ts                 # Use cases + SVG CSP sandbox + CORS
│   │   ├── adapters/
│   │   │   ├── r2ObjectStore.ts              # Cloudflare R2Bucket adapter
│   │   │   ├── cfEdgeCache.ts                # Cloudflare caches.default adapter
│   │   │   ├── cfRateLimiter.ts              # Cloudflare RateLimit bindings + isolate fallback
│   │   │   ├── hmacSignatureVerifier.ts      # Isolate-cached timing-safe HMAC-SHA256
│   │   │   └── imgproxyClient.ts             # Bounded-timeout HTTP imgproxy adapter
│   │   ├── api/
│   │   │   ├── router.ts                     # Primary HTTP adapter + rate limit + @resq-systems/logger
│   │   │   ├── pages.ts                      # Live Console landing page, Upload Studio PWA, manifest & sw.js
│   │   │   ├── discovery.ts                  # llms.txt, llms-full.txt, openapi.yaml, security.txt, assetlinks.json
│   │   │   └── brandAssets.ts                # Embedded Wolf-Mark icons & 1200×630 OpenGraph PNG assets
│   │   ├── __tests__/
│   │   │   ├── cdn.test.ts                   # End-to-end Worker & security tests
│   │   │   ├── discovery.test.ts             # Portal, PWA, brand assets & LLM/security discovery tests
│   │   │   ├── rateLimit.test.ts             # Edge binding & sliding-window fallback tests
│   │   │   ├── clientIp.test.ts              # IPv4 / IPv6 /64 / IPv4-mapped client keys
│   │   │   ├── docsPage.test.ts              # /docs pinned Scalar bundle, SRI & CSP
│   │   │   └── architecture.test.ts          # Hexagonal import-boundary enforcement
│   │   └── index.ts                          # Composition root
│   ├── wrangler.jsonc
│   ├── tsconfig.json
│   └── package.json
├── scripts/
│   ├── cdn-upload.ts                         # Terminal/desktop CLI uploader with JWT refresh & clipboard copy
│   ├── build-android-apk.sh                  # Non-interactive Android TWA APK builder (JDK 17/21 + SDK 36)
│   ├── generate-asset-manifest.ts            # Content-hash manifest generator (strict TS)
│   ├── upload-to-r2.ts                       # Bulk static R2 uploader (strict TS)
│   └── tsconfig.json                         # Maximum-strict TypeScript config
├── docker-compose.yml                        # Optional local/self-hosted imgproxy
├── Makefile
└── .env.example
```

## License

Apache-2.0
