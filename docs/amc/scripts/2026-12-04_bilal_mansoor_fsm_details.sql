-- =====================================================================
-- Mr. Bilal Mansoor after the merge: his FSM details on the AMC records.
--
-- The tracker gave him Customer ID YFI12492; in Zoho FSM his contact
-- (33246000002145022, already linked to the client) is YFI2672 with Maher
-- ID C0354028. This puts FSM's values on his AMC profile, the client and
-- contract AMC-C-2026-0122. Nothing is sent to FSM.
--
-- Run in the Supabase SQL editor (production). One transaction.
-- =====================================================================

BEGIN;

ALTER TABLE public.snagging_clients DISABLE TRIGGER USER;
ALTER TABLE public.amc_client_profiles DISABLE TRIGGER USER;
ALTER TABLE public.amc_contracts DISABLE TRIGGER USER;

UPDATE public.snagging_clients
   SET maher_id = 'C0354028', updated_at = now()
 WHERE id = 'e045aa92-ed28-4bab-8cdc-d9fdd1636db5' AND maher_id IS NULL;

UPDATE public.amc_client_profiles
   SET customer_ref = 'YFI2672', fsm_contact_id = '33246000002145022', updated_at = now()
 WHERE client_id = 'e045aa92-ed28-4bab-8cdc-d9fdd1636db5';

UPDATE public.amc_contracts
   SET customer_ref = 'YFI2672', fsm_customer_id = 'YFI2672', updated_at = now()
 WHERE contract_number = 'AMC-C-2026-0122' AND customer_id = 'e045aa92-ed28-4bab-8cdc-d9fdd1636db5';

ALTER TABLE public.snagging_clients ENABLE TRIGGER USER;
ALTER TABLE public.amc_client_profiles ENABLE TRIGGER USER;
ALTER TABLE public.amc_contracts ENABLE TRIGGER USER;

COMMIT;

-- After: one row, YFI2672 / 33246000002145022 / C0354028 / YFI2672.
SELECT p.customer_ref, p.fsm_contact_id, c.maher_id, k.customer_ref AS contract_ref
  FROM public.snagging_clients c
  JOIN public.amc_client_profiles p ON p.client_id = c.id
  JOIN public.amc_contracts k ON k.customer_id = c.id
 WHERE c.id = 'e045aa92-ed28-4bab-8cdc-d9fdd1636db5';
