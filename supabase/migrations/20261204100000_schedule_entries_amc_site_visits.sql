-- Site visits on the Scheduling board (2 Dec 2026, the user: "add site
-- visits to the board too").
--
-- 20261125100000 put AMC PPM visits, call outs and additional work on the
-- board as read-only entries tagged AMC (amc_kind). A site visit now shows
-- there too, on its inspector's row for the hour it takes, so a technician
-- with a site visit no longer looks free on the board. Like the others it is
-- a free_text entry: publishing a day never sends it to Zoho FSM.
--
-- This only widens the amc_kind check to allow 'site_visit'. Live-safe: no
-- data is changed and nothing already on the board is touched. Until it is
-- applied the portal leaves site visits off the board, nothing else.

do $$
declare
  c record;
begin
  -- The check added with the column in 20261125100000 (named by Postgres).
  for c in
    select con.conname
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace ns on ns.oid = rel.relnamespace
    where ns.nspname = 'public'
      and rel.relname = 'schedule_entries'
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%amc_kind%'
  loop
    execute format('alter table public.schedule_entries drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.schedule_entries
  add constraint schedule_entries_amc_kind_check
  check (amc_kind is null or amc_kind in ('ppm', 'call_out', 'additional_work', 'site_visit'));

comment on column public.schedule_entries.amc_kind is
  'DEV-489: the AMC record this entry shows (ppm visit, call out, additional work, site visit). Null: an ordinary entry.';
comment on column public.schedule_entries.amc_record_id is
  'DEV-489: the AMC record''s id (amc_visits, amc_call_outs, amc_additional_works or amc_assessments).';

-- Check after applying:
-- SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'schedule_entries_amc_kind_check';
--
-- Undo (first remove any site visit entries):
-- DELETE FROM public.schedule_entries WHERE amc_kind = 'site_visit';
-- ALTER TABLE public.schedule_entries DROP CONSTRAINT schedule_entries_amc_kind_check;
-- ALTER TABLE public.schedule_entries ADD CONSTRAINT schedule_entries_amc_kind_check
--   CHECK (amc_kind IS NULL OR amc_kind IN ('ppm', 'call_out', 'additional_work'));
