-- Gateway compliance-vault status, as reported by the agent's heartbeat
-- (agent 0.2.1+). Lets Sources & Storage show the vault (configured /
-- ready / where) SEPARATELY from the authorized source folders
-- (data_sources / storage_roots), which are a different concept: the vault
-- is where the Gateway itself keeps registers, documents, exports and
-- backups; it was never reported to DPDP before, so it could not appear.
--
-- Configuration metadata only: a folder path and three flags. No customer
-- value is ever stored here (I1). NULL = this Gateway has not reported
-- (older agent, or not yet). Existing rows are untouched.
--
-- Up-only by convention (node-pg-migrate). Rollback, if ever needed:
--   ALTER TABLE gateway_devices DROP COLUMN vault_status;

ALTER TABLE gateway_devices ADD COLUMN vault_status jsonb;

ALTER TABLE gateway_devices ADD CONSTRAINT gateway_devices_vault_status_shape CHECK (
  vault_status IS NULL OR (
    jsonb_typeof(vault_status) = 'object'
    AND jsonb_typeof(vault_status -> 'configured') = 'boolean'
    AND jsonb_typeof(vault_status -> 'reportedAt') = 'string'
    AND octet_length(vault_status::text) <= 2048
  )
);

COMMENT ON COLUMN gateway_devices.vault_status IS
  'Last compliance-vault report from this Gateway: {configured, ready, location, problem, reportedAt}. '
  'Configuration metadata (a local folder path), never a customer value. NULL = not reported.';
