// Bootstrap-admin was a one-time provisioning tool. Admin account is provisioned.
// This endpoint is permanently disabled to prevent unauthorized admin creation or password reset.
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }
  return new Response(JSON.stringify({ error: "This endpoint is disabled." }), {
    status: 403,
    headers: { "Content-Type": "application/json" },
  });
});
