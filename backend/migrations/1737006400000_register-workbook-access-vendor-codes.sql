-- Up Migration
--
-- Registers kept in the business's own vault (exact reference columns, Excel
-- import, live viewing — shared/src/registers.ts):
--
-- 1. gateway_vault_pairings — a single-use nonce may now authorise ONE
--    register (or 'all' registers, for the complete workbook) for reading or
--    for writing, at the tenant's own Gateway. Still hashes only: the register
--    values travel browser <-> Gateway and are never stored here.
--
-- 2. third_party_processors.vendor_code — the Vendor ID a business brings
--    with an imported processor (e.g. "V-0042") is kept as its Vendor ID, so
--    importing the same file again finds it instead of adding it twice.
--    Processors created in DPDP keep VND-<vendor_no>.

ALTER TABLE gateway_vault_pairings DROP CONSTRAINT IF EXISTS gateway_vault_pairings_scope_check;
ALTER TABLE gateway_vault_pairings
  ADD COLUMN register text
    CHECK (register IS NULL OR register IN
      ('consent', 'inventory', 'breach', 'dpr', 'grievance', 'processors', 'checklist', 'all'));
ALTER TABLE gateway_vault_pairings
  ADD CONSTRAINT gateway_vault_pairings_scope_check
    CHECK (scope IN ('record', 'names', 'register-read', 'register-write'));
ALTER TABLE gateway_vault_pairings
  ADD CONSTRAINT gateway_vault_pairings_register_scope_check
    CHECK ((scope IN ('register-read', 'register-write')) = (register IS NOT NULL));

COMMENT ON COLUMN gateway_vault_pairings.register IS
  'For register-read / register-write nonces: the one register (or all) the Gateway may serve.';

ALTER TABLE third_party_processors
  ADD COLUMN vendor_code text
    CHECK (vendor_code IS NULL OR vendor_code ~ '^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$');
CREATE UNIQUE INDEX third_party_processors_vendor_code_uq
  ON third_party_processors (tenant_id, lower(vendor_code))
  WHERE vendor_code IS NOT NULL;

COMMENT ON COLUMN third_party_processors.vendor_code IS
  'Vendor ID brought with an imported processor; NULL = VND-<vendor_no>.';

-- Down Migration

DROP INDEX IF EXISTS third_party_processors_vendor_code_uq;
ALTER TABLE third_party_processors DROP COLUMN IF EXISTS vendor_code;
-- Register nonces are single-use and short-lived; the older code cannot read
-- them, so they go. This runs as the owner with NO tenant GUC, which FORCE RLS
-- would filter to zero rows while the CHECK below is validated against every
-- row -- lift FORCE for this one statement only (as 1737004500000 does).
ALTER TABLE gateway_vault_pairings NO FORCE ROW LEVEL SECURITY;
DELETE FROM gateway_vault_pairings WHERE scope IN ('register-read', 'register-write');
ALTER TABLE gateway_vault_pairings FORCE ROW LEVEL SECURITY;
ALTER TABLE gateway_vault_pairings DROP CONSTRAINT IF EXISTS gateway_vault_pairings_register_scope_check;
ALTER TABLE gateway_vault_pairings DROP CONSTRAINT IF EXISTS gateway_vault_pairings_scope_check;
ALTER TABLE gateway_vault_pairings DROP COLUMN IF EXISTS register;
ALTER TABLE gateway_vault_pairings
  ADD CONSTRAINT gateway_vault_pairings_scope_check CHECK (scope IN ('record', 'names'));
