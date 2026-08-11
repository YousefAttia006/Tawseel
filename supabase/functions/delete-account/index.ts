import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) return json({ error: 'Unauthorized' }, 401);

    const userClient = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } },
    );
    const token = authHeader.replace('Bearer ', '');
    const { data: userData, error: claimsErr } = await userClient.auth.getUser(token);
    if (claimsErr || !userData?.user?.id) return json({ error: 'Unauthorized' }, 401);

    const userId = userData.user.id;

    const admin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      { auth: { autoRefreshToken: false, persistSession: false } },
    );

    // Step 1 — Nullify non-cascading FK references in audit/history tables.
    // These rows are preserved (financial/operational audit trail) but the
    // user reference must be cleared before auth.users deletion is allowed.
    await Promise.all([
      admin.from('delivery_events').update({ actor_id: null }).eq('actor_id', userId),
      admin.from('admin_financial_audit').update({ rider_user_id: null }).eq('rider_user_id', userId),
      admin.from('admin_financial_audit').update({ actor_admin_id: null }).eq('actor_admin_id', userId),
      admin.from('refund_attempts').update({ requested_by: null }).eq('requested_by', userId),
      admin.from('rider_payout_requests').update({ processed_by: null }).eq('processed_by', userId),
      admin.from('rider_earnings_review').update({ driver_user_id: null }).eq('driver_user_id', userId),
      admin.from('rider_earnings_review').update({ reviewing_admin: null }).eq('reviewing_admin', userId),
      admin.from('password_recovery_audit').update({ admin_id: null }).eq('admin_id', userId),
    ]);

    // Step 2 — Delete user-owned rows with non-cascading or RESTRICT FKs.
    await Promise.all([
      admin.from('store_credit_ledger').delete().eq('store_user_id', userId),
      admin.from('payment_intents').delete().eq('user_id', userId),
      admin.from('payment_attempts').delete().eq('store_user_id', userId),
      admin.from('password_recovery_audit').delete().eq('user_id', userId),
      admin.from('delivery_otps').delete().eq('driver_user_id', userId),
    ]);

    // Step 3 — Delete rows referencing driver_profiles / store_profiles before those profiles.
    await Promise.all([
      admin.from('push_tokens').delete().eq('user_id', userId),
      admin.from('public_drivers').delete().eq('user_id', userId),
      admin.from('rate_limit_log').delete().eq('user_id', userId),
      admin.from('direct_messages').delete().eq('sender_id', userId),
      admin.from('device_tokens').delete().eq('user_id', userId),
      admin.from('notifications').delete().eq('user_id', userId),
      admin.from('email_otps').delete().eq('user_id', userId),
      admin.from('user_roles').delete().eq('user_id', userId),
    ]);

    // Step 4 — Delete profile rows.
    await Promise.all([
      admin.from('driver_profiles').delete().eq('user_id', userId),
      admin.from('store_profiles').delete().eq('user_id', userId),
      admin.from('profiles').delete().eq('user_id', userId),
    ]);

    // Step 5 — Delete the auth user (cascades anything remaining in auth schema).
    const { error } = await admin.auth.admin.deleteUser(userId);
    if (error) throw error;

    return json({ success: true });
  } catch (err) {
    console.error('delete-account failed', err);
    return json({ error: err instanceof Error ? err.message : 'Delete failed' }, 400);
  }
});
