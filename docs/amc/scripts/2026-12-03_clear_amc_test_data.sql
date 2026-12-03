-- =====================================================================
-- Clear all AMC test data (3 Dec 2026, at the user's request:
-- "all of the current data in amc are test records so we have to remove them").
--
-- Run in the Supabase SQL editor (production). One transaction: if any
-- step fails, nothing changes.
--
-- Removes:
--   * every AMC record: enquiries, site visits, proposals, contracts,
--     visits, job sheets, checklists, photos, call outs, additional work,
--     quotations, payments, cheques, documents, client links, AMC client
--     and property profiles, notifications, AMC tasks;
--   * their audit history (settings / config / technician / rate card
--     history stays);
--   * AMC entries in Todos and their assignees;
--   * the four clients made for AMC testing and their properties
--     (Test Client QA, AMC Test Sami 27Nov, AMC TEST Round2 Sami,
--     Azalia Brock Test), each only if nothing outside AMC still uses it;
--   * the test email and FSM link added to "Danish Test" on 3 Dec;
--   and restarts the AMC numbers at 1.
--
-- Keeps: AMC configuration and settings, rate card versions, PPM checklist
-- templates, site visit checklist, FSM service mapping, notification
-- switches, additional-service discount, technician profiles and skills.
--
-- A JSON copy of every row removed was taken before this ran:
--   Prohelp-Work/_backups/amc-test-data-2026-12-03/rows.json
-- Files in the amc-documents storage bucket are removed separately.
-- =====================================================================


-- 1. Before: what is there.
SELECT table_name,
       (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', table_name), false, true, '')))[1]::text::int AS rows
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name LIKE 'amc\_%'
ORDER BY table_name;


-- 2. Clear.
BEGIN;

DO $$
DECLARE
  wanted text[] := ARRAY[
    'amc_enquiries', 'amc_enquiry_follow_ups',
    'amc_assessments', 'amc_assessment_items', 'amc_assessment_photos', 'amc_site_visit_changes',
    'amc_submissions', 'amc_submission_versions', 'amc_approval_steps', 'amc_send_log', 'amc_signed_documents',
    'amc_client_links',
    'amc_contracts', 'amc_contract_signatories', 'amc_contract_entitlements', 'amc_entitlement_usage',
    'amc_contract_amendments', 'amc_contract_checklist_items', 'amc_renewal_reminders',
    'amc_instalments', 'amc_payments', 'amc_cheques',
    'amc_visits', 'amc_visit_lines', 'amc_visit_attempts', 'amc_visit_changes', 'amc_visit_charges',
    'amc_visit_job_sheets', 'amc_visit_checklist_items', 'amc_visit_photos',
    'amc_call_outs', 'amc_additional_works', 'amc_additional_quotes', 'amc_quotations', 'amc_work_photos',
    'amc_client_profiles', 'amc_customer_contacts', 'amc_communication_log',
    'amc_property_profiles', 'amc_property_assets', 'amc_scope_items', 'amc_property_access_rules',
    'amc_documents',
    'amc_fsm_links', 'amc_fsm_sync_events',
    'amc_notifications', 'amc_todos', 'amc_job_runs'
  ];
  test_clients uuid[] := ARRAY[
    '17cc1d7d-b950-4a26-a63e-b2c1c29f2864', -- Test Client QA
    'ada67360-1a46-4e85-ae7c-d148a966d371', -- AMC Test Sami 27Nov
    '9c053dce-2fd5-42fc-95be-ceee7f47f0ba', -- AMC TEST Round2 Sami
    'd7ef8859-da77-4616-83a8-b9a61868957c'  -- Azalia Brock Test
  ]::uuid[];
  present text[];
  t text;
  r record;
BEGIN
  /* Only the tables this database has. */
  SELECT array_agg(x) INTO present FROM unnest(wanted) AS x WHERE to_regclass('public.' || x) IS NOT NULL;

  /* 2a. The guards off, for this transaction only. */
  FOREACH t IN ARRAY present LOOP
    EXECUTE format('ALTER TABLE public.%I DISABLE TRIGGER USER', t);
  END LOOP;
  ALTER TABLE public.amc_audit_events DISABLE TRIGGER USER;

  /* 2b. Empty them together. No CASCADE: if anything outside this list
         still pointed at them, this stops and nothing changes. */
  EXECUTE 'TRUNCATE TABLE ' || (SELECT string_agg(format('public.%I', x), ', ') FROM unnest(present) AS x);

  /* 2c. The audit trail of the records just cleared; settings, config,
         technician and rate card history stay. */
  DELETE FROM public.amc_audit_events
  WHERE entity_type IN (
    'customer', 'document', 'submission', 'contract', 'additional_work', 'amendment', 'property', 'visit',
    'call_out', 'job_sheet', 'assessment', 'instalment', 'enquiry', 'asset', 'cheque', 'renewal',
    'task', 'quotation', 'quote', 'token', 'snag'
  );

  /* 2d. AMC's entries in Todos, with their assignees, comments and files. */
  FOREACH t IN ARRAY ARRAY['todo_assignees', 'todo_comments', 'todo_attachments'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('DELETE FROM public.%I WHERE todo_id IN (SELECT id FROM public.todos WHERE related_type LIKE %L)', t, 'amc\_%');
    END IF;
  END LOOP;
  DELETE FROM public.todos WHERE related_type LIKE 'amc\_%';

  /* 2e. Numbers start again at 1. */
  FOREACH t IN ARRAY ARRAY[
    'amc_proposal_number_seq', 'amc_contract_number_seq', 'amc_enquiry_number_seq', 'amc_assessment_number_seq',
    'amc_call_out_number_seq', 'amc_additional_work_number_seq', 'amc_additional_quote_number_seq',
    'amc_quotation_number_seq'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER SEQUENCE public.%I RESTART WITH 1', t);
    END IF;
  END LOOP;

  /* 2f. The guards back on. */
  FOREACH t IN ARRAY present LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE TRIGGER USER', t);
  END LOOP;
  ALTER TABLE public.amc_audit_events ENABLE TRIGGER USER;

  /* 2g. The clients made for AMC testing and their properties. Each one on
         its own: one still used by Snagging or Compliance is kept and
         named, the rest go. */
  FOR r IN
    SELECT id, unit_label FROM public.snagging_properties
    WHERE client_id = ANY (test_clients)
  LOOP
    BEGIN
      DELETE FROM public.snagging_properties WHERE id = r.id;
      RAISE NOTICE 'Removed property %', r.unit_label;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'Kept property % (still used outside AMC)', r.unit_label;
    END;
  END LOOP;

  FOR r IN SELECT id, name FROM public.snagging_clients WHERE id = ANY (test_clients) LOOP
    BEGIN
      DELETE FROM public.snagging_clients WHERE id = r.id;
      RAISE NOTICE 'Removed client %', r.name;
    EXCEPTION WHEN foreign_key_violation THEN
      RAISE NOTICE 'Kept client % (still used outside AMC)', r.name;
    END;
  END LOOP;

  /* 2h. "Danish Test" (a Snagging test client) as it was before 3 Dec:
         no email, not linked to FSM (its FSM contact is deleted in FSM). */
  UPDATE public.snagging_clients
  SET email = NULL, fsm_contact_id = NULL
  WHERE id = 'ea4638d4-5124-43b9-ac96-4f2b29268018'
    AND email = 'danish.test.qa@mailinator.com';

  RAISE NOTICE 'Cleared % AMC tables.', array_length(present, 1);
END $$;

COMMIT;


-- 3. After: every AMC record table at 0, config tables untouched.
SELECT table_name,
       (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', table_name), false, true, '')))[1]::text::int AS rows
FROM information_schema.tables
WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name LIKE 'amc\_%'
ORDER BY table_name;

-- No guard left switched off (expect no rows).
SELECT c.relname AS table_with_guard_off, tg.tgname
FROM pg_trigger tg
JOIN pg_class c ON c.oid = tg.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname LIKE 'amc\_%' AND NOT tg.tgisinternal AND tg.tgenabled = 'D';

-- The test clients (expect none, unless one was kept above).
SELECT id, name FROM public.snagging_clients
WHERE id IN ('17cc1d7d-b950-4a26-a63e-b2c1c29f2864', 'ada67360-1a46-4e85-ae7c-d148a966d371',
             '9c053dce-2fd5-42fc-95be-ceee7f47f0ba', 'd7ef8859-da77-4616-83a8-b9a61868957c');
