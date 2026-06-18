const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ONESIGNAL_APP_ID = Deno.env.get('ONESIGNAL_APP_ID')!;
const ONESIGNAL_REST_API_KEY = Deno.env.get('ONESIGNAL_REST_API_KEY')!;

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

async function dbQuery(path: string, options?: RequestInit) {
  const url = `${SUPABASE_URL}/rest/v1${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      'apikey': SUPABASE_SERVICE_ROLE_KEY,
      'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': 'return=representation',
      ...(options?.headers ?? {}),
    },
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return text; }
}

async function getUserIds(target_type: string, target_ids: string[]): Promise<string[]> {
  if (target_type === 'specific_drivers' || target_type === 'specific_stores') {
    return target_ids;
  }
  if (target_type === 'all_drivers') {
    const rows = await dbQuery('/driver_profiles?select=user_id') as any[];
    return rows.map((r: any) => r.user_id);
  }
  if (target_type === 'all_stores') {
    const rows = await dbQuery('/store_profiles?select=user_id') as any[];
    return rows.map((r: any) => r.user_id);
  }
  if (target_type === 'all_users') {
    const [drivers, stores] = await Promise.all([
      dbQuery('/driver_profiles?select=user_id') as Promise<any[]>,
      dbQuery('/store_profiles?select=user_id') as Promise<any[]>,
    ]);
    const set = new Set([
      ...(drivers as any[]).map((r: any) => r.user_id),
      ...(stores as any[]).map((r: any) => r.user_id),
    ]);
    return [...set];
  }
  return [];
}

async function sendPush(ids: string[], title: string, body: string, image_url?: string) {
  if (ids.length === 0) return { sent: 0 };
  const results: any[] = [];
  for (let i = 0; i < ids.length; i += 2000) {
    const chunk = ids.slice(i, i + 2000);
    const payload: any = {
      app_id: ONESIGNAL_APP_ID,
      target_channel: 'push',
      include_aliases: { external_id: chunk },
      headings: { en: title },
      contents: { en: body },
    };
    if (image_url) {
      payload.big_picture = image_url;
      payload.ios_attachments = { image: image_url };
    }
    const res = await fetch('https://api.onesignal.com/notifications', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Key ${ONESIGNAL_REST_API_KEY}`,
      },
      body: JSON.stringify(payload),
    });
    results.push(await res.json());
  }
  return { sent: ids.length, results };
}

function computeNextSendAt(campaign: any, afterDate: Date): Date | null {
  const days: number[] = campaign.recurring_days ?? [];
  const timesPerDay: number = campaign.recurring_times_per_day ?? 1;
  const times: string[] = [
    campaign.recurring_time_1,
    campaign.recurring_time_2,
    campaign.recurring_time_3,
  ].filter(Boolean).slice(0, timesPerDay);

  if (days.length === 0 || times.length === 0) return null;

  for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
    const candidate = new Date(afterDate);
    candidate.setDate(candidate.getDate() + dayOffset);
    const dow = candidate.getDay();
    if (!days.includes(dow)) continue;

    for (const t of times) {
      const [h, m] = t.split(':').map(Number);
      const dt = new Date(candidate);
      dt.setHours(h, m, 0, 0);
      if (dt > afterDate) {
        if (campaign.recurring_until) {
          const until = new Date(campaign.recurring_until);
          until.setHours(23, 59, 59, 999);
          if (dt > until) return null;
        }
        return dt;
      }
    }
  }
  return null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const now = new Date().toISOString();

    const campaigns = await dbQuery(
      `/notification_campaigns?or=(and(status.eq.scheduled,scheduled_for.lte.${now}),and(status.eq.recurring,next_send_at.lte.${now}))`
    ) as any[];

    if (!Array.isArray(campaigns) || campaigns.length === 0) {
      return new Response(JSON.stringify({ ok: true, processed: 0 }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const processed: any[] = [];

    for (const campaign of campaigns) {
      try {
        const ids = await getUserIds(campaign.target_type, campaign.target_ids ?? []);
        const { sent } = await sendPush(ids, campaign.title, campaign.body, campaign.image_url);

        if (campaign.is_recurring) {
          const next = computeNextSendAt(campaign, new Date());
          const totalSends = (campaign.total_sends ?? 0) + 1;
          await dbQuery(`/notification_campaigns?id=eq.${campaign.id}`, {
            method: 'PATCH',
            body: JSON.stringify({
              last_sent_at: new Date().toISOString(),
              total_sends: totalSends,
              sent_count: sent,
              next_send_at: next ? next.toISOString() : null,
              status: next ? 'recurring' : 'sent',
              updated_at: new Date().toISOString(),
            }),
          });
        } else {
          await dbQuery(`/notification_campaigns?id=eq.${campaign.id}`, {
            method: 'PATCH',
            body: JSON.stringify({
              status: 'sent',
              sent_at: new Date().toISOString(),
              sent_count: sent,
              updated_at: new Date().toISOString(),
            }),
          });
        }

        processed.push({ id: campaign.id, sent });
      } catch (err) {
        await dbQuery(`/notification_campaigns?id=eq.${campaign.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'failed', updated_at: new Date().toISOString() }),
        });
        processed.push({ id: campaign.id, error: (err as Error).message });
      }
    }

    return new Response(JSON.stringify({ ok: true, processed }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: (e as Error).message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
