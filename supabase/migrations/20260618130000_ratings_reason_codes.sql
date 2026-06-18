-- Add reason codes and serious-complaint flag to ratings
ALTER TABLE public.ratings
  ADD COLUMN IF NOT EXISTS reason_codes      text[]  NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS is_serious_complaint boolean NOT NULL DEFAULT false;
