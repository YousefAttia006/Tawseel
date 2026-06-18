-- Restore safe top-up INSERT for drivers.
-- The prior migration removed ALL driver INSERT on driver_balance_transactions.
-- Drivers must be able to submit a top-up REQUEST (positive amount, type='top_up' only).
-- The admin manually verifies payment proof before updating driver_profiles.balance.
-- Balance credits are admin-only — this policy cannot be exploited to self-credit.

CREATE POLICY "Drivers can submit top_up request"
ON public.driver_balance_transactions
FOR INSERT
TO authenticated
WITH CHECK (
  driver_user_id = auth.uid()
  AND type = 'top_up'
  AND amount > 0
);
