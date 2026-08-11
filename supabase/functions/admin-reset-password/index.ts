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

// ── Store verification policy ────────────────────────────────────────────────
// These checks are always required regardless of order history.
const STORE_ALWAYS_REQUIRED = [
  'Callback completed to registered phone',
  'Store name confirmed',
  'Branch / location confirmed',
];
// These checks are always required for drivers.
const DRIVER_ALWAYS_REQUIRED = [
  'Callback completed to registered phone',
  'Full registered name confirmed',
  'Rider ID confirmed',
  'Registered governorate / area confirmed',
];

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });

  try {
    const admin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      { auth: { autoRefreshToken: false, persistSession: false } },
    );

    // ── 1. Verify caller is an authenticated admin ─────────────────────────
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'Unauthorized' }, 401);
    const { data: { user }, error: authError } = await admin.auth.getUser(
      authHeader.replace('Bearer ', ''),
    );
    if (authError || !user) return json({ error: 'Unauthorized' }, 401);

    const { data: adminRole } = await admin
      .from('user_roles')
      .select('role')
      .eq('user_id', user.id)
      .eq('role', 'admin')
      .maybeSingle();
    if (!adminRole) return json({ error: 'Forbidden: admin access required' }, 403);

    // ── 2. Parse request ───────────────────────────────────────────────────
    const body = await req.json() as {
      target_user_id: string;
      new_password: string;
      forced_change_required: boolean;
      reset_reason?: string;
      verification_results?: Record<string, unknown>;
    };
    const { target_user_id, new_password, forced_change_required, reset_reason, verification_results } = body;

    if (!target_user_id || !new_password)
      return json({ error: 'target_user_id and new_password are required' }, 400);
    if (new_password.length < 8)
      return json({ error: 'Password must be at least 8 characters' }, 400);
    if (!reset_reason?.trim())
      return json({ error: 'reset_reason is required' }, 400);

    // ── 3. Determine account type from actual DB records ───────────────────
    const { data: security } = await admin
      .from('account_security')
      .select('account_type')
      .eq('user_id', target_user_id)
      .maybeSingle();

    let accountType = security?.account_type as string | undefined;
    if (!accountType) {
      const [{ data: sp }, { data: dp }] = await Promise.all([
        admin.from('store_profiles').select('id').eq('user_id', target_user_id).maybeSingle(),
        admin.from('driver_profiles').select('id').eq('user_id', target_user_id).maybeSingle(),
      ]);
      if (sp) accountType = 'store';
      else if (dp) accountType = 'driver';
      else return json({ error: 'User not found or not a store/driver account' }, 404);
    }

    // ── 4. Always-required checklist items ────────────────────────────────
    const alwaysRequired = accountType === 'store' ? STORE_ALWAYS_REQUIRED : DRIVER_ALWAYS_REQUIRED;
    const failedAlways = alwaysRequired.filter(item => verification_results?.[item] !== true);
    if (failedAlways.length > 0) {
      return json({
        error: `Required identity checks not completed: ${failedAlways.join('; ')}`,
      }, 400);
    }

    // ── 5. Store: conditional transaction-history check (DB-enforced) ──────
    let hasTransactionHistory = false;
    let transactionCheckPassed = false;
    let submittedOrderId: string | null = null;
    let submittedPaymobId: string | null = null;
    let profileVerified = false;

    if (accountType === 'store') {
      const { data: storeProfile } = await admin
        .from('store_profiles')
        .select('id, store_id, store_name, normalized_phone')
        .eq('user_id', target_user_id)
        .maybeSingle();

      if (!storeProfile)
        return json({ error: 'Store profile not found' }, 404);

      const submittedStoreId = verification_results?.['store_id_submitted'] as string | undefined;
      if (submittedStoreId && submittedStoreId.trim().toUpperCase() !== storeProfile.store_id?.toUpperCase())
        return json({ error: `Submitted Store ID ${submittedStoreId} does not match this account's Store ID` }, 400);
      profileVerified = true;

      const { count: deliveryCount } = await admin
        .from('deliveries')
        .select('id', { count: 'exact', head: true })
        .eq('store_user_id', target_user_id);

      const { count: paymentCount } = await admin
        .from('payment_intents')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', target_user_id)
        .eq('status', 'completed');

      hasTransactionHistory = (deliveryCount ?? 0) > 0 || (paymentCount ?? 0) > 0;

      if (hasTransactionHistory) {
        submittedOrderId = (verification_results?.['submitted_order_id'] as string | undefined)?.trim() || null;
        submittedPaymobId = (verification_results?.['submitted_paymob_id'] as string | undefined)?.trim() || null;

        if (!submittedOrderId && !submittedPaymobId) {
          return json({
            error: `This store has transaction history (${deliveryCount ?? 0} deliveries, ${paymentCount ?? 0} completed payments). ` +
                   'Please ask the account owner for a Tawseel order ID or Paymob transaction ID and enter it in the verification form.',
          }, 400);
        }

        if (submittedOrderId) {
          const { data: orderRow } = await admin
            .from('deliveries')
            .select('id, store_user_id')
            .eq('id', submittedOrderId)
            .maybeSingle();

          if (!orderRow)
            return json({ error: `Order ID "${submittedOrderId}" does not exist in Tawseel` }, 400);
          if (orderRow.store_user_id !== target_user_id)
            return json({ error: `Order ID "${submittedOrderId}" belongs to a different account` }, 400);
          transactionCheckPassed = true;
        }

        if (submittedPaymobId && !transactionCheckPassed) {
          const { data: payRow } = await admin
            .from('payment_intents')
            .select('id, user_id')
            .eq('paymob_transaction_id', submittedPaymobId)
            .maybeSingle();

          if (!payRow)
            return json({ error: `Paymob transaction ID "${submittedPaymobId}" does not exist` }, 400);
          if (payRow.user_id !== target_user_id)
            return json({ error: `Paymob transaction ID "${submittedPaymobId}" belongs to a different account` }, 400);
          transactionCheckPassed = true;
        }

        if (!transactionCheckPassed) {
          return json({ error: 'Transaction identifier could not be verified' }, 400);
        }
      }
    }

    // ── 6. Change the Supabase Auth password ──────────────────────────────
    const { error: pwError } = await admin.auth.admin.updateUserById(
      target_user_id,
      { password: new_password }, // new_password is NEVER written to any log below
    );
    if (pwError) {
      console.error('[admin-reset-password] auth.admin.updateUserById failed:', pwError.message);
      return json({ error: 'Failed to update password: ' + pwError.message }, 500);
    }

    // ── 7. Revoke existing sessions (only when NOT forcing a password change) ─
    // When forced_change_required=true the driver must keep their current session
    // so they can reach /create-new-password and call complete-forced-password-change
    // with a valid token. Revoking sessions here kills that token before the driver
    // can complete the forced-change flow, causing a 401. The complete-forced-password-change
    // function revokes sessions after the new password is confirmed.
    // When forced_change_required=false the admin is just resetting the password
    // directly, so we revoke to force a fresh login with the new credentials.
    let revokeErr: { message: string } | null = null;
    if (!forced_change_required) {
      const { error } = await admin.rpc('revoke_user_sessions', { target_user_id });
      revokeErr = error;
      if (revokeErr) {
        console.error('[admin-reset-password] session revocation failed:', revokeErr.message);
      }
    }

    // ── 8. Update account_security ────────────────────────────────────────
    const now = new Date().toISOString();
    await admin.from('account_security').upsert({
      user_id: target_user_id,
      account_type: accountType,
      must_change_password: forced_change_required,
      password_reset_at: now,
      password_reset_by: user.id,
      password_reset_reason: reset_reason.trim(),
      updated_at: now,
    }, { onConflict: 'user_id' });

    // ── 9. Append immutable audit record ──────────────────────────────────
    // Passwords are NEVER stored in any column here.
    await admin.from('password_recovery_audit').insert({
      user_id: target_user_id,
      account_type: accountType,
      admin_id: user.id,
      verification_method: 'admin_support_call',
      verification_results: {
        ...verification_results,
        submitted_order_id:   submittedOrderId   ? '[provided and verified]' : null,
        submitted_paymob_id:  submittedPaymobId  ? '[provided and verified]' : null,
        has_transaction_history: hasTransactionHistory,
        profile_verified: profileVerified,
        transaction_check_passed: transactionCheckPassed,
        no_transaction_history_noted: !hasTransactionHistory,
        new_password: undefined,
      },
      reset_reason: reset_reason.trim(),
      forced_change_required,
      sessions_revoked: !revokeErr,
    });

    return json({ success: true, forced_change_required, account_type: accountType });
  } catch (err: unknown) {
    console.error('[admin-reset-password] unhandled error:', (err as Error)?.message);
    return json({ error: 'Internal server error' }, 500);
  }
});
