-- =====================================================================
-- The imported AMC proposals (4 Dec 2026 tracker import) show their number.
--
-- The import saved the number in the proposal_number column but not in the
-- form data the proposal pages and documents read (customer.proposalNumber).
-- The 52 renumbered by 2026-12-04_link_tracker_contracts_to_fsm.sql already
-- have it; this fills the other 73 (they keep AMC-2026-xxxx) and copies the
-- number onto the contracts' form data too. Only the imported records.
-- (The importer now writes it itself.)
--
-- Run in the Supabase SQL editor (production). One transaction.
-- =====================================================================

-- 1. Before: expect 73 proposals without the number in their form data.
SELECT count(*) AS proposals_missing_number
  FROM public.amc_submissions
 WHERE customer->>'importKey' IS NOT NULL
   AND customer->>'proposalNumber' IS DISTINCT FROM proposal_number;

BEGIN;

ALTER TABLE public.amc_submissions DISABLE TRIGGER USER;
ALTER TABLE public.amc_contracts DISABLE TRIGGER USER;

UPDATE public.amc_submissions
   SET customer = jsonb_set(customer, '{proposalNumber}', to_jsonb(proposal_number)), updated_at = now()
 WHERE customer->>'importKey' IS NOT NULL
   AND customer->>'proposalNumber' IS DISTINCT FROM proposal_number;

UPDATE public.amc_contracts
   SET customer = jsonb_set(customer, '{proposalNumber}', to_jsonb(proposal_number)), updated_at = now()
 WHERE customer->>'importKey' IS NOT NULL
   AND customer->>'proposalNumber' IS DISTINCT FROM proposal_number;

ALTER TABLE public.amc_submissions ENABLE TRIGGER USER;
ALTER TABLE public.amc_contracts ENABLE TRIGGER USER;

COMMIT;

-- 2. After: expect 0 and 0.
SELECT (SELECT count(*) FROM public.amc_submissions WHERE customer->>'importKey' IS NOT NULL AND customer->>'proposalNumber' IS DISTINCT FROM proposal_number) AS proposals_missing_number,
       (SELECT count(*) FROM public.amc_contracts WHERE customer->>'importKey' IS NOT NULL AND customer->>'proposalNumber' IS DISTINCT FROM proposal_number) AS contracts_missing_number;
