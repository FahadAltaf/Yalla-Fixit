-- 2 Dec 2026: PPM checklists (the user, item 13: "one tick per item with a
-- photo as proof, editable per contract by the coordinator, and a PPM report
-- for the client"). Behrouz sends the lists later; this is the structure.
--
--   * amc_ppm_checklist_templates: the standard list per service (AMC
--     configuration -> PPM checklists). Removing an item switches it off.
--   * amc_contract_checklist_items: each contract's own copy, made from the
--     templates the first time the contract's list for a service is read;
--     the coordinator then adds, changes, reorders or switches off items.
--     Switched-off items stay, so a service is never copied a second time.
--   * amc_visit_checklist_items.contract_item_id / photo_required: which
--     contract item a job sheet's check answers, and whether it needs proof.
--   * amc_visit_photos.contract_item_id: the photo that proves that check.
--
-- Additive and nullable: live-safe. Nothing changes for a visit until its
-- contract has checklist items.

CREATE TABLE IF NOT EXISTS public.amc_ppm_checklist_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id text NOT NULL CHECK (length(trim(service_id)) > 0),
  label text NOT NULL CHECK (length(trim(label)) > 0 AND length(label) <= 300),
  category text CHECK (category IS NULL OR length(category) <= 100),
  photo_required boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES public.user_profile(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES public.user_profile(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_amc_ppm_checklist_templates_service ON public.amc_ppm_checklist_templates (service_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_amc_ppm_checklist_templates_created_by ON public.amc_ppm_checklist_templates (created_by) WHERE created_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_amc_ppm_checklist_templates_updated_by ON public.amc_ppm_checklist_templates (updated_by) WHERE updated_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.amc_contract_checklist_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id uuid NOT NULL REFERENCES public.amc_contracts(id) ON DELETE RESTRICT,
  service_id text NOT NULL CHECK (length(trim(service_id)) > 0),
  label text NOT NULL CHECK (length(trim(label)) > 0 AND length(label) <= 300),
  category text CHECK (category IS NULL OR length(category) <= 100),
  photo_required boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  template_item_id uuid REFERENCES public.amc_ppm_checklist_templates(id) ON DELETE SET NULL,
  created_by uuid REFERENCES public.user_profile(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES public.user_profile(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_amc_contract_checklist_contract ON public.amc_contract_checklist_items (contract_id, service_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_amc_contract_checklist_template ON public.amc_contract_checklist_items (template_item_id) WHERE template_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_amc_contract_checklist_created_by ON public.amc_contract_checklist_items (created_by) WHERE created_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_amc_contract_checklist_updated_by ON public.amc_contract_checklist_items (updated_by) WHERE updated_by IS NOT NULL;
-- One copy of a template item per contract: two first reads at once cannot copy a service twice.
CREATE UNIQUE INDEX IF NOT EXISTS uq_amc_contract_checklist_template ON public.amc_contract_checklist_items (contract_id, template_item_id) WHERE template_item_id IS NOT NULL;

ALTER TABLE public.amc_visit_checklist_items
  ADD COLUMN IF NOT EXISTS contract_item_id uuid REFERENCES public.amc_contract_checklist_items(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS photo_required boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_amc_visit_checklist_contract_item ON public.amc_visit_checklist_items (contract_item_id) WHERE contract_item_id IS NOT NULL;

ALTER TABLE public.amc_visit_photos
  ADD COLUMN IF NOT EXISTS contract_item_id uuid REFERENCES public.amc_contract_checklist_items(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_amc_visit_photos_contract_item ON public.amc_visit_photos (contract_item_id) WHERE contract_item_id IS NOT NULL;

-- Server-only, like the other AMC tables: the portal reads them with the service role.
ALTER TABLE public.amc_ppm_checklist_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.amc_contract_checklist_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.amc_ppm_checklist_templates FROM anon, authenticated;
REVOKE ALL ON public.amc_contract_checklist_items FROM anon, authenticated;
