import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

  try {
    const admin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      { auth: { autoRefreshToken: false, persistSession: false } },
    );

    // ── 1. Verify the caller's identity ───────────────────────────────────
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Unauthorized' }, 401);
    const { data: { user }, error: authError } = await admin.auth.getUser(
      authHeader.replace('Bearer ', ''),
    );
    if (authError || !user) return json({ error: 'Unauthorized' }, 401);

    // ── 2. Validate the new password ──────────────────────────────────────
    const { new_password } = await req.json() as { new_password: string };
    if (!new_password || new_password.length < 8) {
      return json({ error: 'Password must be at least 8 characters' }, 400);
    }

    // ── 3. Confirm must_change_password = true ────────────────────────────
    // Prevents arbitrary calls from users who don't have a forced change pending.
    const { data: security } = await admin
      .from('account_security')
      .select('must_change_password')
      .eq('user_id', user.id)
      .maybeSingle();

    if (!security?.must_change_password) {
      return json({ error: 'No forced password change is required for this account' }, 400);
    }

    // ── 4. Update the Supabase Auth password ──────────────────────────────
    // The flag is only cleared AFTER this succeeds (step 6).
    // new_password is NEVER written to any log, audit table, or console.
    const { error: pwError } = await admin.auth.admin.updateUserById(
      user.id,
      { password: new_password },
    );
    if (pwError) {
      console.error('[complete-forced-password-change] auth update failed:', pwError.message);
      return json({ error: 'Failed to update password: ' + pwError.message }, 500);
    }

    // ── 5. Revoke all existing sessions ───────────────────────────────────
    await admin.rpc('revoke_user_sessions', { target_user_id: user.id }).catch(
      (e: Error) => console.error('[complete-forced-password-change] session revoke failed:', e.message),
    );

    // ── 6. Clear must_change_password flag ────────────────────────────────
    // Only reached if the Auth password update succeeded above.
    const now = new Date().toISOString();
    const { error: secError } = await admin
      .from('account_security')
      .update({
        must_change_password: false,
        last_forced_password_change_at: now,
        updated_at: now,
      })
      .eq('user_id', user.id);

    if (secError) {
      console.error('[complete-forced-password-change] CRITICAL flag clear failed:', secError.message);
      return json({
        error: 'Password updated but security flag could not be cleared. Please contact support.',
      }, 500);
    }

    // ── 7. Mark audit entry as completed ─────────────────────────────────
    const { data: latestAudit } = await admin
      .from('password_recovery_audit')
      .select('id')
      .eq('user_id', user.id)
      .is('completed_at', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (latestAudit?.id) {
      await admin
        .from('password_recovery_audit')
        .update({ completed_at: now })
        .eq('id', latestAudit.id);
    }

    return json({ success: true });
  } catch (err: unknown) {
    console.error('[complete-forced-password-change] unhandled error:', (err as Error)?.message);
    return json({ error: 'Internal server error' }, 500);
  }
});
