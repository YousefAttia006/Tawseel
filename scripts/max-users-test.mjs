/**
 * Tawseel — Maximum Concurrent Users Breaking Point Test
 * Finds how many simultaneous users the app can handle before failures appear.
 *
 * Each simulated "user" does what a real app session does:
 *   1. Opens a Supabase client (WebSocket connection for realtime)
 *   2. Subscribes to a realtime channel (postgres_changes on deliveries)
 *   3. Makes a REST query (simulates page load data fetch)
 *   4. Keeps the connection alive for the hold period
 *
 * Run: node scripts/max-users-test.mjs
 * No app changes — read-only simulation.
 */

import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = 'https://eurjdhzdqlurvbgyeqgg.supabase.co';
const ANON_KEY     = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImV1cmpkaHpkcWx1cnZiZ3llcWdnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzQ1NTk1MzIsImV4cCI6MjA5MDEzNTUzMn0.dGq-sgGBAnE3lnyvMgxHyCRkra8vohqJlX3jVnzzbS4';

// Test ladder: ramp up in steps until failure
const STEPS          = [10, 25, 50, 75, 100, 150, 200];
const HOLD_MS        = 3000;   // keep connections open this long per step
const SUBSCRIBE_TIMEOUT_MS = 6000;

// ─── Simulate one user session ────────────────────────────────────────────────
async function simulateUser(userId, stepLabel) {
  const client = createClient(SUPABASE_URL, ANON_KEY, {
    realtime: { params: { eventsPerSecond: 2 } },
  });

  const metrics = { subscribed: false, queryOk: false, subMs: null, queryMs: null, errors: [] };

  // 1. Subscribe to realtime
  const subStart = Date.now();
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      metrics.errors.push('subscribe_timeout');
      resolve();
    }, SUBSCRIBE_TIMEOUT_MS);

    client
      .channel(`load-test-${stepLabel}-${userId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'deliveries' }, () => {})
      .subscribe((status, err) => {
        if (status === 'SUBSCRIBED') {
          metrics.subscribed = true;
          metrics.subMs = Date.now() - subStart;
          clearTimeout(timer);
          resolve();
        }
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          metrics.errors.push(`realtime:${status}${err ? ':' + err.message : ''}`);
          clearTimeout(timer);
          resolve();
        }
      });
  });

  // 2. REST query (simulates loading dashboard data)
  const qStart = Date.now();
  const { error: qErr } = await client
    .from('deliveries')
    .select('id, status')
    .limit(5);
  metrics.queryMs = Date.now() - qStart;
  if (qErr) metrics.errors.push(`rest:${qErr.message}`);
  else metrics.queryOk = true;

  // 3. Hold connection alive
  await new Promise(r => setTimeout(r, HOLD_MS));

  // 4. Clean up
  await client.removeAllChannels();

  return metrics;
}

// ─── Run one step ─────────────────────────────────────────────────────────────
async function runStep(concurrentUsers) {
  const t0 = Date.now();
  const allMetrics = await Promise.all(
    Array.from({ length: concurrentUsers }, (_, i) => simulateUser(i, concurrentUsers))
  );
  const elapsed = Date.now() - t0;

  const subscribed  = allMetrics.filter(m => m.subscribed).length;
  const queryOk     = allMetrics.filter(m => m.queryOk).length;
  const subErrors   = allMetrics.flatMap(m => m.errors.filter(e => e.startsWith('realtime') || e === 'subscribe_timeout'));
  const restErrors  = allMetrics.flatMap(m => m.errors.filter(e => e.startsWith('rest')));
  const subTimes    = allMetrics.filter(m => m.subMs).map(m => m.subMs);
  const queryTimes  = allMetrics.filter(m => m.queryMs).map(m => m.queryMs);

  const avgSub   = subTimes.length   ? Math.round(subTimes.reduce((a,b)=>a+b,0)   / subTimes.length)   : null;
  const avgQuery = queryTimes.length ? Math.round(queryTimes.reduce((a,b)=>a+b,0) / queryTimes.length) : null;
  const maxQuery = queryTimes.length ? Math.max(...queryTimes) : null;

  const subRate   = `${subscribed}/${concurrentUsers}`;
  const queryRate = `${queryOk}/${concurrentUsers}`;
  const healthy   = subscribed === concurrentUsers && queryOk === concurrentUsers;

  return {
    concurrentUsers, healthy, subscribed, queryOk,
    subErrors: [...new Set(subErrors)],
    restErrors: [...new Set(restErrors)],
    avgSub, avgQuery, maxQuery, elapsed,
    subRate, queryRate,
  };
}

// ─── Main ─────────────────────────────────────────────────────────────────────
console.log('═══════════════════════════════════════════════════════════');
console.log('  Tawseel — Maximum Concurrent Users Breaking Point Test');
console.log('  Each user = 1 realtime subscription + 1 REST query');
console.log(`  Steps: ${STEPS.join(' → ')}`);
console.log('═══════════════════════════════════════════════════════════\n');

let lastHealthy = 0;
let firstFailure = null;

for (const step of STEPS) {
  process.stdout.write(`Testing ${String(step).padStart(3)} concurrent users... `);
  const result = await runStep(step);

  if (result.healthy) {
    lastHealthy = step;
    console.log(
      `✓  sub:${result.subRate} (avg ${result.avgSub}ms)  ` +
      `query:${result.queryRate} (avg ${result.avgQuery}ms, max ${result.maxQuery}ms)`
    );
  } else {
    if (!firstFailure) firstFailure = result;
    const issues = [];
    if (result.subscribed < step) issues.push(`${step - result.subscribed} realtime failures`);
    if (result.queryOk < step)    issues.push(`${step - result.queryOk} REST failures`);
    console.log(`✗  DEGRADED — ${issues.join(', ')}`);
    if (result.subErrors.length)  console.log(`     realtime errors: ${result.subErrors.slice(0,3).join(', ')}`);
    if (result.restErrors.length) console.log(`     REST errors:     ${result.restErrors.slice(0,3).join(', ')}`);
    // Continue testing to find how bad it gets
  }

  // Brief pause between steps so connections fully close
  await new Promise(r => setTimeout(r, 2000));
}

console.log('\n═══════════════════════════════════════════════════════════');
if (lastHealthy > 0) {
  console.log(`  ✓ Maximum stable concurrent users: ${lastHealthy}`);
} else {
  console.log(`  ✗ Failed at first step (${STEPS[0]} users)`);
}
if (firstFailure) {
  console.log(`  ✗ First degradation at: ${firstFailure.concurrentUsers} users`);
  console.log(`    sub success rate: ${firstFailure.subRate}`);
  console.log(`    REST success rate: ${firstFailure.queryRate}`);
}
console.log('\n  Supabase free-plan limits for reference:');
console.log('    Realtime concurrent connections: 200');
console.log('    DB connections (PgBouncer pool):  60');
console.log('    REST API rate limit:             depends on plan');
console.log('═══════════════════════════════════════════════════════════');
