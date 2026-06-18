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

    // ── 1. Verify caller identity ──────────────────────────────────────────
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Unauthorized' }, 401);
    const { data: { user }, error: authError } = await admin.auth.getUser(
      authHeader.replace('Bearer ', ''),
    );
    if (authError || !user) return json({ error: 'Unauthorized' }, 401);

    // ── 2. Confirm caller is a store account ──────────────────────────────
    const { data: roleRow } = await admin
      .from('user_roles')
      .select('role')
      .eq('user_id', user.id)
      .eq('role', 'store')
      .maybeSingle();
    if (!roleRow) return json({ error: 'Forbidden: store account required' }, 403);

    // ── 3. Check must_change_password ─────────────────────────────────────
    const { data: secRow } = await admin
      .from('account_security')
      .select('must_change_password')
      .eq('user_id', user.id)
      .maybeSingle();
    if (secRow?.must_change_password)
      return json({ error: 'Your account requires a password change before you can make payments' }, 403);

    // ── 4. Parse and validate request ─────────────────────────────────────
    const { delivery_id, idempotency_key } = await req.json() as {
      delivery_id: string;
      idempotency_key: string;
    };
    if (!delivery_id) return json({ error: 'delivery_id is required' }, 400);
    if (!idempotency_key || idempotency_key.length < 8)
      return json({ error: 'idempotency_key is required (min 8 characters)' }, 400);

    // ── 5. Call the atomic SECURITY DEFINER DB function ───────────────────
    // This function locks both rows, checks balance, deducts credit,
    // writes the ledger entry, and activates the delivery — all in one
    // transaction. Any failure rolls everything back.
    const { data: result, error: fnErr } = await admin.rpc(
      'spend_store_credit_and_activate_delivery',
      {
        p_store_user_id:   user.id,
        p_delivery_id:     delivery_id,
        p_idempotency_key: idempotency_key,
      },
    );

    if (fnErr) {
      console.error('[pay-delivery-with-credit] rpc error:', fnErr.message);
      return json({ error: 'Payment failed: ' + fnErr.message }, 500);
    }

    const r = result as { error?: string; success?: boolean; charge?: number; balance_after?: number };
    if (r?.error) {
      return json({ error: r.error }, 400);
    }

    return json({ success: true, charge: r.charge, balance_after: r.balance_after });
  } catch (err: unknown) {
    console.error('[pay-delivery-with-credit] unhandled error:', (err as Error)?.message);
    return json({ error: 'Internal server error' }, 500);
  }
});
