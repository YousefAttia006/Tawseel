-- Migration: grant_has_role_execute_permissions
-- Remote version: 20260606133543
-- Originally applied via Supabase MCP. Converted from stub to executable so a
-- fresh local DB matches remote: RLS policies on many tables call has_role(),
-- which is evaluated as the querying role, so authenticated/anon need EXECUTE.
GRANT EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) TO authenticated;
GRANT EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) TO anon;
