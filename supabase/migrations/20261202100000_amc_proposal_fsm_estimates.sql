-- 2 Dec 2026: the AMC proposal number from Zoho FSM's quotation sequence
-- (the user: "FSM number when shared"). A proposal keeps its portal number
-- while it is a draft; when it is first shared, its FSM estimate is made and
-- the proposal takes the estimate's number. A later version shared is a
-- revision estimate in FSM, and the proposal takes that number.
--
-- Each proposal keeps: its portal number (the one it had before FSM's), the
-- FSM estimate of the version last shared and that version, the first
-- estimate's reference (FSM's Root_Quotation_Number__C for revisions), the
-- estimate's status, and the last error when FSM refused. A short lock stops
-- two sends at once from making two estimates.
-- Additive and nullable: live-safe; nothing is sent until AMC_FSM_ESTIMATES=on.

ALTER TABLE public.amc_submissions
  ADD COLUMN IF NOT EXISTS portal_number text,
  ADD COLUMN IF NOT EXISTS fsm_estimate_id text,
  ADD COLUMN IF NOT EXISTS fsm_estimate_number text,
  ADD COLUMN IF NOT EXISTS fsm_estimate_version integer,
  ADD COLUMN IF NOT EXISTS fsm_root_ref text,
  ADD COLUMN IF NOT EXISTS fsm_estimate_status text,
  ADD COLUMN IF NOT EXISTS fsm_estimate_synced_at timestamptz,
  ADD COLUMN IF NOT EXISTS fsm_estimate_error text,
  ADD COLUMN IF NOT EXISTS fsm_estimate_lock_until timestamptz;

CREATE INDEX IF NOT EXISTS idx_amc_submissions_fsm_estimate ON public.amc_submissions (fsm_estimate_id) WHERE fsm_estimate_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_amc_submissions_portal_number ON public.amc_submissions (portal_number) WHERE portal_number IS NOT NULL;
