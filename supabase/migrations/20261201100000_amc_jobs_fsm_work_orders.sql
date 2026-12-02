-- 1-2 Dec 2026: every AMC job in Zoho FSM (the user: all AMC jobs go to FSM,
-- covered ones as Non-billable; created when scheduled). A job with a date
-- and a crew gets a work order and an appointment for its crew, kept in step
-- when it moves or the crew changes, and completed when the job is closed.
-- Each job keeps its work order and appointment, so neither is made twice;
-- the schedule last sent (so an unchanged job is never sent again); when FSM
-- completed it; and the last error when FSM refused, so it can be sent again.
-- Additive and nullable: live-safe; nothing is sent until AMC_FSM_JOBS=on.

ALTER TABLE public.amc_visits
  ADD COLUMN IF NOT EXISTS fsm_work_order_id text,
  ADD COLUMN IF NOT EXISTS fsm_work_order_name text,
  ADD COLUMN IF NOT EXISTS fsm_appointment_id text,
  ADD COLUMN IF NOT EXISTS fsm_appointment_name text,
  ADD COLUMN IF NOT EXISTS fsm_schedule_key text,
  ADD COLUMN IF NOT EXISTS fsm_completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS fsm_synced_at timestamptz,
  ADD COLUMN IF NOT EXISTS fsm_sync_error text;

ALTER TABLE public.amc_call_outs
  ADD COLUMN IF NOT EXISTS fsm_work_order_id text,
  ADD COLUMN IF NOT EXISTS fsm_work_order_name text,
  ADD COLUMN IF NOT EXISTS fsm_appointment_id text,
  ADD COLUMN IF NOT EXISTS fsm_appointment_name text,
  ADD COLUMN IF NOT EXISTS fsm_schedule_key text,
  ADD COLUMN IF NOT EXISTS fsm_completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS fsm_synced_at timestamptz,
  ADD COLUMN IF NOT EXISTS fsm_sync_error text;

ALTER TABLE public.amc_additional_works
  ADD COLUMN IF NOT EXISTS fsm_work_order_id text,
  ADD COLUMN IF NOT EXISTS fsm_work_order_name text,
  ADD COLUMN IF NOT EXISTS fsm_appointment_id text,
  ADD COLUMN IF NOT EXISTS fsm_appointment_name text,
  ADD COLUMN IF NOT EXISTS fsm_schedule_key text,
  ADD COLUMN IF NOT EXISTS fsm_completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS fsm_synced_at timestamptz,
  ADD COLUMN IF NOT EXISTS fsm_sync_error text;

CREATE INDEX IF NOT EXISTS idx_amc_visits_fsm_work_order ON public.amc_visits (fsm_work_order_id) WHERE fsm_work_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_amc_call_outs_fsm_work_order ON public.amc_call_outs (fsm_work_order_id) WHERE fsm_work_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_amc_additional_works_fsm_work_order ON public.amc_additional_works (fsm_work_order_id) WHERE fsm_work_order_id IS NOT NULL;
