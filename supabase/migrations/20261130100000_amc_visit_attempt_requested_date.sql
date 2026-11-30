-- 30 Nov 2026: the date the client asked for, when they ask for another date.
-- Until now it lived only in the attempt's note ("preferably Tue, 8 Dec 2026"),
-- so the office could not move the visit to it in one step. Additive and
-- nullable: older attempts keep their note, the app reads the date from it.
-- Live-safe: no data changes; the history lock (UPDATE/DELETE) is unchanged.

ALTER TABLE public.amc_visit_attempts ADD COLUMN IF NOT EXISTS requested_date date;

COMMENT ON COLUMN public.amc_visit_attempts.requested_date IS
  'The day the client asked for (outcome reschedule_requested), from the client link or logged by the office.';
