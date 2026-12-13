/**
 * Live dashboard diagnostic tests.
 *
 * Queries the deployed casehub-ci-dashboard worker and asserts invariants
 * that must hold for any real build — in-progress or concluded.
 *
 * Run these when investigating a live dashboard issue:
 *   node test-dashboard-live.mjs
 *   WORKER_URL=https://... node test-dashboard-live.mjs   (override endpoint)
 *
 * These tests are READ-ONLY. They never write to the worker.
 * No WRITE_TOKEN required.
 *
 * Tests catch:
 *   - L0 phase stuck in_progress after build concluded (CDN stale-write regression)
 *   - Phase status reversal (success → in_progress — same regression, different phase)
 *   - Test data contaminating production topology (run_ids 99990001-99990005)
 *   - Missing compile metadata when test metadata exists (stale-write data loss)
 *   - Level ordering violated (L2 succeeded before L1 completed)
 *   - ?worker= routing: dashboard polls test topology, not production, in visual tests
 */

const WORKER_URL = process.env.WORKER_URL
  || 'https://casehub-ci-dashboard.casehub.workers.dev/t/casehub-all';
const TEST_RUN_IDS = new Set([99990001, 99990002, 99990003, 99990004, 99990005]);

// ── Fetch ─────────────────────────────────────────────────────────────────────

async function fetchProgress() {
  const r = await fetch(`${WORKER_URL}/progress`);
  if (!r.ok) throw new Error(`GET /progress: ${r.status} ${await r.text()}`);
  return r.json();
}

// ── Runner ────────────────────────────────────────────────────────────────────

let passed = 0, failed = 0, warned = 0;

function test(name, fn) {
  return fn().then(() => {
    console.log(`  ✓ ${name}`);
    passed++;
  }).catch(e => {
    console.error(`  ✗ ${name}\n    ${e.message}`);
    failed++;
  });
}

function warn(name, fn) {
  return fn().then(() => {
    console.log(`  ✓ ${name}`);
    passed++;
  }).catch(e => {
    console.warn(`  ⚠ ${name}\n    ${e.message}`);
    warned++;
  });
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

// ── Tests ─────────────────────────────────────────────────────────────────────

console.log(`\nLive dashboard: ${WORKER_URL}\n`);

const data = await fetchProgress();
const cur = data.current || null;
const phases = cur?.phases || [];
const byLevel = {};
for (const p of phases) {
  const lv = p.level ?? '?';
  (byLevel[lv] = byLevel[lv] || []).push(p);
}

console.log(`Build: run_id=${cur?.run_id}  conclusion=${cur?.conclusion ?? 'in_progress'}  phases=${phases.length}`);
console.log();

// ── 1. No test topology contamination ─────────────────────────────────────────

console.log('Production topology integrity:');

await test('no visual-test run_ids in production casehub-all KV', async () => {
  const runId = cur?.run_id;
  assert(!TEST_RUN_IDS.has(runId),
    `Production KV contaminated with test run_id=${runId} — visual tests wrote to wrong topology`);
  for (const h of (data.history || [])) {
    assert(!TEST_RUN_IDS.has(h.run_id),
      `History contaminated with test run_id=${h.run_id}`);
  }
});

// ── 2. Concluded build invariants ─────────────────────────────────────────────

if (cur?.conclusion) {
  console.log(`\nConcluded build (conclusion=${cur.conclusion}):`);

  await test('no phase stuck in_progress after build concluded', async () => {
    // The CDN stale-write bug causes earlier phases to be reverted to in_progress
    // even after the build concludes. This is the specific regression we fixed.
    const stuck = phases.filter(p => p.status === 'in_progress');
    assert(stuck.length === 0,
      `Phases stuck in_progress after conclusion: ${stuck.map(p => `${p.name}(L${p.level})`).join(', ')} — ` +
      'likely CDN stale-write regression; check if fromKV:true fix is deployed');
  });

  await test('no phase stuck pending after build concluded', async () => {
    const stuck = phases.filter(p => p.status === 'pending');
    assert(stuck.length === 0,
      `Phases still pending after conclusion: ${stuck.map(p => `${p.name}(L${p.level})`).join(', ')}`);
  });

  await test('failed build has at least one failure phase', async () => {
    if (cur.conclusion !== 'failure') return; // only check failed builds
    const failPhases = phases.filter(p => p.status === 'failure');
    assert(failPhases.length > 0,
      'Build concluded as failure but zero phases show failure status — ' +
      'likely fabricated/reconstructed data; phase writes may have been rejected (409 stale_run)');
  });

  await warn('concluded build has timing metadata on at least half of phases', async () => {
    const withTiming = phases.filter(p => p.duration_s != null || p.test_duration_s != null);
    const pct = phases.length ? withTiming.length / phases.length : 1;
    assert(pct >= 0.5,
      `Only ${withTiming.length}/${phases.length} phases have timing data (${Math.round(pct*100)}%) — ` +
      'CDN stale-write may have wiped compile metadata');
  });
}

// ── 3. Per-phase invariants ────────────────────────────────────────────────────

console.log('\nPer-phase invariants:');

await test('no phase has test_duration_s without test_status', async () => {
  const bad = phases.filter(p => p.test_duration_s != null && !p.test_status);
  assert(bad.length === 0,
    `Phases with test_duration_s but no test_status: ${bad.map(p => p.name).join(', ')}`);
});

await warn('no phase has test_status:success with zero tests_run (unless known no-test repo)', async () => {
  // Skip frontend/npm modules that run Surefire on zero Java test classes — the
  // test runner succeeds (exit 0) but no test results are emitted. These repos
  // are frontend-only; 0 is correct, not a reporting bug.
  const KNOWN_ZERO_TEST_REPOS = new Set(['casehub-mosaic']);
  const bad = phases.filter(p =>
    p.test_status === 'success' &&
    p.tests_run != null && p.tests_run === 0 &&
    !KNOWN_ZERO_TEST_REPOS.has(p.name)
  );
  assert(bad.length === 0,
    `Phases show test_status:success but tests_run=0: ${bad.map(p => p.name).join(', ')} — ` +
    'may indicate stale test data or empty test suite');
});

await warn('phases with duration_s also have started timestamp', async () => {
  const bad = phases.filter(p => p.duration_s != null && !p.started);
  assert(bad.length === 0,
    `Phases with duration_s but no started: ${bad.map(p => p.name).join(', ')} — ` +
    'timing data may be from stale merge');
});

// ── 4. Level ordering ─────────────────────────────────────────────────────────

console.log('\nLevel ordering:');

await test('no higher level has success phases while a lower level phase is pending', async () => {
  // If L2:ledger=success but L0:platform=pending, the pipeline ran out of order
  // or the dependency gate was bypassed.
  const levels = Object.keys(byLevel)
    .filter(k => k !== '?')
    .map(Number)
    .sort((a, b) => a - b);

  const violations = [];
  for (let i = 0; i < levels.length - 1; i++) {
    const lowerLvl = levels[i];
    const lowerPending = (byLevel[lowerLvl] || []).filter(p => p.status === 'pending');
    if (lowerPending.length === 0) continue;

    for (let j = i + 1; j < levels.length; j++) {
      const higherLvl = levels[j];
      const higherSuccess = (byLevel[higherLvl] || []).filter(p =>
        p.status === 'success' || p.status === 'failure'
      );
      if (higherSuccess.length > 0) {
        violations.push(
          `L${higherLvl}:[${higherSuccess.map(p=>p.name).join(',')}] done ` +
          `while L${lowerLvl}:[${lowerPending.map(p=>p.name).join(',')}] still pending`
        );
      }
    }
  }
  assert(violations.length === 0, violations.join('\n    '));
});

await warn('L0 phases are not in_progress while L2+ phases have succeeded', async () => {
  // Specific regression: L0 platform reverted to in_progress by L1 stale-cache write.
  // This is a warning (not hard failure) for in-progress builds where timing is ambiguous.
  const l0Stuck = (byLevel[0] || []).filter(p => p.status === 'in_progress');
  if (l0Stuck.length === 0) return;

  const l2Plus = Object.keys(byLevel)
    .filter(k => k !== '?' && Number(k) >= 2)
    .flatMap(k => byLevel[k])
    .filter(p => p.status === 'success' || p.status === 'failure');

  if (l2Plus.length > 0) {
    throw new Error(
      `L0 phases in_progress (${l0Stuck.map(p=>p.name).join(',')}) while L2+ phases have succeeded — ` +
      'likely CDN stale-write regression reverting L0 completion; verify fromKV:true fix is deployed'
    );
  }
});

// ── 5. CDN stale-write residue detection ──────────────────────────────────────

console.log('\nCDN stale-write residue:');

await warn('no phase has test_duration_s but missing duration_s (compile data wipe)', async () => {
  // The stale CDN write bug caused test data to survive but compile data to be wiped.
  // A phase with test_duration_s but no duration_s is a symptom of that bug.
  const affected = phases.filter(p =>
    p.test_duration_s != null &&
    p.test_status === 'success' &&
    p.duration_s == null &&
    p.status === 'success'
  );
  assert(affected.length === 0,
    `Phases with test data but no compile duration (stale-write data loss): ` +
    `${affected.map(p => `${p.name}(test=${p.test_duration_s}s)`).join(', ')} — ` +
    'fromKV:true fix deployed? Run a fresh build to verify');
});

// ── 6. Stuck build detection (no conclusion after >60 min) ───────────────────
//
// Root cause: finalize step uses `|| true` so a 401/409 (token mismatch
// from rotating CI_DASHBOARD_TOKEN during an active build) is silently swallowed.
// The build concludes on GitHub Actions but KV never gets conclusion set.
// The dashboard shows the build stuck amber indefinitely.

console.log('\nStuck build detection:');

await test('build must conclude within 90 minutes (no conclusion after build ends)', async () => {
  if (!cur) return; // no current build
  if (cur.conclusion) return; // already concluded — fine

  const started = cur.started ? new Date(cur.started) : null;
  if (!started) return;

  const ageMinutes = (Date.now() - started.getTime()) / 60000;
  assert(ageMinutes < 90,
    `BUILD STUCK: run_id=${cur.run_id} has been running ${Math.round(ageMinutes)} minutes with no conclusion. ` +
    `Likely cause: CI_DASHBOARD_TOKEN was rotated while this build was running, so the finalize ` +
    `step got 401 (swallowed by || true) and never wrote conclusion to KV. ` +
    `Fix: manually conclude via PUT /progress with X-Conclusion header, or trigger a fresh build.`);
});

await test('in-progress build must have phase updates within the last 30 minutes', async () => {
  if (!cur || cur.conclusion) return;

  const updateTimes = phases
    .map(p => p.ended || p.test_ended || p.started || p.test_started)
    .filter(Boolean)
    .map(t => new Date(t).getTime());

  if (updateTimes.length === 0) return;
  const lastUpdateMs = Math.max(...updateTimes);
  const staleMins = (Date.now() - lastUpdateMs) / 60000;

  if (staleMins > 15 && staleMins < 30) {
    console.warn(`    ⚠ No phase updates in ${Math.round(staleMins)} minutes — monitoring`);
    return;
  }

  assert(staleMins < 30,
    `BUILD STUCK: no phase updates in ${Math.round(staleMins)} minutes. ` +
    `Likely cause: CI_DASHBOARD_TOKEN rotated during active build — finalize got 401 (swallowed by || true). ` +
    `Fix: manually conclude KV with PUT /progress X-Conclusion header, or trigger a fresh build.`);
});

// ── 7. Test slice phases must have test data ──────────────────────────────────
//
// Test slices (phases named *-tests-a, *-tests-b, etc.) are separate GitHub
// Actions jobs that run a subset of a repo's tests. When their deferred batch
// is rejected (401 token mismatch) or dropped, the phase gets converted from
// pending → success by resolveStalePhases (because a later level completed),
// but the actual test count and timing are never written.
// A test slice phase with status=success but zero metadata is a data loss event.

console.log('\nTest slice data integrity:');

await warn('test slice phases (*-tests-*) must have test data when success', async () => {
  if (!cur?.conclusion) return; // only check concluded builds

  const slicePattern = /-(tests?-[a-z]|-tests?-\d+)$/;
  const emptySlices = phases.filter(p =>
    p.status === 'success' &&
    slicePattern.test(p.name) &&
    p.tests_run == null &&
    p.test_duration_s == null &&
    p.duration_s == null &&
    p.updated != null   // ghost phases (resolved by resolveStalePhases, no real job) have no `updated`
  );

  assert(emptySlices.length === 0,
    `Test slice phases with real job updates but no test data (batch rejected with 401/409?): ` +
    `${emptySlices.map(p => `${p.name}(L${p.level})`).join(', ')}. ` +
    `Likely cause: CI_DASHBOARD_TOKEN changed during build.`);
});

// ── Summary ───────────────────────────────────────────────────────────────────

const total = passed + failed + warned;
console.log(`\n${total} checks: ${passed} passed, ${warned} warned, ${failed} failed`);
if (failed > 0) {
  console.error('\nFAILURES indicate real bugs. Check the fix is deployed and trigger a fresh build.');
  process.exit(1);
}
if (warned > 0) {
  console.warn('\nWARNINGS may indicate stale data or known transient states during an in-progress build.');
}
