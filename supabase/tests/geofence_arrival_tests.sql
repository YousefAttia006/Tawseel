-- =============================================================================
-- TW-002 geofence arrival — SQL integration tests (run later in a disposable DB)
--   psql $DATABASE_URL -f geofence_arrival_tests.sql
-- Requires migrations through 20260620180000. All changes rolled back.
-- =============================================================================
BEGIN;

-- Schema assertions ----------------------------------------------------------
DO $$
BEGIN
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_name='rider_locations' AND column_name='suspicious'),
    'rider_locations.suspicious missing';
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_name='rider_locations' AND column_name='speed_kmh'),
    'rider_locations.speed_kmh missing';
  ASSERT EXISTS (SELECT 1 FROM pg_proc WHERE proname='rider_arrive_pickup'),
    'rider_arrive_pickup missing';
  ASSERT EXISTS (SELECT 1 FROM pg_proc WHERE proname='rider_arrive_destination'),
    'rider_arrive_destination missing';
  ASSERT EXISTS (SELECT 1 FROM pg_proc WHERE proname='_check_rider_proximity'),
    '_check_rider_proximity missing';
END $$;

-- record_rider_location validation (source-level guards) ----------------------
DO $$
DECLARE src TEXT;
BEGIN
  SELECT prosrc INTO src FROM pg_proc WHERE proname='record_rider_location';
  ASSERT src LIKE '%accuracy_required%',   'accuracy must be required';
  ASSERT src LIKE '%inaccurate_location%', 'max accuracy bound missing';
  ASSERT src LIKE '%not_an_approved_rider%','approval check missing';
  ASSERT src LIKE '%not_assigned%',        'assignment check missing';
  ASSERT src LIKE '%rate_limited%',        'rate limit missing';
  ASSERT src LIKE '%suspicious%',          'suspicious flag missing';
END $$;

-- Arrival RPCs fail closed and append exactly one event -----------------------
DO $$
DECLARE src TEXT;
BEGIN
  SELECT prosrc INTO src FROM pg_proc WHERE proname='rider_arrive_pickup';
  ASSERT src LIKE '%FOR    UPDATE%' OR src LIKE '%FOR UPDATE%', 'pickup must lock row';
  ASSERT src LIKE '%not_assigned%',  'pickup assignment check missing';
  ASSERT src LIKE '%wrong_state%',   'pickup state check missing';
  ASSERT src LIKE '%_check_rider_proximity%', 'pickup proximity check missing';
  ASSERT src LIKE '%append_delivery_event%',  'pickup must append event';

  SELECT prosrc INTO src FROM pg_proc WHERE proname='rider_arrive_destination';
  ASSERT src LIKE '%dropoff_lat%',   'destination must use dropoff_lat';
  ASSERT src LIKE '%en_route%',      'destination must set en_route';
  ASSERT src LIKE '%arrived_destination%', 'destination must append arrival event';
END $$;

-- RLS blocks direct driver writes of geofenced states -------------------------
-- FPD-004 strengthened this: the broad "Drivers can update assigned deliveries"
-- policy was REMOVED entirely, so a driver cannot directly UPDATE deliveries at
-- all (lifecycle writes go through SECURITY DEFINER RPCs). Verify the broad
-- store/driver UPDATE policies are gone and only the admin policy remains.
DO $$
DECLARE v_update_policies INT;
BEGIN
  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename='deliveries' AND policyname='Drivers can update assigned deliveries'
  ), 'FPD-004: broad driver update policy must be removed';

  ASSERT NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename='deliveries' AND policyname='Stores can update own pending deliveries'
  ), 'FPD-004: broad store update policy must be removed';

  SELECT count(*) INTO v_update_policies FROM pg_policies
  WHERE tablename='deliveries' AND cmd IN ('UPDATE','ALL')
    AND policyname <> 'Admins can manage all deliveries';
  ASSERT v_update_policies = 0,
    'FPD-004: no non-admin direct UPDATE policy may remain on deliveries';
END $$;

SELECT 'geofence_arrival_tests: structural assertions passed' AS result;
ROLLBACK;
