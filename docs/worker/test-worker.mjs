/**
 * casehub-ci-dashboard worker tests (TDD).
 *
 * Static analysis of src/index.js to verify routing, KV key schema,
 * ownership enforcement, topology handling, and storage proxy.
 *
 * Run: node test-worker.mjs
 *
 * Why static analysis? The worker runs on Cloudflare's runtime — integration
 * tests need Miniflare or a live environment. These tests catch structural
 * regressions (wrong key names, missing checks) with zero infra.
 */

import { readFileSync } from 'fs';

const src = readFileSync(new URL('src/index.js', import.meta.url), 'utf8');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.error(`  ✗ ${name}\n    ${e.message}`); failed++; }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

// ── Topology scope parsing ────────────────────────────────────────────────────

console.log('\nTopology scope:');

test('parseScope returns topology prefix for /t/{id}/* paths', () => {
  assert(src.includes("return { type: 'topology', id: topoMatch[1], key: topoMatch[2], prefix: `org:${org}:topology:${topoMatch[1]}:`"), 'parseScope must return org:ORG:topology:ID: prefix for /t/* paths');
});

test('parseScope handles legacy flat paths (no prefix)', () => {
  assert(src.includes("return { type: 'legacy', id: '', key: rootKey, prefix: '' }"), 'flat paths must have empty prefix');
});

// ── KV key schema ─────────────────────────────────────────────────────────────

console.log('\nKV key schema:');

test('current build state stored at prefix+current (not prefix+progress)', () => {
  assert(src.includes("prefix + 'current'") || src.includes('prefix+"current"'), "current build state must be at prefix+'current'");
  // Must NOT store at prefix+progress (that is a different thing)
  const putProgressRaw = src.match(/KV\.put\(['"`].*progress['"`]/g) || [];
  assert(putProgressRaw.length === 0, `KV.put with literal 'progress' key found — should use prefix+'current' for current state: ${putProgressRaw}`);
});

test('history stored at prefix+history', () => {
  assert(src.includes("prefix + 'history'") || src.includes('prefix+"history"'), "history must be stored at prefix+'history'");
});

test('ownership check reads prefix+current (not flat progress key)', () => {
  // Find the ownership check block
  const ownershipIdx = src.indexOf('if (runId && !isInit)');
  const ownershipBlock = src.slice(ownershipIdx, ownershipIdx + 500);
  assert(ownershipBlock.includes('readCurrentState'), 'ownership check must use readCurrentState (which uses prefix+current)');
  assert(!ownershipBlock.includes("KV.get('progress')") && !ownershipBlock.includes('KV.get("progress")'),
    'ownership check must NOT hardcode flat "progress" key — causes 409 for all topology writes');
});

test('readCurrentState reads from prefix+current', () => {
  const fnStart = src.indexOf('async function readCurrentState');
  const fnBody = src.slice(fnStart, fnStart + 400);
  assert(fnBody.includes("prefix + 'current'") || fnBody.includes("prefix+'current'"), 'readCurrentState must read from prefix+current');
});

// ── Init write (PUT /progress with X-Init) ────────────────────────────────────

console.log('\nInit write (PUT /progress, X-Init: true):');

test('init write stores current build at prefix+current', () => {
  const initIdx = src.indexOf('else if (isInit)');
  const initBlock = src.slice(initIdx, initIdx + 1000);
  assert(initBlock.includes("prefix + 'current'") || initBlock.includes("prefix+'current'"), 'init write must store at prefix+current, not a different key');
});

test('init write does NOT store at t/casehub-all/progress (simple worker format)', () => {
  // The simple worker wrote to 't/casehub-all/progress' — full worker must write to prefix+current
  assert(!src.includes("KV.put('t/"), 'Must not write to hardcoded t/* keys — use prefix+current instead');
});

// ── Phase merge (PUT /phase-*) ────────────────────────────────────────────────

console.log('\nPhase merge (PUT /phase-*):');

test('phase updates read and write prefix+current for atomic merge', () => {
  // Use the actual handler block, not the stale_run early-return check above it
  const phaseIdx = src.indexOf("else if (key.startsWith('phase-')");
  const phaseBlock = src.slice(phaseIdx, phaseIdx + 1000);
  assert(phaseBlock.includes("readCurrentState") || phaseBlock.includes("prefix + 'current'"),
    'phase update must read prefix+current for merge');
  assert(phaseBlock.includes("KV.put(prefix + 'current'") || phaseBlock.includes("KV.put(prefix+'current'"),
    'phase update must write back to prefix+current');
});

test('mergePhase function exists for atomic phase updates', () => {
  assert(src.includes('function mergePhase(current, phase)'), 'mergePhase function must exist for atomic updates');
});

// ── Storage proxy (env.TURSO) ─────────────────────────────────────────────────

console.log('\nStorage proxy:');

test('storage/* proxied via env.TURSO service binding (not direct fetch)', () => {
  assert(src.includes('env.TURSO'), 'Must use env.TURSO service binding for storage proxy');
  assert(src.includes('env.TURSO.fetch('), 'Must call env.TURSO.fetch() — direct fetch() blocked same-account');
});

test('TURSO binding documented in wrangler.toml', () => {
  const toml = readFileSync(new URL('wrangler.toml', import.meta.url), 'utf8');
  assert(toml.includes('[[services]]') && toml.includes('TURSO'), 'wrangler.toml must have [[services]] TURSO binding');
});

// ── Auth ──────────────────────────────────────────────────────────────────────

console.log('\nAuth:');

test('PUT requires WRITE_TOKEN', () => {
  assert(src.includes("token !== env.WRITE_TOKEN"), 'PUT handler must check WRITE_TOKEN');
});

test('GET does not check WRITE_TOKEN', () => {
  const getBlock = src.slice(src.indexOf("if (request.method === 'GET')"), src.indexOf("if (request.method === 'PUT')"));
  assert(!getBlock.includes('WRITE_TOKEN'), 'GET block must not require WRITE_TOKEN — reads are public');
});

// ── CORS ──────────────────────────────────────────────────────────────────────

console.log('\nCORS:');

test('OPTIONS returns CORS headers', () => {
  assert(src.includes("method === 'OPTIONS'"), 'Must handle OPTIONS for CORS preflight');
  assert(src.includes('access-control-allow-origin'), 'Must set Access-Control-Allow-Origin header');
});

// ── Deployment safety ────────────────────────────────────────────────────────
//
// Root cause of "stuck for 47 minutes": deploying rotated CI_DASHBOARD_TOKEN
// mid-build by running visual tests (which need WRITE_TOKEN) in predeploy.
// Visual tests require WRITE_TOKEN → deploy script generated new token →
// set it as CI_DASHBOARD_TOKEN → in-flight build finalize got 401 → silent
// failure → KV stuck in_progress forever.
//
// These tests prevent that regression:

import { readFileSync as _rf } from 'fs';
import { join as _join, dirname as _dirname } from 'path';
import { fileURLToPath as _ftu } from 'url';

const _pkgDir = _dirname(_ftu(import.meta.url));
const _pkg = JSON.parse(_rf(_join(_pkgDir, 'package.json'), 'utf8'));

console.log('\nDeployment safety (no token rotation mid-build):');

test('predeploy does not include visual tests (which force token rotation)', () => {
  const predeploy = _pkg.scripts?.predeploy || '';
  assert(!predeploy.includes('test-dashboard-visual'),
    'predeploy must NOT include test-dashboard-visual.mjs — visual tests need ' +
    'WRITE_TOKEN and trigger token rotation, which breaks in-flight build finalizes. ' +
    'Run visual tests separately via npm run test:visual.');
});

test('predeploy runs static and integration tests (safe, no network token)', () => {
  const predeploy = _pkg.scripts?.predeploy || '';
  assert(predeploy.includes('test-worker.mjs'),
    'predeploy must include test-worker.mjs (static tests)');
  assert(predeploy.includes('test-worker-integration.mjs'),
    'predeploy must include test-worker-integration.mjs (integration tests)');
});

test('stale phase write returns 200 for stale_run so finalize 401 is from wrong token not ownership', () => {
  // If stale_run returned 409, callers needed || true which silenced 401s too.
  // Now stale_run returns 200+accepted:false. 401 from wrong token CANNOT be
  // silently swallowed — it propagates as a real error visible in build logs.
  assert(src.includes("'stale_run'"),
    'stale_run response must exist for phase writes');
  // The 200 response for stale_run means 401 from wrong token is now distinguishable
  assert(!src.includes("status: 409"), // no more 409 for phase writes
    'phase writes must no longer return 409 — stale_run now returns 200+accepted:false');
});

// ── Summary ───────────────────────────────────────────────────────────────────

console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
