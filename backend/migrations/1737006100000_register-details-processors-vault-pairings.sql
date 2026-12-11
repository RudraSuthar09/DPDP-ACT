-- Up Migration
-- ===========================================================================
-- Six compliance registers aligned with the reference workbook
-- (shared/src/registers.ts).
--
-- 1. register_record_details — the register fields a module does not model
--    (e.g. Breach "Business Unit", DPR "Systems to be Searched"), one
--    append-only VERSION per edit (I4: nothing overwritten; each version
--    carries actor, time, reason; before/after go to the S5 audit chain).
--    The current values of a record are its highest version. Holds register
--    metadata typed by staff — NOT customer data values: personal values
--    (names, customer ids) are 'vault' columns that never reach this table.
--
-- 2. third_party_processors — the identity of a Third Party Processor record
--    (Vendor ID = VND-<vendor_no>, sequential per tenant). Its 22 register
--    fields live in register_record_details (register = 'processors'), so a
--    processor is versioned exactly like every other register's fields.
--    Soft-removed only; no DELETE grant.
--
-- 3. gateway_vault_pairings — single-use, 60-second nonces that let a signed-in
--    user's browser ask the tenant's OWN Gateway for one consent record's
--    submitted values (or the list of customer names). Hash only, never the
--    raw nonce. The values flow browser <-> Gateway; this table only records
--    that the read was authorised (who, which record, when).
-- ===========================================================================

CREATE TABLE register_record_details (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL DEFAULT app.current_tenant() REFERENCES organisations (id),
  register    text NOT NULL
                CHECK (register IN ('consent', 'inventory', 'breach', 'dpr', 'grievance', 'processors')),
  record_id   text NOT NULL CHECK (length(record_id) BETWEEN 1 AND 100),
  version     integer NOT NULL CHECK (version >= 1),
  fields      jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(fields) = 'object'),
  reason      text,
  created_by  uuid REFERENCES users (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, register, record_id, version)
);
COMMENT ON TABLE register_record_details IS
  'Append-only versions of the register fields a module does not model itself '
  '(shared/src/registers.ts, source = manual). Highest version = current. '
  'Register metadata only; personal values stay in the local vault.';

SELECT app.apply_tenant_rls('public.register_record_details');
REVOKE UPDATE ON register_record_details FROM dpdp_app;
CREATE INDEX register_record_details_lookup_idx
  ON register_record_details (tenant_id, register, record_id, version DESC);

CREATE TABLE third_party_processors (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL DEFAULT app.current_tenant() REFERENCES organisations (id),
  vendor_no       integer NOT NULL CHECK (vendor_no >= 1),
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  removed_reason  text,
  removed_at      timestamptz,
  removed_by      uuid REFERENCES users (id),
  created_by      uuid REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, vendor_no),
  CHECK (status <> 'removed' OR removed_at IS NOT NULL)
);
COMMENT ON TABLE third_party_processors IS
  'Third Party Processor Register identities (Vendor ID = VND-<vendor_no>). '
  'Fields are versioned in register_record_details (register = processors).';

SELECT app.apply_tenant_rls('public.third_party_processors');

CREATE TRIGGER third_party_processors_touch_updated_at
  BEFORE UPDATE ON third_party_processors
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

CREATE TABLE gateway_vault_pairings (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL DEFAULT app.current_tenant() REFERENCES organisations (id),
  user_id          uuid NOT NULL REFERENCES users (id),
  device_id        uuid NOT NULL REFERENCES gateway_devices (id),
  scope            text NOT NULL CHECK (scope IN ('record', 'names')),
  consent_ref_id   text CHECK (consent_ref_id IS NULL OR consent_ref_id ~ '^CR-[A-Z0-9]{8}$'),
  nonce_hash       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  consumed_at      timestamptz,
  CHECK (scope <> 'record' OR consent_ref_id IS NOT NULL)
);
COMMENT ON TABLE gateway_vault_pairings IS
  'Single-use nonces authorising one browser read of the local vault through the '
  'tenant''s own Gateway. Hash only. No personal value is ever stored here.';

SELECT app.apply_tenant_rls('public.gateway_vault_pairings');
CREATE UNIQUE INDEX gateway_vault_pairings_nonce_uq ON gateway_vault_pairings (nonce_hash);

-- Same tenant-binding guard as gateway_storage_pairings: an FK check does not
-- apply RLS, so without it a pairing could reference another tenant's device.
CREATE OR REPLACE FUNCTION app.check_gateway_vault_pairing_tenant() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM gateway_devices WHERE id = NEW.device_id AND tenant_id = NEW.tenant_id) THEN
    RAISE EXCEPTION 'device_id % does not belong to this tenant', NEW.device_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER gateway_vault_pairings_check_tenant
  BEFORE INSERT OR UPDATE OF device_id ON gateway_vault_pairings
  FOR EACH ROW EXECUTE FUNCTION app.check_gateway_vault_pairing_tenant();

-- Down Migration

DROP TABLE IF EXISTS gateway_vault_pairings;
DROP FUNCTION IF EXISTS app.check_gateway_vault_pairing_tenant();
DROP TABLE IF EXISTS third_party_processors;
DROP TABLE IF EXISTS register_record_details;
