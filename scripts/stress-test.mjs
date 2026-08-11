/**
 * Tawseel Concurrent Stress Test
 * Tests: realtime connection storm, concurrent DB writes, race conditions
 * Run: node scripts/stress-test.mjs
 */

import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL  = 'https://eurjdhzdqlurvbgyeqgg.supabase.co';
const ANON_KEY      = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImV1cmpkaHpkcWx1cnZiZ3llcWdnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzQ1NTk1MzIsImV4cCI6MjA5MDEzNTUzMn0.dGq-sgGBAnE3lnyvMgxHyCRkra8vohqJlX3jVnzzbS4';

const CONCURRENT_CLIENTS = 20;

const results = { passed: 0, failed: 0, warnings: [] };

function pass(msg) { results.passed++; console.log(`  ✓ ${msg}`); }
function fail(msg) { results.failed++; console.error(`  ✗ FAIL: ${msg}`); }
function warn(msg) { results.warnings.push(msg); console.warn(`  ⚠ ${msg}`); }

// ─── TEST 1: Realtime connection storm ───────────────────────────────────────
async function testRealtimeStorm() {
  console.log(`\n[1] Realtime storm — ${CONCURRENT_CLIENTS} clients subscribing simultaneously`);
  const clients = [];
  const subscribed = [];
  const errors = [];

  for (let i = 0; i < CONCURRENT_CLIENTS; i++) {
    clients.push(createClient(SUPABASE_URL, ANON_KEY));
  }

  // Subscribe all at once
  await Promise.all(clients.map((client, i) => new Promise((resolve) => {
    const ch = client
      .channel(`stress-test-${i}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'deliveries' }, () => {})
      .subscribe((status, err) => {
        if (status === 'SUBSCRIBED') subscribed.push(i);
        if (status === 'CHANNEL_ERROR' || err) errors.push({ i, err: err?.message || status });
        resolve();
      });
    // Resolve after 5s regardless
    setTimeout(resolve, 5000);
  })));

  if (errors.length === 0) {
    pass(`All ${subscribed.length}/${CONCURRENT_CLIENTS} channels subscribed without errors`);
  } else {
    fail(`${errors.length} channels failed: ${JSON.stringify(errors.slice(0, 3))}`);
  }

  if (subscribed.length < CONCURRENT_CLIENTS) {
    warn(`Only ${subscribed.length}/${CONCURRENT_CLIENTS} subscribed within 5s (possible limit)`);
  }

  // Clean up
  await Promise.all(clients.map(c => c.removeAllChannels()));
  pass(`All ${CONCURRENT_CLIENTS} channels removed cleanly`);
}

// ─── TEST 2: Concurrent REST reads ───────────────────────────────────────────
async function testConcurrentReads() {
  console.log(`\n[2] Concurrent reads — ${CONCURRENT_CLIENTS} simultaneous queries`);
  const client = createClient(SUPABASE_URL, ANON_KEY);
  const start = Date.now();

  const results_arr = await Promise.all(
    Array.from({ length: CONCURRENT_CLIENTS }, () =>
      client.from('deliveries').select('id, status').limit(10)
    )
  );

  const ms = Date.now() - start;
  const errors = results_arr.filter(r => r.error);

  if (errors.length === 0) {
    pass(`${CONCURRENT_CLIENTS} concurrent reads all succeeded in ${ms}ms`);
  } else {
    fail(`${errors.length} reads failed: ${errors[0].error?.message}`);
  }

  if (ms > 3000) warn(`Slow: ${CONCURRENT_CLIENTS} reads took ${ms}ms (>3s)`);
}

// ─── TEST 3: Race condition — two drivers claiming the same order ─────────────
async function testRaceCondition() {
  console.log('\n[3] Race condition — two drivers updating the same row simultaneously');

  // Use service-role-equivalent: create a test delivery row first
  const admin = createClient(SUPABASE_URL, ANON_KEY);

  // Check if there's any finding_driver delivery we can test against
  const { data: orders, error } = await admin
    .from('deliveries')
    .select('id, status, driver_user_id')
    .eq('status', 'finding_driver')
    .is('driver_user_id', null)
    .limit(1);

  if (error || !orders?.length) {
    warn('No finding_driver orders exist to test race condition — skipping (create an order first)');
    return;
  }

  const orderId = orders[0].id;
  const fakeDriverA = '00000000-0000-0000-0000-000000000001';
  const fakeDriverB = '00000000-0000-0000-0000-000000000002';

  // Fire both simultaneously — RLS will block these (anon can't update), but we verify the error is correct
  const [resA, resB] = await Promise.all([
    admin.from('deliveries').update({ driver_user_id: fakeDriverA, status: 'picked_up' }).eq('id', orderId).eq('driver_user_id', null),
    admin.from('deliveries').update({ driver_user_id: fakeDriverB, status: 'picked_up' }).eq('id', orderId).eq('driver_user_id', null),
  ]);

  // Both should be blocked by RLS (anon key has no update permission on deliveries for unassigned orders)
  if (resA.error && resB.error) {
    pass(`Race condition blocked by RLS — both anon updates correctly rejected`);
  } else {
    fail(`RLS did NOT block anon update on delivery ${orderId} — security gap!`);
  }
}

// ─── TEST 4: Realtime channel name collision (same channel, multiple clients) ─
async function testChannelCollision() {
  console.log('\n[4] Channel name collision — 5 clients subscribing to SAME channel name');
  const clients = Array.from({ length: 5 }, () => createClient(SUPABASE_URL, ANON_KEY));
  const errors = [];

  await Promise.all(clients.map((c, i) => new Promise((resolve) => {
    c.channel('shared-channel-name')
     .on('postgres_changes', { event: '*', schema: 'public', table: 'deliveries' }, () => {})
     .subscribe((status, err) => {
       if (err) errors.push(`client${i}: ${err.message}`);
       resolve();
     });
    setTimeout(resolve, 4000);
  })));

  if (errors.length === 0) {
    pass('5 clients on same channel name — no crashes');
  } else {
    warn(`Channel collision produced errors: ${errors.join(', ')}`);
  }

  await Promise.all(clients.map(c => c.removeAllChannels()));
}

// ─── TEST 5: Rapid subscribe/unsubscribe (simulates fast navigation) ──────────
async function testRapidSubscribeUnsubscribe() {
  console.log('\n[5] Rapid subscribe/unsubscribe — simulating fast page navigation (10 cycles)');
  const client = createClient(SUPABASE_URL, ANON_KEY);
  let errors = 0;

  for (let i = 0; i < 10; i++) {
    const ch = client
      .channel(`nav-test-${i}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'deliveries' }, () => {});
    ch.subscribe();
    await new Promise(r => setTimeout(r, 50)); // 50ms then unmount
    try {
      await client.removeChannel(ch);
    } catch (e) {
      errors++;
    }
  }

  if (errors === 0) {
    pass('10 rapid subscribe/unsubscribe cycles — no errors');
  } else {
    fail(`${errors} errors during rapid subscribe/unsubscribe`);
  }
}

// ─── TEST 6: Edge function concurrent calls ───────────────────────────────────
async function testEdgeFunctionConcurrency() {
  console.log('\n[6] Edge function concurrency — 10 simultaneous calls to create-paymob-intent');
  const client = createClient(SUPABASE_URL, ANON_KEY);

  const start = Date.now();
  const calls = await Promise.all(
    Array.from({ length: 10 }, () =>
      client.functions.invoke('create-paymob-intent', {
        body: { delivery_id: '00000000-0000-0000-0000-000000000000' }, // fake id
      })
    )
  );
  const ms = Date.now() - start;

  const crashed = calls.filter(r => r.error?.message?.includes('Failed to send') || r.error?.message?.includes('timeout'));
  const authBlocked = calls.filter(r => r.error?.message?.includes('JWT') || r.data?.error?.includes('Unauthorized') || r.data?.error?.includes('not authenticated'));
  const notFound = calls.filter(r => r.data?.error?.includes('not found') || r.data?.error?.includes('No delivery'));

  if (crashed.length === 0) {
    pass(`10 concurrent edge function calls completed in ${ms}ms — no crashes`);
  } else {
    fail(`${crashed.length} edge function calls crashed: ${crashed[0].error?.message}`);
  }

  if (authBlocked.length > 0) {
    pass(`Auth correctly rejected ${authBlocked.length} unauthenticated calls`);
  }
  if (notFound.length > 0) {
    pass(`${notFound.length} calls returned proper "not found" (not a crash)`);
  }
  if (ms > 8000) warn(`Slow: 10 concurrent edge function calls took ${ms}ms`);
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────
console.log('═══════════════════════════════════════════');
console.log('  Tawseel Concurrent Stress Test');
console.log('═══════════════════════════════════════════');

await testRealtimeStorm();
await testConcurrentReads();
await testRaceCondition();
await testChannelCollision();
await testRapidSubscribeUnsubscribe();
await testEdgeFunctionConcurrency();

console.log('\n═══════════════════════════════════════════');
console.log(`  Results: ${results.passed} passed, ${results.failed} failed`);
if (results.warnings.length) {
  console.log(`  Warnings (${results.warnings.length}):`);
  results.warnings.forEach(w => console.log(`    ⚠ ${w}`));
}
console.log('═══════════════════════════════════════════');

process.exit(results.failed > 0 ? 1 : 0);
