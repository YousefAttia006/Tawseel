# Tawseel — Migration Adoption Plan

> Operational manifest for reconciling the **local migration repository** with the
> **remote Supabase migration history**. Read this before adopting migrations on
> any environment. **No `migration repair` was run while producing this plan — it
> is read-only guidance.**

## 1. Counts & reconciliation

| Source | Count |
|---|---|
| Local migration files (`supabase/migrations/*.sql`) | 84 |
| Remote applied migrations (`supabase_migrations.schema_migrations`) | 37 |

The remote history (newest first) ends at the migration recorded as
`accept_delivery_driver_eligibility` (remote version `20260619004000`). Everything
the repo adds **after** that — local `20260620040000_*` onward plus all
`20260621*` (the confirmed-findings fixes) — is **not yet on remote**.

## 2. ⚠️ Timestamp divergence — do not match by filename version

Local filename timestamps **do not** equal the remote `version` strings:

- The original 5 migrations differ by **one second** (local `20260426141934`
  vs remote `20260426141933`, etc.).
- Many locally-numbered `2026062xxxxxxx` migrations were recorded remotely under
  **`2026061900xxxx`** versions (e.g. local `20260620010000_security_definer_hardening`
  is remote version `20260619002953`). The remote `name` column preserves the
  local-style name, so **reconcile by name/content, not by version number.**

Because of this drift, **never** blind-`repair` a migration as applied based on its
filename. Always confirm the object already exists in the remote schema first.

## 3. Categories & adoption action

| Category | Meaning | Action |
|---|---|---|
| **BASELINE** | `20260419000000_baseline_schema.sql` — authoritative schema snapshot rebuilt locally. | On a **fresh** DB: execute (db reset). On the **existing remote**: mark applied **only after** a schema comparison confirms every object already exists. Never execute against populated remote. |
| **HISTORICAL (on remote)** | Object already present in remote history (name match). | `repair --status applied` **after** verifying the object exists. Do not re-execute against remote. |
| **HISTORICAL (original; +1s drift)** | The 5 original migrations; remote version differs by ~1s. | Treat as already-applied on remote; reconcile by content. Do not repair using the local version string. |
| **NEW-FORWARD** | Authored locally, **not** on remote. | **Execute normally** (do not mark applied without executing). |

### Cron-creating migrations — must EXECUTE (never mark applied blindly)

These register pg_cron jobs; their side effects must actually run in any
environment where the jobs do not yet exist. **Do not** `repair --status applied`
them on an environment lacking the jobs:

- `20260620340000_background_job_cron.sql` — **do not mark applied**; its cron jobs
  must execute.
- `20260621070000_fpd012_cron_definitions.sql` — must execute (replaces the
  placeholder scheduled-notifications command, sets every-minute schedules).
- `20260606135001_enable_pg_cron_and_schedule_notifications.sql` — already applied
  on remote; on a fresh environment it executes and registers the base job.

### Secret/vault dependencies (must be set before cron runs)

- `PROJECT_SERVICE_ROLE_KEY` — service-role JWT in Vault; used by the
  `process-scheduled-notifications` and `dispatch-broadcasts` cron jobs.
- `CRON_DRAIN_SECRET` — shared secret in Vault for `drain-notification-jobs`.

If a secret is missing the job calls with an empty bearer and the Edge Function
returns 401 (no data change) — safe until configured.

## 4. Rules

1. **Never mark a migration applied without execution** unless its objects are
   confirmed already present remotely (HISTORICAL).
2. The **baseline** is marked applied only after a full schema comparison.
3. **NEW-FORWARD** migrations are executed normally.
4. **Cron** migrations execute normally (never repaired blindly).
5. This pass ran **no** `migration repair`.

## 5. Full classification

| Migration | Category |
|---|---|
| 20260419000000_baseline_schema | BASELINE |
| 20260426141934_09b8da5e-a68a-4924-8748-7101a3445132 | HISTORICAL (original; +1s drift vs remote) |
| 20260426142120_b2092824-d3a1-4258-9b29-ea5f2209b702 | HISTORICAL (original; +1s drift vs remote) |
| 20260426190030_bf619bf6-551f-4bc4-8f6a-6065a6a4fdc6 | HISTORICAL (original; +1s drift vs remote) |
| 20260428134414_18a3a8f5-a773-4bb6-ae3c-b7a794c97f72 | HISTORICAL (original; +1s drift vs remote) |
| 20260504092546_7aec00ee-28c6-4a7e-b7c3-0b3d87b709e2 | HISTORICAL (original; +1s drift vs remote) |
| 20260606131348_fix_rls_with_check_and_rate_limiting | HISTORICAL (on remote) |
| 20260606133543_grant_has_role_execute_permissions | HISTORICAL (on remote) |
| 20260606134130_create_notification_campaigns | HISTORICAL (on remote) |
| 20260606135001_enable_pg_cron_and_schedule_notifications | HISTORICAL (on remote) |
| 20260609114905_create_device_tokens_table | HISTORICAL (on remote) |
| 20260609182019_create_delivery_pricing | HISTORICAL (on remote) |
| 20260609210428_fix_delete_account_fk_constraints | HISTORICAL (on remote) |
| 20260610124846_payment_tables | HISTORICAL (on remote) |
| 20260615164422_create_delivery_zones | HISTORICAL (on remote) |
| 20260615165101_create_store_refunds | HISTORICAL (on remote) |
| 20260616224946_add_store_credit_and_payment_refund_fields | HISTORICAL (on remote) |
| 20260617231928_create_phone_otps_table | HISTORICAL (on remote) |
| 20260618113717_confirm_store_handover_fn | HISTORICAL (on remote) |
| 20260618120000_pickup_otp_hardening | HISTORICAL (on remote) |
| 20260618130000_ratings_reason_codes | HISTORICAL (on remote) |
| 20260618131217_auth_security_tables | HISTORICAL (on remote) |
| 20260618131222_store_rider_ids_and_driver_phone_verification | HISTORICAL (on remote) |
| 20260618133300_security_hardening | HISTORICAL (on remote) |
| 20260618134819_password_change_enforcement | HISTORICAL (on remote) |
| 20260618134835_financial_column_protection | HISTORICAL (on remote) |
| 20260618134923_store_credit_ledger | HISTORICAL (on remote) |
| 20260618134934_revoke_normalize_phone_permissions | HISTORICAL (on remote) |
| 20260618135155_extend_column_protection_trigger | HISTORICAL (on remote) |
| 20260618135224_security_tests | HISTORICAL (on remote) |
| 20260618140000_driver_topup_request | NEW-FORWARD |
| 20260618180558_pickup_otp_hardening_remote | HISTORICAL (on remote) |
| 20260618180607_ratings_reason_codes_remote | HISTORICAL (on remote) |
| 20260618180610_driver_topup_request_policy_remote | HISTORICAL (on remote) |
| 20260618181438_block_driver_direct_picked_up_write_remote | HISTORICAL (on remote) |
| 20260618181731_delivery_lifecycle_columns_remote | HISTORICAL (on remote) |
| 20260619000000_block_driver_direct_picked_up_write | HISTORICAL (on remote) |
| 20260619010000_delivery_lifecycle_columns | HISTORICAL (on remote) |
| 20260619020000_payment_security_hardening | HISTORICAL (on remote) |
| 20260619030000_delivery_lifecycle_security | HISTORICAL (on remote) |
| 20260619040000_customer_data_protection | HISTORICAL (on remote) |
| 20260620010000_security_definer_hardening | HISTORICAL (on remote) |
| 20260620020000_server_authoritative_pricing | HISTORICAL (on remote) |
| 20260620030000_accept_delivery_driver_eligibility | HISTORICAL (on remote) |
| 20260620040000_tawseel_pricing_formula | NEW-FORWARD |
| 20260620050000_geofence_rpcs | NEW-FORWARD |
| 20260620060000_rider_state_recovery | NEW-FORWARD |
| 20260620070000_admin_otp_rotation | NEW-FORWARD |
| 20260620080000_atomic_webhook_rpc | NEW-FORWARD |
| 20260620090000_quote_delivery_binding | NEW-FORWARD |
| 20260620100000_rider_locations | NEW-FORWARD |
| 20260620110000_complete_delivery_atomic_hardening | NEW-FORWARD |
| 20260620120000_atomic_job_claiming | NEW-FORWARD |
| 20260620130000_idempotent_charge_attempt | NEW-FORWARD |
| 20260620140000_refund_attempts_table | NEW-FORWARD |
| 20260620150000_admin_financial_rpcs | NEW-FORWARD |
| 20260620160000_admin_cancel_refund | NEW-FORWARD |
| 20260620170000_canonical_financial_fields | NEW-FORWARD |
| 20260620180000_geofence_arrival_rpcs | NEW-FORWARD |
| 20260620190000_checkout_attempts | NEW-FORWARD |
| 20260620200000_notification_jobs | NEW-FORWARD |
| 20260620210000_grace_periods_and_appeal | NEW-FORWARD |
| 20260620220000_broadcast_send_records | NEW-FORWARD |
| 20260620230000_timing_corrections | NEW-FORWARD |
| 20260620240000_schema_aligned_rpcs | NEW-FORWARD |
| 20260620250000_otp_wrong_state_fix | NEW-FORWARD |
| 20260620260000_store_response_rpc | NEW-FORWARD |
| 20260620270000_checkout_serialization | NEW-FORWARD |
| 20260620280000_webhook_credit_compensation | NEW-FORWARD |
| 20260620290000_notification_privileges | NEW-FORWARD |
| 20260620300000_customer_data_protection | HISTORICAL (on remote) |
| 20260620310000_eta_source | NEW-FORWARD |
| 20260620320000_baseline_blocker_report | NEW-FORWARD |
| 20260620330000_credit_refund_rpc_local | NEW-FORWARD |
| 20260620340000_background_job_cron | NEW-FORWARD |
| 20260620350000_claim_job_noarg_overload | NEW-FORWARD |
| 20260621000000_fpd001_002_completion_and_admin_audit | NEW-FORWARD |
| 20260621010000_fpd003_pre_otp_privacy | NEW-FORWARD |
| 20260621020000_fpd004_store_update_lockdown | NEW-FORWARD |
| 20260621030000_fpd005_checkout_intent_idempotency | NEW-FORWARD |
| 20260621040000_fpd006_refund_result_handling | NEW-FORWARD |
| 20260621050000_fpd007_008_notification_jobs | NEW-FORWARD |
| 20260621060000_fpd010_campaign_send_records | NEW-FORWARD |
| 20260621070000_fpd012_cron_definitions | NEW-FORWARD |
