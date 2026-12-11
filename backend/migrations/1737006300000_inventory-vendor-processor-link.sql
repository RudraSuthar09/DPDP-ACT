-- Data Inventory -> Third Party Processor Register link.
--
-- An inventory vendor (who receives data from an inventory entry) may be
-- linked to the processor register entry that describes it, by the
-- processor's stable id. The link is part of the vendor's VERSION, so it is
-- versioned like every other vendor field (earlier versions keep what they
-- said; nothing is rewritten). NULL = not linked (every existing version).
--
-- Tenant safety: a plain FK lookup bypasses RLS, so a single-column FK would
-- let a vendor point at ANOTHER tenant's processor id. The composite FK
-- (tenant_id, processor_id) -> (tenant_id, id) makes that impossible in the
-- engine (I3).
--
-- Up-only (node-pg-migrate). Rollback, if ever needed:
--   ALTER TABLE inventory_vendor_versions DROP CONSTRAINT inventory_vendor_versions_processor_fk;
--   ALTER TABLE inventory_vendor_versions DROP COLUMN processor_id;
--   ALTER TABLE third_party_processors DROP CONSTRAINT third_party_processors_tenant_id_id_key;

ALTER TABLE third_party_processors
  ADD CONSTRAINT third_party_processors_tenant_id_id_key UNIQUE (tenant_id, id);

ALTER TABLE inventory_vendor_versions ADD COLUMN processor_id uuid;

ALTER TABLE inventory_vendor_versions
  ADD CONSTRAINT inventory_vendor_versions_processor_fk
  FOREIGN KEY (tenant_id, processor_id) REFERENCES third_party_processors (tenant_id, id);

COMMENT ON COLUMN inventory_vendor_versions.processor_id IS
  'Optional link to the Third Party Processor Register entry describing this vendor (same tenant, enforced by the composite FK). NULL = not linked.';
