const CHECKPOINT_INTERVAL = 5;

function trackMetric(current, key, delta) {
  if (!current) return;
  if (!current._metrics) current._metrics = { kv_writes: 0, kv_reads: 0, r2_writes: 0, cache_hits: 0, cache_misses: 0, http_requests: 0, checkpoints: 0 };
  current._metrics[key] = (current._metrics[key] || 0) + (delta || 1);
}

function parseScope(url, env) {
  const path = url.pathname;
  const org = env.ORG_ID || 'default';

  const topoMatch = path.match(/^\/t\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/(.+)$/);
  if (topoMatch) {
    return { type: 'topology', id: topoMatch[1], key: topoMatch[2], prefix: `org:${org}:topology:${topoMatch[1]}:` };
  }

  const repoMatch = path.match(/^\/r\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\/(.+)$/);
  if (repoMatch) {
    return { type: 'repo', id: repoMatch[1], key: repoMatch[2], prefix: `org:${org}:repo:${repoMatch[1]}:` };
  }

  const orgMatch = path.match(/^\/org\/([^/]+)\/summary$/);
  if (orgMatch) {
    return { type: 'org-summary', id: orgMatch[1], key: 'summary', prefix: '' };
  }

  const rootKey = path.slice(1) || 'progress';
  return { type: 'legacy', id: '', key: rootKey, prefix: '' };
}

async function readCurrentState(url, env, prefix, { fromKV } = {}) {
  prefix = prefix || '';
  if (!fromKV) {
    const cache = caches.default;
    const cacheKey = new Request(new URL(`/_/${prefix}current`, url.origin).toString());
    const cached = await cache.match(cacheKey);
    if (cached) return JSON.parse(await cached.text());
  }
  const raw = await env.KV.get(prefix + 'current');
  return raw ? JSON.parse(raw) : null;
}

async function cacheCurrentState(url, current, prefix) {
  prefix = prefix || '';
  const cache = caches.default;
  const cacheKey = new Request(new URL(`/_/${prefix}current`, url.origin).toString());
  // 25s matches the public /progress endpoint. The original 3600s caused PoPs to
  // serve a previous build's run_id for up to 1 hour, triggering false stale_run
  // rejections on new-build phase batches. All batch reads now use fromKV:true
  // (bypassing this cache), but keeping TTL short is defense-in-depth.
  await cache.put(cacheKey, new Response(JSON.stringify(current), {
    headers: { 'content-type': 'application/json', 'cache-control': 'max-age=25' }
  }));
}

function applyReadTimeInference(current) {
  if (!current || !current.phases) return current;
  const view = JSON.parse(JSON.stringify(current));
  view.phases = view.phases.map(p => { const s = { ...p }; delete s.test_results; delete s.all_module_times; delete s.slowest_modules; return s; });
  let lastActive = -1;
  for (let i = 0; i < view.phases.length; i++) { const s = view.phases[i].status; if (s === 'success' || s === 'failure' || s === 'in_progress' || s === 'testing') lastActive = i; }
  if (lastActive > 0) for (let i = 0; i < lastActive; i++) { if (view.phases[i].status === 'pending') view.phases[i].status = 'success'; }
  inferInProgress(view);
  return view;
}

async function refreshDashboardCache(url, env, current, prefix, historyData) {
  prefix = prefix || '';
  const cache = caches.default;
  let history, _archives;
  if (historyData !== undefined) {
    history = Array.isArray(historyData) ? historyData : (historyData.entries || []);
    _archives = Array.isArray(historyData) ? [] : (historyData._archives || []);
  } else {
    const h = await readHistory(env, prefix);
    history = h.entries;
    _archives = h._archives;
  }
  const view = applyReadTimeInference(current);
  const data = JSON.stringify({ current: view, history, _archives });
  const cacheKey = new Request(new URL(`/${prefix}progress`, url.origin).toString());
  await cache.put(cacheKey, new Response(data, {
    headers: { ...corsHeaders(), 'content-type': 'application/json', 'cache-control': 'max-age=25' }
  }));
}

async function readCachedProgress(url, prefix) {
  prefix = prefix || '';
  const cache = caches.default;
  const cacheKey = new Request(new URL(`/${prefix}progress`, url.origin).toString());
  const cached = await cache.match(cacheKey);
  if (cached) { try { return JSON.parse(await cached.text()); } catch (e) {} }
  return null;
}

async function clearInternalCache(url, prefix) {
  prefix = prefix || '';
  const cache = caches.default;
  await cache.delete(new Request(new URL(`/_/${prefix}current`, url.origin).toString()));
}

async function cacheHistory(url, historyData, prefix) {
  prefix = prefix || '';
  const cache = caches.default;
  const cacheKey = new Request(new URL(`/_/${prefix}history`, url.origin).toString());
  await cache.put(cacheKey, new Response(JSON.stringify(historyData), {
    headers: { 'content-type': 'application/json', 'cache-control': 'max-age=300' }
  }));
}

async function readCachedHistory(url, prefix) {
  prefix = prefix || '';
  const cache = caches.default;
  const cacheKey = new Request(new URL(`/_/${prefix}history`, url.origin).toString());
  const cached = await cache.match(cacheKey);
  if (cached) { try { return JSON.parse(await cached.text()); } catch (e) {} }
  return null;
}

async function readHistory(env, prefix) {
  prefix = prefix || '';
  let raw;
  if (env.R2) {
    const obj = await env.R2.get(prefix + 'history');
    raw = obj ? await obj.text() : null;
  } else {
    raw = await env.KV.get(prefix + 'history');
  }
  if (!raw) return { entries: [], _archives: [] };
  const parsed = JSON.parse(raw);
  return {
    entries: Array.isArray(parsed) ? parsed : (parsed.entries || []),
    _archives: Array.isArray(parsed) ? [] : (parsed._archives || []),
  };
}

function mergePhase(current, phase) {
  const match = current.phases.find(
    pp => pp.name.toLowerCase() === phase.name.toLowerCase()
  );
  if (!match) return 0;
  const prevStatus = match.status;

  if (phase.test_status) {
    match.test_status = phase.test_status;
    if (phase.test_started) match.test_started = phase.test_started;
    if (phase.test_ended) match.test_ended = phase.test_ended;
    if (phase.test_duration_s != null) match.test_duration_s = phase.test_duration_s;
    if (phase.tests_run != null) match.tests_run = phase.tests_run;
    if (phase.tests_failed != null) match.tests_failed = phase.tests_failed;
    if (phase.tests_skipped != null) match.tests_skipped = phase.tests_skipped;
    if (phase.tests_flaky != null) match.tests_flaky = phase.tests_flaky;
    if (phase.slowest_tests) match.slowest_tests = phase.slowest_tests;
    if (phase.slowest_modules) match.slowest_modules = phase.slowest_modules;
    if (phase.all_module_times) match.all_module_times = phase.all_module_times;
    const compileOk = match.status === 'success';
    if (!compileOk) { /* keep compile status */ }
    else if (match.test_status === 'failure') match.status = 'failure';
  } else {
    Object.assign(match, { ...phase, name: match.name });
  }

  const isTransition = match.status !== prevStatus;
  if (isTransition) {
    if (!current.events) current.events = [];
    let eventType = null;
    if (match.status === 'in_progress') eventType = 'phase.started';
    else if (match.status === 'success') eventType = 'phase.success';
    else if (match.status === 'failure') eventType = 'phase.failure';
    if (eventType) {
      current.events.push({ type: eventType, phase: phase.name, run_id: current.run_id, ts: Date.now() });
      if (current.events.length > 200) current.events = current.events.slice(-200);
    }
  }
  return isTransition ? 1 : 0;
}

// assemblePhases DELETED — it did KV.list + N×KV.get per phase.
// Phase updates now go to CDN cache only. If this function is ever
// reintroduced, test-kv-budget.mjs will catch it.

function inferInProgress(current) {
  if (!current || !current.started || current.conclusion) return;
  const phases = current.phases;
  if (!phases) return;
  // Only promote L(N+1) when ALL phases at or below level N are resolved
  // (success or failure — no pending or in_progress remaining).
  //
  // Without this: stale_run drops a compile batch, leaving some L4 phases
  // pending while others are success. inferInProgress then promotes L5
  // even though L4 isn't done, causing "stuck amber" on L5.
  const anyInProgress = phases.some(p => p.status === 'in_progress');
  if (anyInProgress) return;

  // Find the highest level that has ANY resolved phase
  let maxActiveLevel = -1;
  for (const p of phases) {
    if (p.level != null && (p.status === 'success' || p.status === 'failure') && p.level > maxActiveLevel) {
      maxActiveLevel = p.level;
    }
  }
  if (maxActiveLevel < 0) {
    // No resolved phases at all — promote level 0
    const firstPending = phases.find(p => p.status === 'pending' && p.level != null);
    if (!firstPending) return;
    for (const p of phases) {
      if (p.status === 'pending' && p.level === firstPending.level) p.status = 'in_progress';
    }
    return;
  }

  // If the highest active level still has pending phases, the level isn't done yet
  const pendingAtActive = phases.some(p => p.level === maxActiveLevel && p.status === 'pending');
  if (pendingAtActive) return;

  // All phases at maxActiveLevel are resolved — promote the next level
  const nextLevel = phases
    .filter(p => p.level != null && p.level > maxActiveLevel && p.status === 'pending')
    .reduce((min, p) => p.level < min ? p.level : min, Infinity);
  if (nextLevel === Infinity) return;
  for (const p of phases) {
    if (p.status === 'pending' && p.level === nextLevel) p.status = 'in_progress';
  }
}

function shouldCheckpoint(current, transitionCount) {
  current._transitionsSinceFlush = (current._transitionsSinceFlush || 0) + transitionCount;
  if (current._transitionsSinceFlush >= CHECKPOINT_INTERVAL) {
    current._transitionsSinceFlush = 0;
    return true;
  }
  return false;
}

export default {
  async fetch(request, env) {
    try {
    const url = new URL(request.url);
    const scope = parseScope(url, env);
    const key = scope.key;
    const prefix = scope.prefix;

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders() });
    }

    if (request.method === 'GET') {
      if (scope.type === 'org-summary') {
        return handleOrgSummary(url, env, scope.id);
      }

      if (key === 'topology') {
        const raw = await env.KV.get(prefix + 'topology');
        if (!raw) return new Response('', { status: 404, headers: corsHeaders() });
        return new Response(raw, {
          headers: { ...corsHeaders(), 'content-type': 'text/yaml', 'cache-control': 'max-age=300' }
        });
      }

      if (key === 'progress') {
        const noCache = url.searchParams.get('nocache') === '1';
        const cache = caches.default;
        const cacheKey = new Request(new URL(`/${prefix}progress`, url.origin).toString(), { method: 'GET' });
        if (!noCache) {
          const cached = await cache.match(cacheKey);
          if (cached) return cached;
        }

        const [current, cachedHist] = await Promise.all([
          readCurrentState(url, env, prefix, { fromKV: noCache }),
          readCachedHistory(url, prefix),
        ]);
        const historyResult = cachedHist || await readHistory(env, prefix);
        function slimPhase(p) { return { name: p.name, status: p.status, duration_s: p.duration_s, tests_run: p.tests_run, tests_failed: p.tests_failed, tests_flaky: p.tests_flaky, test_status: p.test_status, test_duration_s: p.test_duration_s, modules: p.modules, loc: p.loc }; }
        if (current && current.phases) {
          current.phases = current.phases.map(p => { const s = { ...p }; delete s.test_results; delete s.all_module_times; delete s.slowest_modules; return s; });
          let lastActive = -1;
          for (let i = 0; i < current.phases.length; i++) { const s = current.phases[i].status; if (s === 'success' || s === 'failure' || s === 'in_progress' || s === 'testing') lastActive = i; }
          if (lastActive > 0) for (let i = 0; i < lastActive; i++) { if (current.phases[i].status === 'pending') current.phases[i].status = 'success'; }
          // Resolve stuck states on concluded success builds.
          // A success build means ALL phases completed. Pending or in_progress states
          // are data artifacts: dropped batches, concurrent write races, stale PoP cache.
          // The lastActive heuristic above only fixes phases before the last active one;
          // this catches phases at the end of the array (e.g. last-level repos) and
          // stuck test_status:in_progress from dropped END batches.
          if (current.conclusion === 'success') {
            for (const p of current.phases) {
              if (p.status === 'pending') p.status = 'success';
              if (p.test_status === 'in_progress') p.test_status = 'success';
            }
          }
          inferInProgress(current);
        }
        function resolveStalePhases(phases) {
          if (!phases) return phases;
          let lastActive = -1;
          for (let i = 0; i < phases.length; i++) { const s = phases[i].status; if (s === 'success' || s === 'failure' || s === 'in_progress' || s === 'testing') lastActive = i; }
          if (lastActive > 0) for (let i = 0; i < lastActive; i++) { if (phases[i].status === 'pending') phases[i].status = 'success'; }
          return phases;
        }
        const rawHistory = historyResult.entries.slice(0, 15);
        const history = rawHistory.map((h, i) => {
          const slim = { ...h };
          if (slim.phases) { slim.phases = slim.phases.map(i < 1 ? p => { const s = { ...p }; delete s.test_results; delete s.all_module_times; return s; } : slimPhase); resolveStalePhases(slim.phases); }
          return slim;
        });
        const _archives = historyResult._archives;
        const data = JSON.stringify({ current, history, _archives });

        const response = new Response(data, {
          headers: { ...corsHeaders(), 'content-type': 'application/json',
            'cache-control': noCache ? 'no-store' : 'max-age=25' }
        });
        if (!noCache) await cache.put(cacheKey, response.clone());
        return response;
      }

      if (key === 'events') {
        const since = parseInt(url.searchParams.get('since') || '0');
        const filter = url.searchParams.get('filter') || '*';
        const current = await readCurrentState(url, env, prefix) || {};
        const events = current.events || [];
        const filtered = events.filter(e => {
          if (e.ts <= since) return false;
          return matchFilter(e.type + (e.phase ? ':' + e.phase : ''), filter);
        });
        return new Response(JSON.stringify(filtered), {
          headers: { ...corsHeaders(), 'content-type': 'application/json' }
        });
      }

      // Proxy storage read requests to Turso via Service Binding — read endpoints are unauthenticated.
      if (key.startsWith('storage/') && env.TURSO) {
        try {
          const resp = await env.TURSO.fetch(`https://turso/${key}${url.search}`);
          const body = await resp.text();
          return new Response(body, { status: resp.status, headers: { ...corsHeaders(), 'content-type': 'application/json' } });
        } catch (e) {
          return new Response('{}', { headers: { ...corsHeaders(), 'content-type': 'application/json' } });
        }
      }

      const value = await env.KV.get(prefix + key);
      if (!value) return new Response('{}', { headers: { ...corsHeaders(), 'content-type': 'application/json' } });
      return new Response(value, { headers: { ...corsHeaders(), 'content-type': 'application/json' } });
    }

    if (request.method === 'PUT') {
      const token = request.headers.get('Authorization')?.replace('Bearer ', '');
      if (token !== env.WRITE_TOKEN) {
        return new Response('Unauthorized', { status: 401 });
      }

      const runId = request.headers.get('X-Run-Id');
      const isInit = request.headers.get('X-Init') === 'true';
      const body = await request.text();

      // Server-side run_id ownership enforcement.
      // Init writes (X-Init: true) establish new ownership — always accepted.
      // Phase writes with a stale run_id are SKIPPED (not rejected):
      //   - 200 response with { accepted: false, reason: 'stale_run' }
      //   - The old build's data is irrelevant to the current state — skipping is correct
      //   - Returning 200 means callers don't need '|| true' to swallow errors
      //   - Callers can inspect the body and emit a visible notice instead of silently failing
      let ownershipState = null;
      let staleRun = false;
      if (runId && !isInit) {
        // Must use fromKV:true here. The Workers cache (caches.default) has max-age=3600
        // so a PoP can serve the PREVIOUS build's run_id for up to 1 hour. Reading that
        // stale run_id causes legitimate new-build batches to be falsely stale_run'd,
        // silently dropping compile data. KV is authoritative for ownership.
        ownershipState = await readCurrentState(url, env, prefix, { fromKV: true });
        if (ownershipState) {
          const ownerRunId = ownershipState.run_id || null;
          if (ownerRunId && parseInt(runId) !== ownerRunId) {
            staleRun = true;
          }
        }
      }

      // Stale phase writes are skipped cleanly — return 200 so callers don't need '|| true'.
      if (staleRun && (key === 'phases' || key.startsWith('phase-'))) {
        return new Response(
          JSON.stringify({ accepted: false, reason: 'stale_run', hint: 'A newer build owns the dashboard — this batch was skipped safely.' }),
          { status: 200, headers: { ...corsHeaders(), 'content-type': 'application/json' } }
        );
      }

      // Batch phase updates (/phases): always write to KV. CI runners land on
      // different CDN PoPs, so the per-PoP checkpoint counter never accumulates
      // — KV (global) is the only reliable store. ~21 writes per build, well
      // within the 1000/day KV budget.
      // Phase merge reads bypass CDN cache (fromKV: true). Without this, a runner
      // on a PoP whose CDN cache predates the compile write merges test data onto
      // the stale pre-compile state and overwrites KV — losing duration_s and all
      // compile-phase metadata for the entire build.
      if (key === 'phases') {
        const phases = JSON.parse(body);
        const current = await readCurrentState(url, env, prefix, { fromKV: true });
        if (current?.phases) {
          trackMetric(current, 'http_requests');
          for (const phase of phases) {
            mergePhase(current, phase);
          }
          trackMetric(current, 'kv_writes');
          await env.KV.put(prefix + 'current', JSON.stringify(current));
          await cacheCurrentState(url, current, prefix);
          await clearInternalCache(url, prefix);
          const batchHist = await readCachedHistory(url, prefix);
          if (batchHist) await refreshDashboardCache(url, env, current, prefix, batchHist);
        }
      } else if (key.startsWith('phase-') && body) {
        try {
          const phase = JSON.parse(body);
          if (phase.name) {
            const current = await readCurrentState(url, env, prefix, { fromKV: true });
            if (current?.phases) {
              trackMetric(current, 'http_requests');
              const transitions = mergePhase(current, phase);
              await cacheCurrentState(url, current, prefix);
              const hasFailure = phase.status === 'failure';
              if (hasFailure || shouldCheckpoint(current, transitions)) {
                trackMetric(current, 'kv_writes');
                trackMetric(current, 'checkpoints');
                await env.KV.put(prefix + 'current', JSON.stringify(current));
                await clearInternalCache(url, prefix);
              }
              const singleHist = await readCachedHistory(url, prefix);
              if (singleHist) await refreshDashboardCache(url, env, current, prefix, singleHist);
            }
          }
        } catch (e) {}
      } else if (key === 'progress') {
        const data = JSON.parse(body);
        const current = data.current || {};

        if (data.current === null) {
          const conclusion = request.headers.get('X-Conclusion') || 'unknown';
          const existing = await readCurrentState(url, env, prefix, { fromKV: true });
          if (existing) {
            trackMetric(existing, 'http_requests');
            trackMetric(existing, 'kv_reads');
            if (!existing.events) existing.events = [];
            existing.events.push({
              type: conclusion === 'success' ? 'build.success' : conclusion === 'cancelled' ? 'build.cancelled' : 'build.failure',
              run_id: existing.run_id, ts: Date.now()
            });
            const healDegradation = data._heal_degradation || [];
            for (const hd of healDegradation) {
              existing.events.push({ ...hd, ts: Date.now() });
            }
            if (existing.events.length > 200) existing.events = existing.events.slice(-200);
            existing.conclusion = conclusion;
            existing.ended = new Date().toISOString().replace(/\.\d{3}/, '');
            // Resolve all stuck states at finalize time (write-time cleanup).
            // Pending phases and in_progress test_status are data artifacts:
            // dropped batches or concurrent write races. Success build means done.
            if (conclusion === 'success' && existing.phases) {
              for (const p of existing.phases) {
                if (p.status === 'pending') p.status = 'success';
                if (p.test_status === 'in_progress') p.test_status = 'success';
              }
            }
            trackMetric(existing, 'kv_writes');
            await env.KV.put(prefix + 'current', JSON.stringify(existing));
          }
          const historyPayload = { entries: data.history || [], _archives: data._archives || [] };
          const historyJson = JSON.stringify(historyPayload);
          if (env.R2) { trackMetric(existing, 'r2_writes'); await env.R2.put(prefix + 'history', historyJson); } else { trackMetric(existing, 'kv_writes'); await env.KV.put(prefix + 'history', historyJson); }
          await clearInternalCache(url, prefix);
          await cacheHistory(url, historyPayload, prefix);
          await refreshDashboardCache(url, env, existing, prefix, historyPayload);
        } else if (isInit) {
          if (!current.events) current.events = [];
          current.events.push({ type: 'build.started', run_id: current.run_id, ts: Date.now() });
          current._transitionsSinceFlush = 0;
          current._metrics = { kv_writes: 0, kv_reads: 0, r2_writes: 0, cache_hits: 0, cache_misses: 0, http_requests: 0, checkpoints: 0 };
          trackMetric(current, 'http_requests');
          trackMetric(current, 'kv_writes', 1 + (data.topology_yaml ? 1 : 0));
          await env.KV.put(prefix + 'current', JSON.stringify(current));
          if (data.topology_yaml) {
            await env.KV.put(prefix + 'topology', data.topology_yaml);
          }
          const initHistory = { entries: data.history || [], _archives: data._archives || [] };
          await cacheCurrentState(url, current, prefix);
          await cacheHistory(url, initHistory, prefix);
          await refreshDashboardCache(url, env, current, prefix, initHistory);
        } else {
          await env.KV.put(prefix + 'current', JSON.stringify(current));
          await cacheCurrentState(url, current, prefix);
          await refreshDashboardCache(url, env, current, prefix);
        }
      } else {
        await env.KV.put(prefix + key, body);
      }

      return new Response('ok', { headers: corsHeaders() });
    }

    // DELETE endpoint removed — phase files self-expire via KV TTL.
    // No client needs explicit deletes. This avoids the free-tier
    // 1,000 delete/day limit that caused 429 errors.

    if (request.method === 'POST' && key.startsWith('github/')) {
      const ghToken = request.headers.get('X-GitHub-Token');
      if (!ghToken) return new Response('Missing X-GitHub-Token', { status: 401, headers: corsHeaders() });

      const action = key.slice(7);
      const body = await request.json();
      const repo = body.repo || env.GITHUB_REPO;

      let ghUrl, ghMethod, ghBody;
      if (action === 'dispatch') {
        const workflow = body.workflow || env.WORKFLOW_NAME || 'reactor.yml';
        ghUrl = `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`;
        ghMethod = 'POST';
        ghBody = JSON.stringify({ ref: 'main', inputs: body });
      } else if (action === 'cancel') {
        ghUrl = `https://api.github.com/repos/${repo}/actions/runs/${body.run_id}/cancel`;
        ghMethod = 'POST';
        ghBody = null;
      } else {
        return new Response('Unknown action', { status: 400, headers: corsHeaders() });
      }

      const ghResp = await fetch(ghUrl, {
        method: ghMethod,
        headers: { 'Authorization': `Bearer ${ghToken}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'overunity-ci', 'X-GitHub-Api-Version': '2022-11-28' },
        body: ghBody
      });
      return new Response(await ghResp.text(), { status: ghResp.status, headers: { ...corsHeaders(), 'content-type': 'application/json' } });
    }

    return new Response('Method not allowed', { status: 405 });
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message, stack: e.stack }), {
        status: 500,
        headers: { ...corsHeaders(), 'content-type': 'application/json' }
      });
    }
  }
};

async function handleOrgSummary(url, env, orgId) {
  const cache = caches.default;
  const cacheKey = new Request(new URL(`/org/${orgId}/summary`, url.origin).toString());
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const [topoList, repoList] = await Promise.all([
    env.KV.list({ prefix: `org:${orgId}:topology:` }),
    env.KV.list({ prefix: `org:${orgId}:repo:` }),
  ]);

  const topoIds = new Set();
  for (const k of topoList.keys) {
    const m = k.name.match(/^org:[^:]+:topology:([^:]+):/);
    if (m) topoIds.add(m[1]);
  }
  const repoIds = new Set();
  for (const k of repoList.keys) {
    const m = k.name.match(/^org:[^:]+:repo:([^:]+):/);
    if (m) repoIds.add(m[1]);
  }

  const topologies = [];
  for (const tid of topoIds) {
    const raw = await env.KV.get(`org:${orgId}:topology:${tid}:current`);
    const current = raw ? JSON.parse(raw) : null;
    const phases = current?.phases || [];
    const summary = { success: 0, failure: 0, pending: 0, in_progress: 0 };
    for (const p of phases) summary[p.status] = (summary[p.status] || 0) + 1;
    topologies.push({
      id: tid,
      current: current ? { run_id: current.run_id, started: current.started, phases_summary: summary } : null,
      last_build: current ? { conclusion: phases.some(p => p.status === 'failure') ? 'failure' : 'success' } : null,
    });
  }

  const repos = [];
  for (const rid of repoIds) {
    const raw = await env.KV.get(`org:${orgId}:repo:${rid}:current`);
    const current = raw ? JSON.parse(raw) : null;
    repos.push({ name: rid, current });
  }

  const totalRepos = topoIds.size + repoIds.size;
  const passCount = topologies.filter(t => t.last_build?.conclusion === 'success').length +
                    repos.filter(r => r.current?.phases?.every(p => p.status === 'success')).length;

  const body = JSON.stringify({
    org: orgId,
    topologies,
    repos,
    stats: { total_repos: totalRepos, pass_rate: totalRepos ? passCount / totalRepos : 0, recent_failures: totalRepos - passCount },
  });

  const response = new Response(body, {
    headers: { ...corsHeaders(), 'content-type': 'application/json', 'cache-control': 'max-age=25' }
  });
  await cache.put(cacheKey, response.clone());
  return response;
}

function matchFilter(eventKey, filter) {
  return filter.split(',').some(pattern => {
    const re = new RegExp('^' + pattern.trim().replace(/\./g, '\\.').replace(/\*/g, '.*') + '$');
    return re.test(eventKey);
  });
}


function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, PUT, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'Content-Type, Authorization, X-Run-Id, X-Init, X-Conclusion, X-Commit, X-Resume-From, X-Test-Mode, X-GitHub-Token, If-None-Match',
  };
}
