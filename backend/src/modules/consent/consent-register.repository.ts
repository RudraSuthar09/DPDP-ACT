import { Injectable } from '@nestjs/common';
import { TenantDatabaseService } from '../../database/database.service';

export interface ConsentRegisterSubmissionRow {
  id: string;
  consent_ref_id: string;
  subject_ref: string;
  local_reference: string | null;
  submitted_at: Date;
  capture_channel: string | null;
  language: string | null;
  form_id: string;
  form_name: string;
}

export interface ConsentRegisterAnswerRow {
  submission_id: string;
  consent_purpose_id: string;
  granted: boolean;
  legal_basis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
  notice_version_id: string | null;
  notice_version_number: number | null;
  purpose_label: string;
  field_labels: string[];
}

export interface ConsentRegisterWithdrawalRow {
  subject_ref: string;
  purpose_id: string;
  occurred_at: Date;
  capture_channel: string | null;
  source: string | null;
}

export interface ConsentRegisterFileRow {
  submission_id: string;
  field_label: string;
  filename: string;
  byte_size: number;
  content_type: string | null;
}

/**
 * Read-only view over the consent module's own submission tables for the
 * Consent Register (one row per consent reference x purpose). Metadata only:
 * these tables hold no field value — the values live in the local vault.
 * Tenant-scoped by RLS like every query here.
 */
@Injectable()
export class ConsentRegisterRepository {
  constructor(private readonly db: TenantDatabaseService) {}

  /** Sequential queries on one client: never Promise.all on a shared client. */
  load(consentRefId: string | null): Promise<{
    submissions: ConsentRegisterSubmissionRow[];
    answers: ConsentRegisterAnswerRow[];
    withdrawals: ConsentRegisterWithdrawalRow[];
    files: ConsentRegisterFileRow[];
  }> {
    return this.db.withTenant(async (client) => {
      const { rows: submissions } = await client.query<ConsentRegisterSubmissionRow>(
        `SELECT s.id, s.consent_ref_id, s.subject_ref, s.local_reference, s.submitted_at,
                s.capture_channel, s.language, s.form_id, f.name AS form_name
           FROM consent_form_submissions s
           JOIN consent_forms f ON f.id = s.form_id
          WHERE s.consent_ref_id IS NOT NULL
            AND ($1::text IS NULL OR s.consent_ref_id = $1)
          ORDER BY s.submitted_at DESC, s.consent_ref_id
          LIMIT 5000`,
        [consentRefId],
      );
      if (submissions.length === 0) return { submissions, answers: [], withdrawals: [], files: [] };
      const ids = submissions.map((s) => s.id);

      const { rows: answers } = await client.query<ConsentRegisterAnswerRow>(
        `SELECT a.submission_id, a.consent_purpose_id, a.granted, a.legal_basis,
                a.notice_version_id, nv.version_number AS notice_version_number,
                COALESCE(fr.label, cpv.purpose_name, 'Purpose') AS purpose_label,
                COALESCE(fields.labels, ARRAY[]::text[]) AS field_labels
           FROM consent_form_submission_answers a
           JOIN consent_form_submissions s ON s.id = a.submission_id
           LEFT JOIN consent_notice_versions nv ON nv.id = a.notice_version_id
           LEFT JOIN LATERAL (
             SELECT purpose_name FROM consent_purpose_versions
              WHERE purpose_id = a.consent_purpose_id ORDER BY version_number DESC LIMIT 1
           ) cpv ON true
           LEFT JOIN LATERAL (
             SELECT id, label FROM consent_form_rows
              WHERE form_id = s.form_id AND consent_purpose_id = a.consent_purpose_id
              ORDER BY created_at DESC LIMIT 1
           ) fr ON true
           LEFT JOIN LATERAL (
             SELECT array_agg(cf.label ORDER BY cf.display_order, cf.label) AS labels
               FROM consent_form_customer_fields cf
              WHERE cf.form_id = s.form_id AND cf.status = 'active'
                AND (cf.purpose_row_id IS NULL OR cf.purpose_row_id = fr.id)
           ) fields ON true
          WHERE a.submission_id = ANY($1::uuid[])
          ORDER BY purpose_label`,
        [ids],
      );

      const subjects = [...new Set(submissions.map((s) => s.subject_ref))];
      const { rows: withdrawals } = await client.query<ConsentRegisterWithdrawalRow>(
        `SELECT DISTINCT ON (subject_ref, purpose_id)
                subject_ref, purpose_id, occurred_at, capture_channel, source
           FROM consent_events
          WHERE subject_ref = ANY($1::text[]) AND status = 'WITHDRAWN'
          ORDER BY subject_ref, purpose_id, occurred_at DESC`,
        [subjects],
      );

      const { rows: files } = await client.query<ConsentRegisterFileRow>(
        `SELECT submission_id, field_label, filename, byte_size, content_type
           FROM consent_form_submission_files
          WHERE submission_id = ANY($1::uuid[])
          ORDER BY created_at`,
        [ids],
      );
      return { submissions, answers, withdrawals, files };
    });
  }
}
