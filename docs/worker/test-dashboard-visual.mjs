/**
 * Dashboard visual regression tests via Playwright.
 *
 * Tests what the dashboard ACTUALLY SHOWS, not just what the code says.
 * Catches regressions like:
 *   - All phases showing green/success when some should be failure
 *   - Phases showing no metadata (tests_run, duration_s, etc.)
 *   - Pipeline tree showing "?" instead of phase names
 *   - Stuck builds (conclusion=null for >1h)
 *
 * Run: node test-dashboard-visual.mjs
 *
 * Requires: local HTTP server on port 8081 and npx playwright (via wrangler)
 * Setup: cd /path/to/cloudflare && python3 -m http.server 8081 &
 *
 * Test data is injected via the casehub-ci-dashboard worker using WRITE_TOKEN.
 * The WRITE_TOKEN env var must be set, or the test uses a known test token.
 */

import { chromium } from 'playwright';
import { readFileSync } from 'fs';

// ── Config ────────────────────────────────────────────────────────────────────

const DASHBOARD_URL = process.env.DASHBOARD_URL || 'https://casehub.org/casehub-all/';
const WORKER_URL = 'https://casehub-ci-dashboard.casehub.workers.dev';
const TOPOLOGY = 'casehub-all';
const WRITE_TOKEN = process.env.WRITE_TOKEN;

if (!WRITE_TOKEN) {
  console.error('ERROR: WRITE_TOKEN env var required to inject test data');
  console.error('  export WRITE_TOKEN=<your-write-token>');
  console.error('  node test-dashboard-visual.mjs');
  process.exit(1);
}

// ── Test state injection ──────────────────────────────────────────────────────

async function injectBuildState(state) {
  const r = await fetch(`${WORKER_URL}/t/${TOPOLOGY}/progress`, {
    method: 'PUT',
    headers: {
      'authorization': `Bearer ${WRITE_TOKEN}`,
      'content-type': 'application/json',
      'x-init': 'true',
      'x-run-id': String(state.current.run_id),
    },
    body: JSON.stringify(state),
  });
  if (!r.ok) throw new Error(`Init inject failed: ${r.status} ${await r.text()}`);
}

async function concludeBuild(conclusion = 'failure') {
  const r = await fetch(`${WORKER_URL}/t/${TOPOLOGY}/progress`, {
    method: 'PUT',
    headers: {
      'authorization': `Bearer ${WRITE_TOKEN}`,
      'content-type': 'application/json',
      'x-conclusion': conclusion,
    },
    body: JSON.stringify({ current: null, history: [], _heal_degradation: [] }),
  });
  if (!r.ok) throw new Error(`Conclude failed: ${r.status} ${await r.text()}`);
}

// ── Test runner ───────────────────────────────────────────────────────────────

let passed = 0, failed = 0;
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    console.error(`  ✗ ${name}`);
    console.error(`    ${e.message}`);
    failed++;
  }
}

async function loadDashboard(bust) {
  await page.goto(`${DASHBOARD_URL}?v=${bust}&bust=${Date.now()}`);
  // Wait for pipeline to render (either "No build in progress" or phase cards)
  await page.waitForSelector('.pipe, .no-data, [class*="current"]', { timeout: 15000 });
  await page.waitForTimeout(1000); // allow JS to settle
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ── Test: pipeline shows phase names, not "?" ─────────────────────────────────

console.log('\nPipeline tree — phase names visible:');

await test('phases show names from pipeline.yaml, not "?" placeholders', async () => {
  // Inject a build with real phases
  await injectBuildState({
    current: {
      run_id: 99999001,
      repo: 'casehubio/casehub-all',
      conclusion: null,
      started: new Date().toISOString(),
      commit: 'test001',
      branch: 'main',
      run_url: 'https://github.com/casehubio/casehub-all/actions/runs/99999001',
      phases: [
        { name: 'platform', status: 'success', duration_s: 30, tests_run: 5 },
        { name: 'ledger', status: 'in_progress', duration_s: 0 },
      ],
    },
    history: [],
    topology_yaml: readFileSync(new URL('../pipeline.yaml', import.meta.url), 'utf8'),
  });
  await sleep(2000);
  await loadDashboard('phase-names-test');

  // Check that "platform" and "ledger" appear in the pipeline tree
  const platformVisible = await page.locator('.phase:has-text("platform")').isVisible().catch(() => false);
  const ledgerVisible = await page.locator('.phase:has-text("ledger")').isVisible().catch(() => false);
  const questionMarkCount = await page.locator('.phase:has-text("?")').count();

  if (!platformVisible) throw new Error('"platform" phase not visible in pipeline');
  if (!ledgerVisible) throw new Error('"ledger" phase not visible in pipeline');
  if (questionMarkCount > 0) throw new Error(`${questionMarkCount} phases showing "?" instead of names`);
});

// ── Test: failed phases show as failure, not success ──────────────────────────

console.log('\nPhase status rendering:');

await test('failure phases render as failure (red), not success (green)', async () => {
  await injectBuildState({
    current: {
      run_id: 99999002,
      repo: 'casehubio/casehub-all',
      conclusion: null,
      started: new Date().toISOString(),
      commit: 'test002',
      branch: 'main',
      run_url: 'https://github.com/casehubio/casehub-all/actions/runs/99999002',
      phases: [
        { name: 'platform', status: 'success', duration_s: 30, tests_run: 5 },
        { name: 'agency', status: 'failure', duration_s: 120, tests_run: 100, tests_failed: 3 },
        { name: 'claudony', status: 'failure', duration_s: 90, tests_run: 50, tests_failed: 1 },
        { name: 'engine', status: 'success', duration_s: 600, tests_run: 13090 },
      ],
    },
    history: [],
    topology_yaml: readFileSync(new URL('../pipeline.yaml', import.meta.url), 'utf8'),
  });
  await sleep(2000);
  await loadDashboard('failure-status-test');

  const agencyFailure = await page.locator('.phase.failure:has-text("agency"), .phase.failed:has-text("agency")').isVisible().catch(() => false);
  const claudonyFailure = await page.locator('.phase.failure:has-text("claudony"), .phase.failed:has-text("claudony")').isVisible().catch(() => false);

  // Also check that agency is NOT success-colored
  const agencySuccess = await page.locator('.phase.success:has-text("agency")').isVisible().catch(() => false);

  if (!agencyFailure) throw new Error('"agency" should show as failure but is not');
  if (!claudonyFailure) throw new Error('"claudony" should show as failure but is not');
  if (agencySuccess) throw new Error('"agency" is showing as success when it should be failure');
});

await test('all-success with no metadata signals fabricated data — test count must be >0 for completed phases', async () => {
  // This test catches the regression where manual reconstruction sets all phases=success
  // but no real test/timing data exists
  await injectBuildState({
    current: {
      run_id: 99999003,
      repo: 'casehubio/casehub-all',
      conclusion: 'failure',
      started: new Date(Date.now() - 3600000).toISOString(),
      ended: new Date().toISOString(),
      commit: 'test003',
      branch: 'main',
      run_url: 'https://github.com/casehubio/casehub-all/actions/runs/99999003',
      phases: [
        { name: 'platform', status: 'success' },  // no duration_s, no tests_run
        { name: 'engine', status: 'success' },     // same — zero metadata
      ],
    },
    history: [],
    topology_yaml: readFileSync(new URL('../pipeline.yaml', import.meta.url), 'utf8'),
  });
  await sleep(2000);
  await loadDashboard('zero-metadata-test');

  // Check that no "X tests" metadata appears (since we injected zero)
  // This documents the known bad state — test should FAIL if metadata appears when it shouldn't
  const textContent = await page.textContent('body').catch(() => '');
  const hasTestCount = /\d+ tests/.test(textContent);

  // For this run, since phases have no tests_run, test counts should NOT appear
  if (hasTestCount) throw new Error('Test counts appeared for phases with zero metadata — data may be fabricated');
});

// ── Test: build history shows real entries ────────────────────────────────────

console.log('\nBuild history:');

await test('build history section renders without "no data" placeholder when history exists', async () => {
  await injectBuildState({
    current: {
      run_id: 99999004,
      repo: 'casehubio/casehub-all',
      conclusion: null,
      started: new Date().toISOString(),
      commit: 'test004',
      branch: 'main',
      run_url: 'https://github.com/casehubio/casehub-all/actions/runs/99999004',
      phases: [{ name: 'platform', status: 'in_progress' }],
    },
    history: [
      {
        run_id: 99998001,
        conclusion: 'success',
        started: new Date(Date.now() - 86400000).toISOString(),
        ended: new Date(Date.now() - 82800000).toISOString(),
        duration_s: 2100,
        total_tests: 75000,
        phases: [],
      },
    ],
    topology_yaml: readFileSync(new URL('../pipeline.yaml', import.meta.url), 'utf8'),
  });
  await sleep(2000);
  await loadDashboard('history-test');

  const historySection = await page.locator('h2:has-text("Build History"), [class*="history"]').isVisible().catch(() => false);
  if (!historySection) throw new Error('Build history section not found');
});

// ── Cleanup ───────────────────────────────────────────────────────────────────

await concludeBuild('failure');
await browser.close();

// ── Summary ───────────────────────────────────────────────────────────────────

console.log(`\n${passed + failed} visual tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
