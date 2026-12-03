-- =====================================================================
-- Clear all Snagging test data (3 Dec 2026, at the user's request:
-- "you have to remove all snagging related data from portal").
-- Zoho FSM is left alone.
--
-- Run in the Supabase SQL editor (production). One transaction: if any
-- step fails, nothing changes.
--
-- Removes:
--   * every Snagging record: jobs, visits, inspectors, areas, snags,
--     photos, floor plans, checklists, sign-offs, quotations, report
--     versions, report links, notifications, FSM sync log, phone sync log;
--   * their audit history (the catalogue's history stays);
--   * the 27 test clients and their properties (each only if nothing
--     else still uses it).
--
-- Keeps:
--   * the 12 real FSM customers and their properties;
--   * the catalogue, area templates, checklist items, pricing settings,
--     phone push tokens and devices;
--   * the quotation number sequence (old numbers still exist in FSM, so
--     new quotations must not reuse them).
--
-- A JSON copy of every row removed, and of the files in the "snagging"
-- storage bucket, was taken before this ran:
--   Prohelp-Work/_backups/snagging-test-data-2026-12-03/
-- The storage files are removed separately, after this has run.
-- =====================================================================


-- 1. Before: what is there.
SELECT table_name,
       (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', table_name), false, true, '')))[1]::text::int AS rows
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name LIKE 'snagging\_%'
ORDER BY table_name;


-- 2. Clear.
BEGIN;

DO $$
DECLARE
  wanted text[] := ARRAY[
    'snagging_jobs', 'snagging_job_visits', 'snagging_job_inspectors', 'snagging_visit_inspectors',
    'snagging_job_checklist', 'snagging_job_signoffs',
    'snagging_areas', 'snagging_area_inspectors', 'snagging_snags', 'snagging_snag_photos',
    'snagging_floor_plans',
    'snagging_quotations',
    'snagging_report_versions', 'snagging_report_tokens',
    'snagging_notifications', 'snagging_fsm_sync_log', 'snagging_sync_mutations',
    /* Old tables from the first version; cleared only if this database still has them. */
    'snagging_tasks', 'snagging_task_assignees', 'snagging_snag_verifications',
    'snagging_submissions', 'snagging_approvals', 'snagging_reports', 'snagging_report_token_events'
  ];
  test_clients uuid[] := ARRAY[
    '28389de0-cb55-402e-a923-f6ae523d0f9a', -- Micheal (1)
    '27aab81b-64e4-42c6-a56c-203821d06d75', -- Micheal (2)
    '7b6dc5c0-e4c5-466e-a946-0b75b43fe014', -- Haris Zubair
    '804b38ef-b429-4eff-b38d-070ee4279cb9', -- Aarfeen Ahmed
    '8778c922-8bb6-4baa-804a-1c07ffe95f5a', -- Sami Test
    'c59156ec-3413-4300-b79b-a8456a811656', -- steve
    '185e12cd-a8c0-4345-ae83-9ea3bfa30cc8', -- Rogan Walton
    'ec3bf752-7436-43b9-a6a3-14b8a19234f2', -- Barbara Cervantes
    '737ed2ce-b18b-48a7-a115-2b7051d2fd6a', -- Test FSM Client 1
    '19d4f8b3-2d95-43d4-9138-413d3b7825b1', -- Sami
    '002a4add-725b-4d5d-8301-8a701aebc62e', -- Johnsan
    '1260023c-8ed8-43dc-90fa-eb25e9b5dd7e', -- Sharon Benedict
    '7e610ce9-f289-4e6b-b363-fc497c3d62ff', -- Eric Summers Test
    '9e7fbb97-0cdb-410d-bf47-68c224a6acdb', -- UAT TEST 0510 NoEmail
    '7fbd9c54-ed2a-48d2-8bb6-5df10d815db0', -- Google Play Review
    'ea4638d4-5124-43b9-ac96-4f2b29268018', -- Danish Test
    '5c1b361c-4fc5-4829-b69b-7969e01f82e5', -- Test FSM Client
    'a794551a-9ead-45a0-95a3-dfa6c205020b', -- Brendan Durham Test
    'cf17ea18-2069-4084-8518-1c17c13bfda5', -- Belle Burton
    'a141db68-fe47-46e4-ad28-cea0cb0fe9c2', -- UAT TEST Retest Zoho
    '47ee3cf3-9b42-49bd-b73d-ed1e4369a4ea', -- Bert Porter Test
    '65177b03-1237-4f35-8e98-327eb16eb5e8', -- Mr. Sami UAT Testing
    'df75b71f-6224-4a5e-b3ce-3b38f363082d', -- Fahad Altaf - Test Client
    '12f2c848-5843-4744-b873-f5da54b415af', -- ESMAIL ELFADY
    '82e435c1-be5a-4c1c-ac32-58f3aba5f480', -- Darryl Dickerson
    '4ba7f744-91ab-42fc-a81f-2ad0393ab608', -- QA BRD Bistro (test)
    '3038b797-daaa-454a-9cd8-497154d04792'  -- Test Client 10
  ]::uuid[];
  present text[];
  t text;
  r record;
  kept_audit int;
BEGIN
  /* Only the tables this database has, plus the audit log. */
  SELECT array_agg(x) INTO present FROM unnest(wanted) AS x WHERE to_regclass('public.' || x) IS NOT NULL;
  present := present || ARRAY['snagging_audit_events'];

  /* 2a. The audit log is append-only (rules turn DELETE into nothing), so
         it is emptied with TRUNCATE and the catalogue's history put back. */
  CREATE TEMP TABLE keep_snagging_audit ON COMMIT DROP AS
    SELECT * FROM public.snagging_audit_events WHERE entity_type = 'catalogue';
  GET DIAGNOSTICS kept_audit = ROW_COUNT;

  /* 2b. Triggers off, for this transaction only (they would send
         notifications and recalculate areas as rows go). */
  FOREACH t IN ARRAY present LOOP
    EXECUTE format('ALTER TABLE public.%I DISABLE TRIGGER USER', t);
  END LOOP;

  /* 2c. Empty them together. No CASCADE: if a table outside this list
         still pointed at them, this stops and nothing changes. */
  EXECUTE 'TRUNCATE TABLE ' || (SELECT string_agg(format('public.%I', x), ', ') FROM unnest(present) AS x);

  INSERT INTO public.snagging_audit_events SELECT * FROM keep_snagging_audit;

  /* 2d. Triggers back on. */
  FOREACH t IN ARRAY present LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE TRIGGER USER', t);
  END LOOP;

  /* 2e. The test clients and their properties, each on its own: one still
         used elsewhere is kept and named, the rest go. */
  FOR r IN
    SELECT id, coalesce(unit_label, building_name, id::text) AS label
    FROM public.snagging_properties
    WHERE client_id = ANY (test_clients)
  LOOP
    BEGIN
      DELETE FROM public.snagging_properties WHERE id = r.id;
      RAISE NOTICE 'Removed property %', r.label;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'Kept property % (still used elsewhere)', r.label;
    END;
  END LOOP;

  FOR r IN SELECT id, name FROM public.snagging_clients WHERE id = ANY (test_clients) LOOP
    BEGIN
      DELETE FROM public.snagging_clients WHERE id = r.id;
      RAISE NOTICE 'Removed client %', r.name;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'Kept client % (still used elsewhere)', r.name;
    END;
  END LOOP;

  RAISE NOTICE 'Cleared % Snagging tables; kept % catalogue audit entries.', array_length(present, 1), kept_audit;
END $$;

COMMIT;


-- 3. After: every Snagging record table at 0; catalogue, templates,
--    pricing, push tokens untouched; audit log = the catalogue entries (7).
SELECT table_name,
       (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', table_name), false, true, '')))[1]::text::int AS rows
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name LIKE 'snagging\_%'
ORDER BY table_name;

-- No trigger left switched off (expect no rows).
SELECT c.relname AS table_with_trigger_off, tg.tgname
FROM pg_trigger tg
JOIN pg_class c ON c.oid = tg.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname LIKE 'snagging\_%' AND NOT tg.tgisinternal AND tg.tgenabled = 'D';

-- Clients left (expect the 12 real FSM customers).
SELECT name, fsm_contact_id FROM public.snagging_clients ORDER BY name;
