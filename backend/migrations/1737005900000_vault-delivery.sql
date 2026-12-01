-- Local compliance vault delivery (Phase 2 of the hotel/CA vault work).
--
-- A form submission is relayed to the business's own DPDP Gateway, which
-- writes it into the ONE configured vault folder (01_consent_records,
-- 02_notices, 03_purpose_records/<purpose>/<consent_ref_id>/ …). The relay
-- reuses the existing encrypted offline queue: the payload is encrypted at
-- rest, offered only to the tenant's enrolled Gateway that reports a vault,
-- and nulled the moment the Gateway confirms the write (the documented
-- I1/R6 carve-out in CLAUDE.md — not a new exception).
--
-- payload_format says which writer a row is for, without decrypting it:
--   'central' — the previous per-customer folder layout (being retired)
--   'vault'   — the vault record (@dpdp/shared VaultSubmissionRecord)

-- Up Migration

ALTER TABLE consent_form_submission_deliveries
  ADD COLUMN payload_format text NOT NULL DEFAULT 'central'
    CHECK (payload_format IN ('central', 'vault'));

COMMENT ON COLUMN consent_form_submission_deliveries.payload_format IS
  '''vault'' = a VaultSubmissionRecord for the Gateway''s local vault; '
  '''central'' = the retired per-customer folder payload.';

-- Down Migration

ALTER TABLE consent_form_submission_deliveries DROP COLUMN IF EXISTS payload_format;
