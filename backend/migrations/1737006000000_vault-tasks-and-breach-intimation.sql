-- Up Migration
-- ===========================================================================
-- Phase 3 (hotel/CA vault programme).
--
-- 1. vault_tasks — the Gateway's withdrawal & erasure work queue.
--    When consent is withdrawn (one CONSENT purpose) or an erasure request is
--    resolved to a person (all purposes), a task is queued for the business's
--    own Gateway, which acts on the local vault: CONSENT purpose records are
--    erased; STATUTORY_OR_SERVICE records are flagged and HELD until their
--    retention date. The Gateway reports back counts, a hold reason and a
--    retain-until date — never a personal value.
--
--    Holds pseudonymous ids only (subject_ref is the per-tenant HMAC), so,
--    unlike the submission delivery queue, it is NOT an I1/R6 carve-out and
--    needs no encryption. ERASURE_REQUESTED lives here and in the vault log;
--    central consent_events keep GRANTED / WITHDRAWN / EXPIRED unchanged.
--
--    status stays PENDING while claimed (claimed_at marks the claim; a claim
--    older than 5 minutes is re-offered), so the only statuses anyone sees are
--    PENDING / COMPLETED / HELD_BY_STATUTORY_LAW.
--
-- 2. Breach: a new gate, initial_intimation (DPDP Rule 7(2): a brief
--    intimation to the Board WITHOUT DELAY), between acknowledge and assess.
--    Its deadline is a versioned policy record like every other gate, seeded
--    at runtime by BreachDeadlineService.ensureSeeded (deadlines are data).
-- ===========================================================================

CREATE TABLE vault_tasks (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL DEFAULT app.current_tenant()
                          REFERENCES organisations (id),
  kind                  text NOT NULL CHECK (kind IN ('WITHDRAWAL', 'ERASURE')),
  subject_ref           text NOT NULL CHECK (subject_ref ~ '^[0-9a-f]{64}$'),
  purpose_id            uuid,
  consent_event_id      uuid,
  request_ticket_id     uuid,
  request_reference     text,
  reason                text,
  status                text NOT NULL DEFAULT 'PENDING'
                          CHECK (status IN ('PENDING', 'COMPLETED', 'HELD_BY_STATUTORY_LAW')),
  hold_reason           text,
  retain_until          date,
  -- Counts only (recordsMatched, purposesErased, purposesHeld, filesRemoved).
  result                jsonb,
  claimed_by_device_id  uuid REFERENCES gateway_devices (id),
  claimed_at            timestamptz,
  attempt_count         integer NOT NULL DEFAULT 0,
  -- A short fixed code from the Gateway (e.g. PERMISSION_DENIED) — never a path.
  last_error            text,
  completed_at          timestamptz,
  created_by            uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (kind <> 'WITHDRAWAL' OR purpose_id IS NOT NULL),
  CHECK (status <> 'HELD_BY_STATUTORY_LAW' OR hold_reason IS NOT NULL)
);
COMMENT ON TABLE vault_tasks IS
  'Withdrawal/erasure work for the tenant''s Gateway vault. PENDING -> COMPLETED | '
  'HELD_BY_STATUTORY_LAW. Pseudonymous ids and counts only — no personal values.';

SELECT app.apply_tenant_rls('public.vault_tasks');

CREATE INDEX vault_tasks_tenant_status_idx ON vault_tasks (tenant_id, status, created_at);
CREATE INDEX vault_tasks_subject_idx ON vault_tasks (tenant_id, subject_ref);
-- One erasure task per rights request, however often the request is touched.
CREATE UNIQUE INDEX vault_tasks_request_unique ON vault_tasks (request_ticket_id)
  WHERE request_ticket_id IS NOT NULL;
-- One withdrawal task per central WITHDRAWN event.
CREATE UNIQUE INDEX vault_tasks_event_unique ON vault_tasks (consent_event_id)
  WHERE consent_event_id IS NOT NULL;

CREATE TRIGGER vault_tasks_touch_updated_at
  BEFORE UPDATE ON vault_tasks
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- Breach: the initial-intimation gate.
ALTER TABLE breach_incidents DROP CONSTRAINT breach_incidents_current_gate_check;
ALTER TABLE breach_incidents ADD CONSTRAINT breach_incidents_current_gate_check
  CHECK (current_gate IN ('acknowledge', 'initial_intimation', 'assess',
                          'notify_data_principals', 'notify_board',
                          'remediate', 'rca', 'closure'));
ALTER TABLE breach_gate_events DROP CONSTRAINT breach_gate_events_gate_check;
ALTER TABLE breach_gate_events ADD CONSTRAINT breach_gate_events_gate_check
  CHECK (gate IN ('acknowledge', 'initial_intimation', 'assess',
                  'notify_data_principals', 'notify_board',
                  'remediate', 'rca', 'closure'));

-- Down Migration

ALTER TABLE breach_gate_events DROP CONSTRAINT breach_gate_events_gate_check;
ALTER TABLE breach_gate_events ADD CONSTRAINT breach_gate_events_gate_check
  CHECK (gate IN ('acknowledge', 'assess', 'notify_data_principals', 'notify_board',
                  'remediate', 'rca', 'closure'));
ALTER TABLE breach_incidents DROP CONSTRAINT breach_incidents_current_gate_check;
ALTER TABLE breach_incidents ADD CONSTRAINT breach_incidents_current_gate_check
  CHECK (current_gate IN ('acknowledge', 'assess', 'notify_data_principals', 'notify_board',
                          'remediate', 'rca', 'closure'));
DROP TABLE IF EXISTS vault_tasks;
