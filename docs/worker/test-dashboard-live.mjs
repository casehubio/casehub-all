/**
 * Live dashboard diagnostic tests — on-demand health suite.
 *
 * Run any time the dashboard looks wrong:
 *   node test-dashboard-live.mjs
 *   WORKER_URL=https://... node test-dashboard-live.mjs
 *
 * READ-ONLY. No WRITE_TOKEN required.
 *
 * Tests are grouped by the user flow they protect:
 *
 *   DATA TRUST       — is what I'm seeing accurate, not corrupted or stale?
 *   BUILD PROGRESS   — is the build moving forward, or stuck?
 *   STATE COHERENCE  — do the phase states make logical sense together?
 *   DATA COVERAGE    — do we have enough data to be useful?
 *   INFRA HEALTH     — is DORA flowing? Is Turso receiving data?
 */

const WORKER_URL = process.env.WORKER_URL
  || 'https://casehub-ci-dashboard.casehub.workers.dev/t/casehub-all';
const TURSO_URL  = 'https://overunity-turso.casehub.workers.dev';
const TEST_RUN_IDS = new Set([
  99990001,99990002,99990003,99990004,99990005,
  99990006,99990007,99990008,99990009,99990010,
  99990011,99990012,99990013,99990014,99990015,
  99990016,99990017,99990018,99990019,
]);
const EXPECTED_PHASE_COUNT = 35; // casehub-all topology

// ── Fetch ─────────────────────────────────────────────────────────────────────

async function fetchProgress() {
  const r = await fetch(`${WORKER_URL}/progress?nocache=1`);
  if (!r.ok) throw new Error(`GET /progress: ${r.status}`);
  return r.json();
}

// ── Runner ────────────────────────────────────────────────────────────────────

let passed = 0, failed = 0, warned = 0, skipped = 0;
const results = [];

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
    results.push({ name, status: 'pass' });
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e.message}`);
    failed++;
    results.push({ name, status: 'fail', message: e.message });
  }
}

async function warn(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
    results.push({ name, status: 'pass' });
  } catch (e) {
    console.warn(`  ⚠ ${name}\n    ${e.message}`);
    warned++;
    results.push({ name, status: 'warn', message: e.message });
  }
}

function skip(name, reason) {
  console.log(`  - ${name} (skipped: ${reason})`);
  skipped++;
  results.push({ name, status: 'skip', message: reason });
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

function fmt(seconds) {
  if (seconds == null) return '?';
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds/60)}m${seconds%60}s`;
}

// ── Load data ─────────────────────────────────────────────────────────────────

console.log(`\nLive dashboard: ${WORKER_URL}\n`);
const data = await fetchProgress();
const cur     = data.current || null;
const phases  = cur?.phases  || [];
const history = data.history || [];

const isActive    = cur && !cur.conclusion;
const isConcluded = cur && !!cur.conclusion;
const buildMode   = cur?.build_mode || cur?.test_mode || 'full';
const compileOnly = buildMode === 'compile';

const ageMinutes = cur?.started
  ? (Date.now() - new Date(cur.started).getTime()) / 60000 : null;

console.log(`Build: run_id=${cur?.run_id}  mode=${buildMode}  ${
  isConcluded ? `concluded=${cur.conclusion}` : isActive ? `running (${Math.round(ageMinutes)}m)` : 'no current build'
}  phases=${phases.length}`);
console.log();

// ═══════════════════════════════════════════════════════════════════════
// 1. DATA TRUST — is what I'm seeing accurate, not corrupted or stale?
// ═══════════════════════════════════════════════════════════════════════

console.log('── DATA TRUST ───────────────────────────────────────────────');

await test('no visual-test run_ids contaminating production KV', async () => {
  const runId = cur?.run_id;
  assert(!TEST_RUN_IDS.has(runId),
    `Production KV contaminated: run_id=${runId} is a visual-test run_id. ` +
    `Visual tests wrote to casehub-all instead of casehub-all-test. ` +
    `Fix: check TEST_WORKER_URL in test-dashboard-visual.mjs and re-deploy.`);
  for (const h of history) {
    assert(!TEST_RUN_IDS.has(h.run_id),
      `History contaminated: run_id=${h.run_id} is a visual-test run_id.`);
  }
});

await warn('phase count matches expected topology (35 for casehub-all)', async () => {
  if (!cur) return;
  assert(phases.length === EXPECTED_PHASE_COUNT,
    `Expected ${EXPECTED_PHASE_COUNT} phases, found ${phases.length}. ` +
    `Missing phases indicate data was dropped — likely a /phases batch was ` +
    `rejected (401 token mismatch) and resolveStalePhases promoted fewer phases. ` +
    `Trigger a fresh build to restore full phase coverage.`);
});

await warn('phase timing sanity: ended must not precede started', async () => {
  const corrupt = phases.filter(p => {
    if (!p.started || !p.ended) return false;
    return new Date(p.ended) < new Date(p.started);
  });
  assert(corrupt.length === 0,
    `Phases with ended < started (data corruption): ${corrupt.map(p=>p.name).join(', ')}. ` +
    `This indicates a clock skew or KV merge bug where timestamps were overwritten.`);
});

await warn('compile duration matches started→ended timestamps (within 20%)', async () => {
  const corrupt = phases.filter(p => {
    if (!p.started || !p.ended || p.duration_s == null) return false;
    const computed = (new Date(p.ended) - new Date(p.started)) / 1000;
    return Math.abs(computed - p.duration_s) / computed > 0.2;
  });
  assert(corrupt.length === 0,
    `Phases where duration_s diverges >20% from ended-started: ` +
    `${corrupt.map(p=>`${p.name}(stored=${fmt(p.duration_s)},computed=${fmt(Math.round((new Date(p.ended)-new Date(p.started))/1000))})`).join(', ')}. ` +
    `Likely a CDN stale-write that spliced timestamps from different builds.`);
});

// ═══════════════════════════════════════════════════════════════════════
// 2. BUILD PROGRESS — is the build moving forward, or stuck?
// ═══════════════════════════════════════════════════════════════════════

console.log('\n── BUILD PROGRESS ───────────────────────────────────────────');

if (isActive) {
  await test('build has had phase updates within the last 20 minutes', async () => {
    // Root cause of repeated "stuck for 47 minutes": deploy rotated CI_DASHBOARD_TOKEN
    // mid-build (via visual tests in predeploy). Finalize got 401, swallowed by || true.
    // Threshold tightened to 20m (warn at 10m) — builds update every few minutes;
    // silence for >10m is suspicious. Prevention: deploy without visual tests in predeploy.
    const updateTimes = phases
      .map(p => p.ended || p.test_ended || p.started || p.test_started || p._written_at)
      .filter(Boolean).map(t => new Date(t).getTime());

    if (updateTimes.length === 0) return; // too early in build

    const staleMins = (Date.now() - Math.max(...updateTimes)) / 60000;
    if (staleMins > 10 && staleMins < 20) {
      console.warn(`    ⚠ No updates in ${Math.round(staleMins)} min — monitoring for stuck build`);
      return;
    }
    assert(staleMins < 20,
      `BUILD STUCK: no phase updates in ${Math.round(staleMins)} minutes. ` +
      `Root cause: CI_DASHBOARD_TOKEN rotated during this build (deploy ran visual tests in predeploy). ` +
      `Finalize got 401. Fix: run conclude-stuck-build.sh, then trigger a fresh build. ` +
      `Prevention: 'npm run deploy' no longer rotates tokens (visual tests removed from predeploy).`);
  });

  await test('no individual phase stuck in_progress for >60 minutes', async () => {
    const stuck = phases.filter(p => {
      if (p.status !== 'in_progress' || !p.started) return false;
      const mins = (Date.now() - new Date(p.started).getTime()) / 60000;
      return mins > 60;
    });
    assert(stuck.length === 0,
      `Phases in_progress for >60 min (stuck jobs): ` +
      `${stuck.map(p=>`${p.name}(L${p.level}, ${Math.round((Date.now()-new Date(p.started).getTime())/60000)}m)`).join(', ')}. ` +
      `Check GitHub Actions for a stalled or cancelled job.`);
  });

  await test('build must conclude within 90 minutes', async () => {
    assert(ageMinutes < 90,
      `BUILD OVERDUE: run_id=${cur.run_id} has been running ${Math.round(ageMinutes)} minutes. ` +
      `Builds over 90 minutes usually indicate a stuck finalize (token mismatch) or ` +
      `a GitHub Actions job that hung. Trigger a fresh build.`);
  });
} else if (!cur) {
  skip('build progress checks', 'no current build');
} else {
  skip('build progress checks (stuck phase, no updates)', 'build already concluded');
}

// ═══════════════════════════════════════════════════════════════════════
// 3. STATE COHERENCE — do the phase states make logical sense together?
// ═══════════════════════════════════════════════════════════════════════

console.log('\n── STATE COHERENCE ──────────────────────────────────────────');

await test('no L1+ phase is in_progress while L0 is still in_progress (inferInProgress fix)', async () => {
  if (!cur || cur.conclusion) return;
  const byLevel = {};
  for (const p of phases) {
    const lv = p.level ?? '?';
    (byLevel[lv] = byLevel[lv] || []).push(p);
  }
  const l0Running = (byLevel[0] || []).some(p => p.status === 'in_progress');
  if (!l0Running) return;

  const l1Inprogress = (byLevel[1] || []).filter(p => p.status === 'in_progress' && p.started);
  assert(l1Inprogress.length === 0,
    `L1 phases are in_progress while L0 is still running: ` +
    `${l1Inprogress.map(p=>p.name).join(', ')}. ` +
    `This means inferInProgress promoted L1 before L0 completed — ` +
    `the fix (anyInProgress early-return) may not be deployed. ` +
    `Deploy the latest worker version.`);
});

await test('level ordering: no higher level has completed while a lower level is still pending', async () => {
  const byLevel = {};
  for (const p of phases) {
    const lv = p.level ?? '?';
    (byLevel[lv] = byLevel[lv] || []).push(p);
  }
  const levels = Object.keys(byLevel).filter(k=>k!=='?').map(Number).sort((a,b)=>a-b);
  const violations = [];
  for (let i = 0; i < levels.length - 1; i++) {
    const lowerPending = (byLevel[levels[i]]||[]).filter(p=>p.status==='pending');
    if (lowerPending.length === 0) continue;
    for (let j = i+1; j < levels.length; j++) {
      const higherDone = (byLevel[levels[j]]||[]).filter(p=>p.status==='success'||p.status==='failure');
      if (higherDone.length > 0) {
        violations.push(`L${levels[j]} done while L${levels[i]} still pending`);
      }
    }
  }
  assert(violations.length === 0,
    `Dependency gate violated — ${violations.join('; ')}. ` +
    `A higher level completed before a lower level, which shouldn't happen. ` +
    `Likely a CDN stale-write that reset lower-level phases to pending.`);
});

if (isConcluded) {
  await test('concluded build: no phase stuck in_progress', async () => {
    const stuck = phases.filter(p => p.status === 'in_progress');
    assert(stuck.length === 0,
      `Phases stuck in_progress after ${cur.conclusion}: ${stuck.map(p=>`${p.name}(L${p.level})`).join(', ')}. ` +
      `Root cause: CDN stale-write reverted phase after finalize, or finalize ran before phase completed. ` +
      `The fromKV:true fix should prevent this — verify the latest worker is deployed.`);
  });

  await warn('concluded failure build: unrun pending phases are grey not green (display only)', async () => {
    if (cur.conclusion !== 'failure') return;
    // Phases with no _written_at and no duration_s never ran.
    // They should display as grey (pending) on a failure build, not green.
    // This is a display invariant — the data itself is correctly pending.
    const unrun = phases.filter(p =>
      (p.status === 'pending' || p.status === 'success') &&
      !p._written_at && !p.duration_s && !p.test_duration_s
    );
    if (unrun.length > 0) {
      console.warn(`    ⚠ ${unrun.length} phases have no data after failure — they were skipped (not run). ` +
        `They should display as grey on the dashboard: ${unrun.slice(0,5).map(p=>p.name).join(', ')}${unrun.length>5?'...':''}`);
    }
  });

  if (cur.conclusion !== 'cancelled') {
    // Cancelled builds legitimately leave unrun levels as pending.
    // For success/failure, all phases should have resolved.
    await test('concluded build: no phase stuck pending', async () => {
      const stuck = phases.filter(p => p.status === 'pending');
      assert(stuck.length === 0,
        `${stuck.length} phases still pending after ${cur.conclusion}: ` +
        `${stuck.map(p=>`${p.name}(L${p.level})`).join(', ')}. ` +
        `Their batch updates were likely rejected (401 token mismatch during token rotation, ` +
        `or 409 stale_run). Trigger a fresh build.`);
    });
  }

  if (cur.conclusion === 'failure') {
    await test('failed build identifies at least one failure phase', async () => {
      const failPhases = phases.filter(p => p.status === 'failure');
      assert(failPhases.length > 0,
        `Build concluded as failure but zero phases show failure status. ` +
        `Likely fabricated/reconstructed data — phase writes were rejected (409 stale_run) ` +
        `and no failure was recorded. Trigger a fresh build to get reliable data.`);
    });
  }
}

// ═══════════════════════════════════════════════════════════════════════
// 4. DATA COVERAGE — do we have enough data to be useful?
// ═══════════════════════════════════════════════════════════════════════

console.log('\n── DATA COVERAGE ────────────────────────────────────────────');

await warn('majority of phases have timing metadata (compile or test)', async () => {
  if (!isConcluded) return;
  const withTiming = phases.filter(p => p.duration_s != null || p.test_duration_s != null);
  const pct = phases.length ? withTiming.length / phases.length : 1;
  assert(pct >= 0.5,
    `Only ${withTiming.length}/${phases.length} phases have timing (${Math.round(pct*100)}%). ` +
    `CDN stale-write likely wiped compile metadata. ` +
    `Verify the fromKV:true worker fix is deployed and trigger a fresh build.`);
});

await warn('no phase has test data without compile data (stale PoP cache caused false stale_run)', async () => {
  // The compile batch was sent and returned HTTP 200 — but KV was not updated.
  // Root cause: the stale_run ownership check read from Workers Cache (max-age=3600, 1 hour),
  // not from KV. A PoP still caching the PREVIOUS build's run_id falsely rejected the new
  // build's compile batch as stale_run. The test batch hit a different (fresh) PoP and succeeded.
  // Fix: ownership check now uses fromKV:true (deployed as of this session's worker deploy).
  // If this warning appears after the fix, check if another mechanism is at play.
  const affected = phases.filter(p => {
    const hasTestData = p.test_duration_s != null ||
      (p.tests_run != null && p.tests_run > 0 && p.test_status === 'success');
    const hasCompileData = p.duration_s != null ||
      (p._written_at && p._written_at !== 'NONE');
    return hasTestData && !hasCompileData && p.status === 'success';
  });
  assert(affected.length === 0,
    `Phases with test data but no compile data: ` +
    `${affected.map(p=>`${p.name}(L${p.level},tests=${p.tests_run ?? '?'},testDur=${fmt(p.test_duration_s)})`).join(', ')}. ` +
    `Root cause: stale PoP cache caused false stale_run rejection of compile batch. ` +
    `Workers Cache (max-age=3600) kept previous build's run_id at the PoP for up to 1 hour. ` +
    `Ownership check read cache (not KV) → old run_id ≠ new run_id → batch silently dropped. ` +
    `Test batch hit a fresh PoP → accepted. Fix deployed: ownership check now uses fromKV:true. ` +
    `Trigger a fresh build to restore compile data.`);
});

await warn('no phase has test_status without test_status making sense', async () => {
  const bad = phases.filter(p => p.test_duration_s != null && !p.test_status);
  assert(bad.length === 0,
    `Phases have test_duration_s but no test_status: ${bad.map(p=>p.name).join(', ')}. ` +
    `Merge inconsistency — test_duration_s arrived without its test_status field.`);
});

await warn('test slice phases (*-tests-*) have data when they ran', async () => {
  if (!isConcluded) return;
  const slicePattern = /-(tests?-[a-z]|-tests?-\d+)$/;
  const emptySlices = phases.filter(p =>
    p.status === 'success' && slicePattern.test(p.name) &&
    p.tests_run == null && p.test_duration_s == null && p.duration_s == null &&
    p.updated != null   // ghost phases (resolved by resolveStalePhases) have no `updated`
  );
  assert(emptySlices.length === 0,
    `Test slice phases with real job updates but no test data: ` +
    `${emptySlices.map(p=>`${p.name}(L${p.level})`).join(', ')}. ` +
    `Their deferred batch was likely rejected (401 token mismatch during the build). ` +
    `Trigger a fresh build after ensuring CI_DASHBOARD_TOKEN is stable.`);
});

await warn('known repos with zero tests have expected test results', async () => {
  // Repos that consistently report 0 tests despite running a test suite
  // are a sign of a Surefire/Failsafe configuration mismatch (mvn test vs mvn verify).
  const KNOWN_ZERO_REPOS = new Set(['casehub-mosaic']); // frontend, no Java tests
  const suspicious = phases.filter(p =>
    p.test_status === 'success' && p.tests_run === 0 &&
    !KNOWN_ZERO_REPOS.has(p.name)
  );
  assert(suspicious.length === 0,
    `Phases show test_status:success but tests_run=0: ${suspicious.map(p=>p.name).join(', ')}. ` +
    `Their test suite ran (elapsed time > 0) but reported no tests — ` +
    `likely using Failsafe (integration tests via mvn verify) ` +
    `but the CI runs mvn test (Surefire only). ` +
    `Fix: change provider_test_cmd to mvn verify.`);
});

await warn('concluded build: real repo phases have at least compile or test data', async () => {
  // Ghost test-slice phases (e.g. work-tests-a, engine-tests-b) legitimately have no data:
  // they are created as placeholders but only run when there are enough tests to split.
  // Real repo phases with zero data: BOTH compile and test batches were stale_run rejected
  // (both jobs hit a PoP still caching the previous build's run_id from up to 1 hour prior).
  if (!isConcluded) return;
  const ghostSlicePattern = /-(tests?-[a-z]|-tests?-\d+)$/;
  const noData = phases.filter(p =>
    p.status === 'success' &&
    !ghostSlicePattern.test(p.name) &&
    !p._written_at &&
    !p.duration_s &&
    !p.test_duration_s &&
    !p.test_status &&
    (p.tests_run == null || p.tests_run === 0)
  );
  if (noData.length === 0) return;
  const names = noData.map(p => `${p.name}(L${p.level})`).join(', ');
  throw new Error(
    `${noData.length} real repo phase(s) have zero data on a concluded ${cur.conclusion} build: ${names}. ` +
    `Dashboard shows these as "⊙ cached" pills. ` +
    `Root cause: stale PoP cache caused false stale_run rejection of BOTH compile and test batches. ` +
    `Workers Cache (max-age=3600) kept previous build's run_id at the PoP; both jobs hit it. ` +
    `Fix deployed: ownership check now uses fromKV:true. Trigger a fresh build to restore data.`);
});

await warn('within-level data consistency: siblings at same level should not have mixed coverage', async () => {
  // If some phases at a given level have compile data and others don't (excluding ghost slices),
  // it strongly indicates stale PoP cache false stale_run. Compile batches hit a stale PoP
  // (rejected) while test batches hit a fresh PoP (accepted), or vice versa.
  // This is distinct from "all missing" (ghost) or "all present" (healthy).
  if (!isConcluded) return;
  const ghostSlicePattern = /-(tests?-[a-z]|-tests?-\d+)$/;

  // Group real (non-ghost) phases by level
  const byLevel = {};
  for (const p of phases) {
    if (ghostSlicePattern.test(p.name)) continue;
    if (p.level == null) continue;
    if (!byLevel[p.level]) byLevel[p.level] = [];
    byLevel[p.level].push(p);
  }

  const violations = [];
  for (const [level, lvlPhases] of Object.entries(byLevel)) {
    if (lvlPhases.length < 2) continue;
    const withCompile  = lvlPhases.filter(p => p.duration_s != null || p._written_at);
    const withoutCompile = lvlPhases.filter(p => !p.duration_s && !p._written_at &&
      (p.test_duration_s != null || (p.tests_run != null && p.tests_run > 0)));
    // Only flag if BOTH groups are non-empty (some have compile data, some don't)
    if (withCompile.length > 0 && withoutCompile.length > 0) {
      violations.push(
        `L${level}: ${withoutCompile.map(p=>p.name).join(',')} missing compile data ` +
        `while ${withCompile.map(p=>p.name).join(',')} have it`
      );
    }
  }
  assert(violations.length === 0,
    `Sibling phases at same level have inconsistent compile data coverage: ${violations.join('; ')}. ` +
    `Root cause: stale PoP cache (max-age=3600) caused false stale_run on some compile batches. ` +
    `Affected phases had their compile job land on a PoP still caching the previous build's ` +
    `run_id — their compile batch was rejected; their test batch hit a fresh PoP and succeeded. ` +
    `Fix deployed: ownership check now reads from KV (fromKV:true) not the stale PoP cache. ` +
    `Trigger a fresh build to restore data.`);
});

await test('concluded build: ghost test-slice phases logged (expected empty)', async () => {
  // Informational only — ghost slices are expected when too few tests to split.
  if (!isConcluded) return;
  const ghostSlicePattern = /-(tests?-[a-z]|-tests?-\d+)$/;
  const ghosts = phases.filter(p =>
    ghostSlicePattern.test(p.name) &&
    !p._written_at && !p.duration_s && !p.test_duration_s
  );
  if (ghosts.length > 0) {
    console.log(`    ℹ ${ghosts.length} ghost test-slice phase(s) have no data (no jobs ran, expected): ` +
      ghosts.map(p => p.name).join(', '));
  }
  // Never fails — ghost slices are expected; this test always passes.
});

await warn('phase with test_status:success has no test count or duration (END batch dropped)', async () => {
  // Phases where the test START batch arrived (setting test_started) but
  // the END batch was dropped (no tests_run, no test_duration_s, no test_ended).
  // These show test_status:success (resolved from in_progress) but no test count.
  // Different from "0 tests ✓" — that means tests ran and found none.
  // This means the count is simply unknown: the END batch never reached KV.
  // Root cause: same stale PoP cache false stale_run, or concurrent write race.
  if (!isConcluded) return;
  const ghostSlicePattern = /-(tests?-[a-z]|-tests?-\d+)$/;
  const incompleteTest = phases.filter(p =>
    p.test_status === 'success' &&
    p.tests_run == null &&            // no test count
    p.test_duration_s == null &&      // no test timing
    !ghostSlicePattern.test(p.name)   // skip ghost slices
  );
  assert(incompleteTest.length === 0,
    `${incompleteTest.length} phase(s) have test_status:success but no test count or duration: ` +
    `${incompleteTest.map(p=>`${p.name}(L${p.level})`).join(', ')}. ` +
    `The test START batch arrived (setting test_started) but the END batch was dropped. ` +
    `Shows as "— | test: success" with no count — user sees 3 lines instead of 4+. ` +
    `Same root cause as stuck purple: stale PoP cache or concurrent write race. ` +
    `Trigger a fresh build to restore complete test data.`);
});

await warn('concluded success build: no phase stuck with test_status:in_progress (purple forever)', async () => {
  // The test job sends two batches: START sets test_status:in_progress, END sets success.
  // When the END batch is dropped (concurrent write race, stale_run, etc.), the phase
  // stays purple on the concluded build. The worker now resolves this at read time and
  // at finalize time — but older builds in KV may still have the stuck state.
  if (cur?.conclusion !== 'success') return;
  const stuck = phases.filter(p => p.test_status === 'in_progress');
  assert(stuck.length === 0,
    `${stuck.length} phase(s) have test_status:in_progress on a concluded success build: ` +
    `${stuck.map(p=>`${p.name}(L${p.level})`).join(', ')}. ` +
    `These show purple (testing) forever on the dashboard. ` +
    `Root cause: test END batch dropped — concurrent write race or stale_run. ` +
    `Fix deployed: worker now resolves test_status:in_progress → success at read time ` +
    `(GET /progress) and at finalize time. Trigger a fresh build to restore clean data.`);
});

// ═══════════════════════════════════════════════════════════════════════
// 4b. WITHIN-STACK SEQUENCING — repos in same stack are sequential, not parallel
// ═══════════════════════════════════════════════════════════════════════
//
// Each stack is built by ONE GitHub Actions job sequentially.
// [ledger, eidos] is one job: ledger first, then eidos.
// If both show as in_progress simultaneously, inferInProgress over-promoted.
// The browser should downgrade non-first stack members back to pending.

console.log('\n── WITHIN-STACK SEQUENCING ──────────────────────────────');

await warn('no two phases from the same stack are simultaneously in_progress', async () => {
  if (!isActive) return; // only relevant during active builds

  // Load pipeline YAML to get stack structure
  let pipelineYaml = null;
  try {
    const r = await fetch(`${WORKER_URL}/topology`);
    if (r.ok) pipelineYaml = await r.text();
  } catch {}

  if (!pipelineYaml) {
    // Can't check without pipeline structure — skip silently
    return;
  }

  // Parse stacks manually (avoid jsyaml dependency)
  // Extract stacks from YAML: lines like "      - [ledger, eidos]" or "      - repos:"
  const stackPattern = /- \[([^\]]+)\]/g;
  const violations = [];
  let m;
  while ((m = stackPattern.exec(pipelineYaml)) !== null) {
    const members = m[1].split(',').map(s => s.trim());
    if (members.length < 2) continue;
    // Only flag if phases have a `started` timestamp — meaning they genuinely
    // started (not just inferred by server-side inferInProgress without real job data).
    const inProgress = members.filter(name => {
      const p = phases.find(ph => ph.name === name);
      return p && p.status === 'in_progress' && p.started;
    });
    if (inProgress.length > 1) {
      violations.push(`[${members.join(', ')}]: ${inProgress.join(' and ')} both amber with started timestamps`);
    }
  }

  assert(violations.length === 0,
    `Multiple phases from same stack showing as in_progress simultaneously: ${violations.join('; ')}. ` +
    `Repos in a stack build sequentially — only the first should be amber. ` +
    `Fix: browser-side display should downgrade non-first stack members to pending.`);
});

// ═══════════════════════════════════════════════════════════════════════
// 5. INFRA HEALTH — is DORA flowing? Is Turso receiving data?
// ═══════════════════════════════════════════════════════════════════════

console.log('\n── INFRA HEALTH ─────────────────────────────────────────────');

await warn('DORA / Turso has build data from the last 7 days', async () => {
  const since = new Date(Date.now() - 7 * 86400000).toISOString().slice(0,10);
  let builds = [];
  try {
    const r = await fetch(`${TURSO_URL}/storage/builds?since=${since}&limit=1`);
    if (r.ok) builds = await r.json();
  } catch {}
  assert(builds.length > 0,
    `Turso has no builds in the last 7 days (since ${since}). ` +
    `DORA metrics will show empty. ` +
    `Root cause: OVERUNITY_STORAGE_TOKEN (GitHub secret: TURSO_TOKEN) is not being ` +
    `passed to reactor.yml via the STORAGE_TOKEN secret — the finalize flush gets 401. ` +
    `Fix: add STORAGE_TOKEN to overunity-ci.yml secrets block and deploy.`);
});

await warn('build history has recent entries (a build concluded in last 3 days)', async () => {
  const threeAgo = Date.now() - 3 * 86400000;
  // history entries come from the concluded KV history (archived by finalize)
  const recent = history.filter(h => h.started && new Date(h.started).getTime() > threeAgo);
  // also count the current build if it already concluded
  const currentRecent = isConcluded && cur?.started &&
    new Date(cur.started).getTime() > threeAgo;
  assert(recent.length > 0 || currentRecent,
    `No builds concluded in the last 3 days in the dashboard history. ` +
    `History is populated by the finalize step — if Turso or KV archival is failing, ` +
    `history will appear stale even if builds are running. ` +
    `Trigger a build and ensure finalize completes successfully.`);
});

await warn('no L0 phase stuck in_progress while higher levels have succeeded (L0 revert bug)', async () => {
  const l0Stuck = phases.filter(p => p.level === 0 && p.status === 'in_progress');
  if (l0Stuck.length === 0) return;

  const byLevel = {};
  for (const p of phases) (byLevel[p.level??'?']=[...(byLevel[p.level??'?']||[]),p]);
  const higherDone = Object.keys(byLevel)
    .filter(k=>k!=='?'&&Number(k)>=2)
    .flatMap(k=>byLevel[k])
    .filter(p=>p.status==='success'||p.status==='failure');

  if (higherDone.length > 0) {
    throw new Error(
      `L0 phases in_progress (${l0Stuck.map(p=>p.name).join(',')}) while L2+ phases succeeded. ` +
      `Root cause: CDN stale-write reverted L0's completion status. ` +
      `The fromKV:true fix should prevent this — verify the latest worker is deployed. ` +
      `Current worker should be version e3838066 or newer.`);
  }
});

// ═══════════════════════════════════════════════════════════════════════
// Summary
// ═══════════════════════════════════════════════════════════════════════

const total = passed + failed + warned + skipped;
console.log(`\n${'─'.repeat(60)}`);
console.log(`${total} checks: ${passed} passed, ${warned} warned, ${failed} failed, ${skipped} skipped`);

if (failed > 0) {
  console.error('\nFAILURES indicate real bugs or corrupted data:');
  results.filter(r=>r.status==='fail').forEach(r=>console.error(`  ✗ ${r.name}`));
  process.exit(1);
}
if (warned > 0) {
  console.warn('\nWARNINGS may indicate data quality issues:');
  results.filter(r=>r.status==='warn').forEach(r=>console.warn(`  ⚠ ${r.name}`));
}
if (failed === 0 && warned === 0) {
  console.log('\nAll checks pass — dashboard data is healthy.');
}
