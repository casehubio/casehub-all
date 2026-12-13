# casehub-ci-dashboard Worker

Cloudflare Worker that serves the casehub.org/casehub-all/ CI dashboard API.

## ⚠️ Deployment rules — read before touching anything

### Always deploy via npm (never wrangler directly)

```bash
npm run deploy      # runs tests first, then deploys
npm test            # run tests only
```

`predeploy` in `package.json` runs `test-worker.mjs` before every deploy.
If tests fail, deploy is blocked. `npx wrangler deploy` skips this gate — **never use it**.

### Always rotate tokens via rotate-token.sh (never manually)

```bash
bash rotate-token.sh
```

This script:
1. Checks whether a CI build is currently in progress — **refuses if one is**
2. Generates a new random token
3. Sets `WRITE_TOKEN` on the Cloudflare worker
4. Sets `CI_DASHBOARD_TOKEN` and `DASHBOARD_TOKEN` in casehubio/casehub-all GitHub secrets

**Why this matters:** GitHub Actions injects secrets at job start. If you rotate any
of the three during a build, all in-flight jobs lose write access and their phase
updates are silently dropped. Three mid-build rotations in one session broke every
level's dashboard writes.

## KV key schema

The full overunity worker uses `parseScope` to add a topology prefix to all KV keys:

| URL path | KV key |
|---|---|
| `PUT /t/casehub-all/progress` (init) | `org:default:topology:casehub-all:current` |
| `PUT /t/casehub-all/phase-{name}` | merged into `...current` |
| `GET /t/casehub-all/progress` | reads `...current` + `...history` |
| `GET /t/casehub-all/storage/*` | proxied to overunity-turso worker |

A simplified 146-line worker without `parseScope` will silently use wrong keys.
If `src/index.js` is < 400 lines, it's the wrong version.

## Service bindings

| Binding | Purpose |
|---|---|
| `KV` | Dashboard state (current build, history, phases) |
| `TURSO` | Storage proxy for DORA/Flaky/Health reads |

Direct `fetch()` between same-account Cloudflare Workers is blocked (error 1042).
The `TURSO` binding uses `env.TURSO.fetch()` for same-account worker-to-worker calls.

## Tests

```bash
npm test                    # run all 15 static analysis tests
```

Tests check: topology scope, KV key schema, ownership check correctness,
init write target, phase merge atomicity, TURSO service binding, auth, CORS.

The tests are static analysis (no Miniflare needed) — they read `src/index.js`
and verify structural invariants before any code runs in production.
