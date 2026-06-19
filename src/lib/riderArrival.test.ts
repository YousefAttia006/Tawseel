import { describe, it, expect, vi } from 'vitest';
import {
  recordRiderLocation,
  arrivePickup,
  arriveDestination,
  completeDelivery,
  type RpcClient,
} from './riderArrival';

function mockClient(result: { data?: unknown; error?: unknown } = { data: { ok: true }, error: null }) {
  const rpc = vi.fn(async () => ({ data: result.data ?? { ok: true }, error: result.error ?? null }));
  return { client: { rpc } as RpcClient, rpc };
}

describe('rider arrival service — calls the secured RPCs', () => {
  it('recordRiderLocation calls record_rider_location with mapped args', async () => {
    const { client, rpc } = mockClient();
    await recordRiderLocation(client, { lat: 30, lng: 31, accuracy: 12, deliveryId: 'd1' });
    expect(rpc).toHaveBeenCalledWith('record_rider_location', {
      p_lat: 30, p_lng: 31, p_accuracy_m: 12, p_delivery_id: 'd1',
    });
  });

  it('recordRiderLocation passes null delivery when omitted', async () => {
    const { client, rpc } = mockClient();
    await recordRiderLocation(client, { lat: 30, lng: 31, accuracy: 12 });
    expect(rpc).toHaveBeenCalledWith('record_rider_location',
      expect.objectContaining({ p_delivery_id: null }));
  });

  it('arrivePickup calls rider_arrive_pickup', async () => {
    const { client, rpc } = mockClient();
    await arrivePickup(client, 'd1');
    expect(rpc).toHaveBeenCalledWith('rider_arrive_pickup', { p_delivery_id: 'd1' });
  });

  it('arriveDestination calls rider_arrive_destination', async () => {
    const { client, rpc } = mockClient();
    await arriveDestination(client, 'd1');
    expect(rpc).toHaveBeenCalledWith('rider_arrive_destination', { p_delivery_id: 'd1' });
  });

  it('completeDelivery calls complete_delivery_atomic', async () => {
    const { client, rpc } = mockClient();
    await completeDelivery(client, 'd1');
    expect(rpc).toHaveBeenCalledWith('complete_delivery_atomic', { p_delivery_id: 'd1' });
  });

  it('propagates backend failure result', async () => {
    const { client } = mockClient({ data: { ok: false, reason: 'outside_geofence' }, error: null });
    const { data } = await arrivePickup(client, 'd1');
    expect(data?.ok).toBe(false);
    expect(data?.reason).toBe('outside_geofence');
  });

  it('the canonical lifecycle sequence is record → arrive → complete', async () => {
    const calls: string[] = [];
    const client: RpcClient = { rpc: async (fn) => { calls.push(fn); return { data: { ok: true }, error: null }; } };
    await recordRiderLocation(client, { lat: 30, lng: 31, accuracy: 10, deliveryId: 'd1' });
    await arriveDestination(client, 'd1');
    await completeDelivery(client, 'd1');
    expect(calls).toEqual(['record_rider_location', 'rider_arrive_destination', 'complete_delivery_atomic']);
  });
});
