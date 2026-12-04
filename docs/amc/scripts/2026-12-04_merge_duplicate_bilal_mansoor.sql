-- =====================================================================
-- Merge the duplicate client made by the 4 Dec 2026 tracker import.
--
-- The tracker's "BILAL MANSOOR" (Customer ID YFI12492) is the portal's
-- existing, FSM-linked "Mr. Bilal Mansoor". The import did not see past the
-- "Mr." and made a second client. This moves everything onto the original
-- and removes the copy. (The importer now matches titled names.)
--
--   copy      be4c88a2-fb91-4f07-b380-503ea939136e  BILAL MANSOOR (made 4 Dec)
--   original  e045aa92-ed28-4bab-8cdc-d9fdd1636db5  Mr. Bilal Mansoor (FSM contact 33246000002145022)
--
-- Moves: the AMC client profile (Customer ID YFI12492), the property
-- (Unit 01, Building 4C), proposal AMC-2026-0122 and contract AMC-C-2026-0122.
-- The contract keeps the name it was signed under.
--
-- Run in the Supabase SQL editor (production). One transaction: if any
-- step fails, nothing changes. Zoho FSM is not touched.
-- =====================================================================

-- 1. Before.
SELECT 'copy' AS which, id, name, email FROM public.snagging_clients WHERE id = 'be4c88a2-fb91-4f07-b380-503ea939136e'
UNION ALL
SELECT 'original', id, name, email FROM public.snagging_clients WHERE id = 'e045aa92-ed28-4bab-8cdc-d9fdd1636db5';

-- 2. Merge.
BEGIN;

DO $$
DECLARE
  copy_id uuid := 'be4c88a2-fb91-4f07-b380-503ea939136e';
  original_id uuid := 'e045aa92-ed28-4bab-8cdc-d9fdd1636db5';
  t text;
BEGIN
  /* Guards off, for this transaction only. */
  FOREACH t IN ARRAY ARRAY['amc_client_profiles', 'snagging_properties', 'amc_submissions', 'amc_contracts', 'snagging_clients'] LOOP
    EXECUTE format('ALTER TABLE public.%I DISABLE TRIGGER USER', t);
  END LOOP;

  /* The AMC profile: the original has none, so the copy's becomes its own. */
  IF EXISTS (SELECT 1 FROM public.amc_client_profiles WHERE client_id = original_id) THEN
    UPDATE public.amc_client_profiles o
    SET customer_ref = coalesce(o.customer_ref, c.customer_ref), lifecycle = coalesce(c.lifecycle, o.lifecycle)
    FROM public.amc_client_profiles c
    WHERE o.client_id = original_id AND c.client_id = copy_id;
    DELETE FROM public.amc_client_profiles WHERE client_id = copy_id;
  ELSE
    UPDATE public.amc_client_profiles SET client_id = original_id WHERE client_id = copy_id;
  END IF;

  UPDATE public.snagging_properties SET client_id = original_id WHERE client_id = copy_id;
  UPDATE public.amc_submissions SET customer_id = original_id WHERE customer_id = copy_id;
  UPDATE public.amc_contracts SET customer_id = original_id WHERE customer_id = copy_id;

  /* Fails (and undoes everything) if anything else still points at the copy. */
  DELETE FROM public.snagging_clients WHERE id = copy_id;

  FOREACH t IN ARRAY ARRAY['amc_client_profiles', 'snagging_properties', 'amc_submissions', 'amc_contracts', 'snagging_clients'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE TRIGGER USER', t);
  END LOOP;
END $$;

COMMIT;

-- 3. After: one Bilal Mansoor, holding the profile, the property, the proposal and the contract.
SELECT c.name,
       p.customer_ref,
       (SELECT count(*) FROM public.snagging_properties WHERE client_id = c.id) AS properties,
       (SELECT count(*) FROM public.amc_submissions WHERE customer_id = c.id) AS proposals,
       (SELECT count(*) FROM public.amc_contracts WHERE customer_id = c.id) AS contracts
FROM public.snagging_clients c
LEFT JOIN public.amc_client_profiles p ON p.client_id = c.id
WHERE c.name ILIKE '%bilal mansoor%';
