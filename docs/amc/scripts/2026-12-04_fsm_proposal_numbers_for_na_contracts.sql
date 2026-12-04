-- =====================================================================
-- Proposal numbers from Zoho FSM for three imported contracts whose
-- tracker row said "NA".
--
-- Found by a read-only search of FSM's estimates (4 Dec 2026): the client's
-- own FSM contact, "AMC" in the summary, raised shortly before the contract
-- started. The FSM estimates are AED 0 (raised for the number), so the
-- amount could not be compared.
--
--   AMC-C-2026-0117  Le Majlis Restaurant   starts 10 Sep 2026  <- FSM 17764 "AMC 2026-2027", 15 Aug 2026
--   AMC-C-2026-0065  Petrochem Terminals    starts  1 May 2026  <- FSM 17345 "AMC", 28 Apr 2026
--   AMC-C-2026-0070  Shati Chemicals FZCO   starts  1 Jun 2026  <- FSM 17384 "AMC", 6 May 2026
--
-- The portal's AMC-2026-xxxx stays as the portal number. Only rows still on
-- their AMC-2026-xxxx number are changed. Nothing is sent to FSM.
--
-- Run in the Supabase SQL editor (production). One transaction.
-- =====================================================================

BEGIN;

ALTER TABLE public.amc_submissions DISABLE TRIGGER USER;
ALTER TABLE public.amc_contracts DISABLE TRIGGER USER;

UPDATE public.amc_submissions s
   SET portal_number = coalesce(s.portal_number, s.proposal_number),
       proposal_number = n.proposal_number,
       customer = jsonb_set(coalesce(s.customer, '{}'::jsonb), '{proposalNumber}', to_jsonb(n.proposal_number)),
       updated_at = now()
  FROM (VALUES ('AMC-C-2026-0117', '17764'), ('AMC-C-2026-0065', '17345'), ('AMC-C-2026-0070', '17384')) AS n(contract_number, proposal_number) JOIN public.amc_contracts k ON k.contract_number = n.contract_number
 WHERE s.id = k.submission_id AND s.proposal_number LIKE 'AMC-%';

UPDATE public.amc_contracts k
   SET proposal_number = n.proposal_number,
       customer = jsonb_set(coalesce(k.customer, '{}'::jsonb), '{proposalNumber}', to_jsonb(n.proposal_number)),
       updated_at = now()
  FROM (VALUES ('AMC-C-2026-0117', '17764'), ('AMC-C-2026-0065', '17345'), ('AMC-C-2026-0070', '17384')) AS n(contract_number, proposal_number)
 WHERE k.contract_number = n.contract_number AND k.proposal_number LIKE 'AMC-%';

ALTER TABLE public.amc_submissions ENABLE TRIGGER USER;
ALTER TABLE public.amc_contracts ENABLE TRIGGER USER;

COMMIT;

-- After: three rows with the FSM number, the AMC number kept as the portal number.
SELECT k.contract_number, k.proposal_number, s.portal_number, s.customer->>'proposalNumber' AS shown
  FROM public.amc_contracts k JOIN public.amc_submissions s ON s.id = k.submission_id
 WHERE k.contract_number IN ('AMC-C-2026-0117', 'AMC-C-2026-0065', 'AMC-C-2026-0070');
