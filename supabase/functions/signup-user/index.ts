import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

type Role = 'store' | 'driver';

// ── Egyptian mobile validation ────────────────────────────────────────────────
// Valid operators: 010 (Vodafone), 011 (Etisalat/e&), 012 (Orange), 015 (WE/Telecom Egypt)
const VALID_MOBILE_RE = /^\+201[0125]\d{8}$/;

function normalizeEgyptianPhone(raw: string): string {
  const digits = raw.replace(/[\s\-().+]/g, '');
  if (/^201[0125]\d{8}$/.test(digits))  return '+' + digits;
  if (/^01[0125]\d{8}$/.test(digits))   return '+2' + digits;
  if (/^1[0125]\d{8}$/.test(digits))    return '+20' + digits;
  if (/^\+201[0125]\d{8}$/.test(raw.trim())) return raw.trim();
  return '+20' + digits; // best-effort; validation will reject it if wrong
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const admin = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { autoRefreshToken: false, persistSession: false } },
  );

  let createdUserId: string | null = null;

  try {
    // ── 1. Parse and validate input ───────────────────────────────────────
    const input = await req.json() as Record<string, unknown>;
    const password  = String(input?.password ?? '');
    const fullName  = String(input?.fullName ?? '').trim();
    const rawPhone  = String(input?.phone ?? '').trim();
    const role      = input?.role as Role;

    if (password.length < 8)
      return json({ error: 'Password must be at least 8 characters' }, 400);
    if (!fullName || fullName.length > 100)
      return json({ error: 'Full name is required (max 100 characters)' }, 400);
    if (!rawPhone)
      return json({ error: 'Phone number is required' }, 400);
    if (role !== 'store' && role !== 'driver')
      return json({ error: 'Invalid account type' }, 400);

    const normalizedPhone = normalizeEgyptianPhone(rawPhone);
    if (!VALID_MOBILE_RE.test(normalizedPhone)) {
      return json({
        error: 'Please enter a valid Egyptian mobile number (010, 011, 012, or 015)',
      }, 400);
    }

    // ── 2. Derive synthetic email from normalized phone ───────────────────
    // Strips the leading '+' from +201XXXXXXXXX → "201XXXXXXXXX@users.tawseel.app"
    // This is NOT a real email — it is used only as the Supabase Auth identifier.
    const phoneDigits    = normalizedPhone.replace(/^\+/, '');
    const syntheticEmail = `${phoneDigits}@users.tawseel.app`;

    // ── 3. Check phone_registry to enforce global phone uniqueness ────────
    // phone_registry PRIMARY KEY (normalized_phone) — covers both store + driver accounts.
    const { data: existing, error: regErr } = await admin
      .from('phone_registry')
      .select('normalized_phone, role')
      .eq('normalized_phone', normalizedPhone)
      .maybeSingle();

    if (regErr && regErr.code !== 'PGRST116') {
      console.error('[signup-user] phone_registry lookup error:', regErr.message);
      return json({ error: 'Signup check failed, please try again' }, 500);
    }
    if (existing) {
      return json({ error: 'user_already_exists' }, 409);
    }

    // ── 4. Create Supabase Auth user ──────────────────────────────────────
    const { data: created, error: createError } = await admin.auth.admin.createUser({
      email: syntheticEmail,
      password,
      email_confirm: true,
      user_metadata: { full_name: fullName, phone: normalizedPhone, selected_role: role },
    });
    if (createError) {
      if (createError.message?.includes('already been registered') ||
          createError.message?.includes('duplicate') ||
          (createError as any)?.code === '23505') {
        return json({ error: 'user_already_exists' }, 409);
      }
      throw createError;
    }
    createdUserId = created.user.id;

    // ── 5. Insert user_roles ──────────────────────────────────────────────
    const { error: roleError } = await admin
      .from('user_roles')
      .insert({ user_id: createdUserId, role });
    if (roleError) throw roleError;

    // ── 6. Insert profile row ─────────────────────────────────────────────
    if (role === 'store') {
      const { error } = await admin.from('store_profiles').insert({
        user_id: createdUserId,
        store_name: fullName,
        phone: normalizedPhone,
        normalized_phone: normalizedPhone,
      });
      if (error) throw error;
    } else {
      const { error } = await admin.from('driver_profiles').insert({
        user_id: createdUserId,
        full_name: fullName,
        phone: normalizedPhone,
        normalized_phone: normalizedPhone,
        onboarding_completed: false,
      });
      if (error) throw error;
    }

    // ── 7. Insert phone_registry entry ────────────────────────────────────
    // Done last so cleanup (step 4-6 cleanup) has the user_id to cascade on.
    const { error: prErr } = await admin.from('phone_registry').insert({
      normalized_phone: normalizedPhone,
      user_id: createdUserId,
      role,
    });
    if (prErr) {
      if (prErr.code === '23505') {
        // Race condition — another request registered the same phone between check and insert
        throw Object.assign(new Error('user_already_exists'), { statusCode: 409 });
      }
      throw prErr;
    }

    // ── 8. Initialise account_security record ─────────────────────────────
    await admin.from('account_security').upsert({
      user_id: createdUserId,
      account_type: role,
      must_change_password: false,
    }, { onConflict: 'user_id' });

    return json({ user_id: createdUserId, email: syntheticEmail, role, normalized_phone: normalizedPhone });

  } catch (err: unknown) {
    // ── Rollback: delete the Auth user if any profile insert failed ───────
    if (createdUserId) {
      await admin.auth.admin.deleteUser(createdUserId).catch(
        (e: Error) => console.error('[signup-user] rollback deleteUser failed:', e.message),
      );
    }

    const msg = (err as Error)?.message ?? 'Signup failed';
    const status = (err as any)?.statusCode === 409 || msg === 'user_already_exists' ? 409 : 400;
    if (msg !== 'user_already_exists') {
      console.error('[signup-user] failed:', msg);
    }
    return json({ error: msg }, status);
  }
});
