-- Purpose-based consent forms for small Indian businesses (hotels, CAs), aligned
-- with DPDP Act 2023 §5/§6 and the DPDP Rules 2025 (Phase 1 of the vault work).
--
-- 1. Every form PURPOSE (consent_form_rows) declares its legal basis:
--      CONSENT               — an opt-in toggle, unchecked by default
--      STATUTORY_OR_SERVICE  — information needed to provide the service or
--                              required by law (hotel check-in register, a CA's
--                              ITR/GST records); shown as required, no toggle,
--                              and NO consent event is written for it.
--    plus a stable purpose_key (the vault folder name, e.g. stay_billing) and,
--    for statutory purposes, the hold reason and retention period that stop a
--    withdrawal or erasure from falsely marking those records erased.
-- 2. Form FIELDS belong to a purpose (purpose_row_id), so the Gateway can route
--    each value/upload into 03_purpose_records/<purpose_key>/ in the vault.
-- 3. Every submission gets a system-generated, non-personal consent_ref_id
--    (e.g. CR-7K3M9QXA) — the primary identifier for receipts, lookups and
--    requests — plus how it was captured (capture_channel), the notice language
--    shown, and an optional local business reference (hotel folio / CA client
--    code). The pseudonymous subject_key is the existing subject_ref HMAC.
-- 4. Every consent EVENT is stamped with language, capture_channel and
--    consent_ref_id. Columns are nullable: events written before this
--    migration carry no value and are never rewritten (I4). app.consent_append
--    is replaced (not overloaded) so there is still exactly one write path (R3).
--
-- Additive only: no existing column is dropped or rewritten.

-- Up Migration

-- --- 1. purposes -------------------------------------------------------------
ALTER TABLE consent_form_rows
  ADD COLUMN legal_basis text NOT NULL DEFAULT 'CONSENT'
    CHECK (legal_basis IN ('CONSENT', 'STATUTORY_OR_SERVICE')),
  ADD COLUMN purpose_key text
    CHECK (purpose_key IS NULL OR purpose_key ~ '^[a-z0-9][a-z0-9_]{1,39}$'),
  ADD COLUMN statutory_hold_reason text,
  ADD COLUMN retention_months integer CHECK (retention_months IS NULL OR retention_months > 0);

COMMENT ON COLUMN consent_form_rows.legal_basis IS
  'CONSENT = opt-in toggle (unchecked by default, a consent event per grant). '
  'STATUTORY_OR_SERVICE = required for the service or by law; no toggle and no '
  'consent event; records are held, not erased, on withdrawal/erasure.';
COMMENT ON COLUMN consent_form_rows.purpose_key IS
  'Vault folder for this purpose: 03_purpose_records/<purpose_key>/. Lowercase '
  'letters, digits, underscore. Unique among a form''s active purposes.';
COMMENT ON COLUMN consent_form_rows.statutory_hold_reason IS
  'Why records of this purpose are kept after withdrawal/erasure (e.g. "Income '
  'Tax Act s.44AA — books of account"). Required to go live for a statutory purpose.';

CREATE UNIQUE INDEX consent_form_rows_purpose_key_uq
  ON consent_form_rows (tenant_id, form_id, purpose_key)
  WHERE status = 'active' AND purpose_key IS NOT NULL;

-- --- 2. fields belong to a purpose ------------------------------------------
ALTER TABLE consent_form_customer_fields
  ADD COLUMN purpose_row_id uuid REFERENCES consent_form_rows (id);

COMMENT ON COLUMN consent_form_customer_fields.purpose_row_id IS
  'The form purpose this field is collected for. Its value/upload is written '
  'into that purpose''s vault folder. is_identifier / is_customer_name are no '
  'longer used: identity comes from the fixed contact input (subject_key) and '
  'the system consent_ref_id.';

-- --- 3. submissions ---------------------------------------------------------
ALTER TABLE consent_form_submissions
  ADD COLUMN consent_ref_id text,
  ADD COLUMN capture_channel text
    CHECK (capture_channel IS NULL OR capture_channel IN
      ('WEB_LINK', 'QR_DESK', 'CA_ONBOARDING', 'WEB_WIDGET')),
  ADD COLUMN language text,
  ADD COLUMN local_reference text CHECK (local_reference IS NULL OR length(local_reference) <= 100);

CREATE UNIQUE INDEX consent_form_submissions_ref_uq
  ON consent_form_submissions (tenant_id, consent_ref_id)
  WHERE consent_ref_id IS NOT NULL;
-- (Lookup by subject_key uses the existing consent_form_submissions_subject_idx.)
CREATE INDEX consent_form_submissions_local_ref_idx
  ON consent_form_submissions (tenant_id, local_reference)
  WHERE local_reference IS NOT NULL;

COMMENT ON COLUMN consent_form_submissions.consent_ref_id IS
  'System-generated, non-personal reference (CR-XXXXXXXX). Primary identifier '
  'for receipts, vault records and lookups. Never derived from personal data.';

ALTER TABLE consent_form_submission_answers
  ADD COLUMN legal_basis text NOT NULL DEFAULT 'CONSENT'
    CHECK (legal_basis IN ('CONSENT', 'STATUTORY_OR_SERVICE'));

COMMENT ON COLUMN consent_form_submission_answers.legal_basis IS
  'STATUTORY_OR_SERVICE answers record that the purpose applied (granted is '
  'false and consent_event_id NULL: it was not a consent).';

-- --- 4. consent events --------------------------------------------------------
ALTER TABLE consent_events
  ADD COLUMN language text,
  ADD COLUMN capture_channel text
    CHECK (capture_channel IS NULL OR capture_channel IN
      ('WEB_LINK', 'QR_DESK', 'CA_ONBOARDING', 'WEB_WIDGET', 'API', 'PORTAL')),
  ADD COLUMN consent_ref_id text;

COMMENT ON COLUMN consent_events.language IS
  'Language the notice was shown in (en or an Eighth Schedule code). NULL for events before 1737005800000.';
COMMENT ON COLUMN consent_events.capture_channel IS
  'How consent was captured (WEB_LINK, QR_DESK, CA_ONBOARDING, WEB_WIDGET, API, PORTAL). NULL for older events.';

DROP FUNCTION IF EXISTS app.consent_append(text, uuid, text, uuid, timestamptz, text, text, text, text);

CREATE FUNCTION app.consent_append(
  p_subject_ref          text,
  p_purpose_id           uuid,
  p_status               text,
  p_notice_version_id    uuid,
  p_occurred_at          timestamptz,
  p_source               text,
  p_evidence_hash        text,
  p_evidence_hash_origin text,
  p_idempotency_key      text,
  p_language             text,
  p_capture_channel      text,
  p_consent_ref_id       text
) RETURNS TABLE (event_id uuid, event_recorded_at timestamptz, deduplicated boolean)
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, app, public
AS $fn$
DECLARE
  v_tenant   uuid := app.current_tenant();
  v_id       uuid;
  v_recorded timestamptz;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'consent_append requires a tenant in scope (Seam S1/S2). Every event belongs to one stream.'
      USING ERRCODE = 'null_value_not_allowed';
  END IF;

  IF p_occurred_at > now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'occurred_at (%) is more than 5 minutes in the future. Consent cannot be given before it happens.', p_occurred_at
      USING ERRCODE = 'invalid_datetime_format';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM consent_notice_versions nv
     WHERE nv.id = p_notice_version_id
       AND nv.tenant_id = v_tenant
       AND nv.purpose_id = p_purpose_id
  ) THEN
    RAISE EXCEPTION 'notice_version_id % is not a notice version of purpose % in this tenant.', p_notice_version_id, p_purpose_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  INSERT INTO consent_events (
    tenant_id, subject_ref, purpose_id, status, notice_version_id,
    occurred_at, recorded_at, source, evidence_hash, evidence_hash_origin, idempotency_key,
    language, capture_channel, consent_ref_id
  ) VALUES (
    v_tenant, p_subject_ref, p_purpose_id, p_status, p_notice_version_id,
    p_occurred_at, now(), p_source, p_evidence_hash, p_evidence_hash_origin, p_idempotency_key,
    p_language, p_capture_channel, p_consent_ref_id
  )
  ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
  RETURNING id, recorded_at INTO v_id, v_recorded;

  IF v_id IS NOT NULL THEN
    RETURN QUERY SELECT v_id, v_recorded, false;
  ELSE
    RETURN QUERY
      SELECT e.id, e.recorded_at, true
      FROM consent_events e
      WHERE e.tenant_id = v_tenant AND e.idempotency_key = p_idempotency_key;
  END IF;
END
$fn$;

COMMENT ON FUNCTION app.consent_append IS
  'The single INSERT path into consent_events (R3, Seam S2). Takes no tenant_id '
  '(uses app.current_tenant()); validates valid-time and that the notice version '
  'belongs to the purpose; idempotent on (tenant, idempotency_key). Stamps '
  'language, capture_channel and consent_ref_id (1737005800000). Called by '
  'exactly one file: the PostgresEventSink.';

REVOKE ALL ON FUNCTION app.consent_append(text, uuid, text, uuid, timestamptz, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.consent_append(text, uuid, text, uuid, timestamptz, text, text, text, text, text, text, text) TO dpdp_app;

-- Down Migration

DROP FUNCTION IF EXISTS app.consent_append(text, uuid, text, uuid, timestamptz, text, text, text, text, text, text, text);
-- (Re-running 1737001400000's definition restores the 9-argument function.)
ALTER TABLE consent_events DROP COLUMN IF EXISTS consent_ref_id;
ALTER TABLE consent_events DROP COLUMN IF EXISTS capture_channel;
ALTER TABLE consent_events DROP COLUMN IF EXISTS language;
ALTER TABLE consent_form_submission_answers DROP COLUMN IF EXISTS legal_basis;
DROP INDEX IF EXISTS consent_form_submissions_local_ref_idx;
DROP INDEX IF EXISTS consent_form_submissions_ref_uq;
ALTER TABLE consent_form_submissions DROP COLUMN IF EXISTS local_reference;
ALTER TABLE consent_form_submissions DROP COLUMN IF EXISTS language;
ALTER TABLE consent_form_submissions DROP COLUMN IF EXISTS capture_channel;
ALTER TABLE consent_form_submissions DROP COLUMN IF EXISTS consent_ref_id;
ALTER TABLE consent_form_customer_fields DROP COLUMN IF EXISTS purpose_row_id;
DROP INDEX IF EXISTS consent_form_rows_purpose_key_uq;
ALTER TABLE consent_form_rows DROP COLUMN IF EXISTS retention_months;
ALTER TABLE consent_form_rows DROP COLUMN IF EXISTS statutory_hold_reason;
ALTER TABLE consent_form_rows DROP COLUMN IF EXISTS purpose_key;
ALTER TABLE consent_form_rows DROP COLUMN IF EXISTS legal_basis;
