// ⚠️ DECOMMISSIONED (SEC-010) — this endpoint is permanently disabled.
//
// `charge-delivery` was superseded by `checkout-delivery` (the single trusted
// Store checkout path) and had no active caller. To eliminate it as an attack
// surface / accidental-reactivation risk, the body now returns HTTP 410 Gone
// for every request. The original implementation is preserved in version
// control history if a rollback is ever required.
//
// Do NOT add logic here. New checkout work must use checkout-delivery
// (supabase/functions/checkout-delivery/index.ts).

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve((req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  return new Response(
    JSON.stringify({ error: "gone", message: "charge-delivery is decommissioned; use checkout-delivery." }),
    { status: 410, headers: { ...CORS, "Content-Type": "application/json" } },
  );
});
