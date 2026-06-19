/**
 * Rider arrival service — the single, tested place that names the backend RPCs
 * for the geofence-gated lifecycle. DriverDashboard uses these so the call
 * sequence (record location → arrival RPC → completion RPC) is verifiable.
 *
 * Each function takes a minimal supabase-like client ({ rpc }) so it can be
 * unit-tested with a mock and has no React/runtime dependency.
 */

export interface RpcClient {
  rpc(fn: string, args: Record<string, unknown>): Promise<{ data: unknown; error: unknown }>;
}

export interface RpcResult {
  ok?: boolean;
  reason?: string;
  error?: string;
  error_code?: string;
  error_ar?: string;
  [k: string]: unknown;
}

export async function recordRiderLocation(
  client: RpcClient,
  loc: { lat: number; lng: number; accuracy: number | null; deliveryId?: string | null },
): Promise<{ data: RpcResult | null; error: unknown }> {
  const { data, error } = await client.rpc('record_rider_location', {
    p_lat: loc.lat,
    p_lng: loc.lng,
    p_accuracy_m: loc.accuracy,
    p_delivery_id: loc.deliveryId ?? null,
  });
  return { data: data as RpcResult | null, error };
}

export async function arrivePickup(client: RpcClient, deliveryId: string) {
  const { data, error } = await client.rpc('rider_arrive_pickup', { p_delivery_id: deliveryId });
  return { data: data as RpcResult | null, error };
}

export async function arriveDestination(client: RpcClient, deliveryId: string) {
  const { data, error } = await client.rpc('rider_arrive_destination', { p_delivery_id: deliveryId });
  return { data: data as RpcResult | null, error };
}

export async function completeDelivery(client: RpcClient, deliveryId: string) {
  const { data, error } = await client.rpc('complete_delivery_atomic', { p_delivery_id: deliveryId });
  return { data: data as RpcResult | null, error };
}
