import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { TenantDatabaseService } from '../../database/database.service';

export interface ConsentFormRow {
  id: string;
  status: 'draft' | 'published' | 'archived';
  slug: string | null;
  name: string;
  description: string | null;
  /** Phase 3 (Consent Form Builder Unification): client-authored Notice/Terms
   *  text, shown once above the form. NULL until the client adds one. */
  notice_text: string | null;
  is_active: boolean;
  /** Central DPDP Storage simplification: months to retain this template's
   *  consent data in the client's local storage. Configuration only. */
  retention_months: number | null;
  /** The authorized writable location this form's submissions spreadsheet is
   *  saved into, or null for dashboard download only. */
  export_storage_root_id: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

/** A form's plain field: label + type + required, nothing else. The client's
 *  submitted VALUE never lands in this table — see the field-simplification
 *  migration header. */
export interface CustomerFieldRow {
  id: string;
  form_id: string;
  label: string;
  field_type: string;
  required: boolean;
  is_identifier: boolean;
  is_customer_name: boolean;
  display_order: number;
  status: 'active' | 'removed';
  /** Client-authored instructions for the respondent, or null. */
  description: string | null;
  /** Upload fields only — see the file-fields migration header. */
  allowed_file_kinds: string | null;
  max_file_bytes: number | null;
  /** The form purpose this field is collected for (1737005800000). */
  purpose_row_id: string | null;
}

export interface SubmissionFileRow {
  id: string;
  submission_id: string;
  field_id: string;
  field_label: string;
  filename: string;
  byte_size: number;
  content_type: string;
  storage_root_id: string | null;
  created_at: Date;
}

export interface FormRow {
  id: string;
  form_id: string;
  consent_purpose_id: string;
  notice_version_id: string;
  label: string;
  notice_text: string;
  inventory_entry_id: string | null;
  inventory_entry_category: string | null;
  active: boolean;
  display_order: number;
  status: 'active' | 'removed';
  /** CONSENT (opt-in toggle) or STATUTORY_OR_SERVICE (required, no toggle). */
  legal_basis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
  /** Purpose key: prefixes its documents in the vault customer folder. */
  purpose_key: string | null;
  statutory_hold_reason: string | null;
  retention_months: number | null;
}

export interface FormSubmissionRow {
  id: string;
  form_id: string;
  subject_ref: string;
  channel: 'widget' | 'link';
  submitted_at: Date;
  /** System reference CR-XXXXXXXX (1737005800000); NULL for older submissions. */
  consent_ref_id: string | null;
  capture_channel: string | null;
  language: string | null;
  local_reference: string | null;
  /** Central DPDP Storage simplification: when this submission's consent
   *  record was last written into the client's local storage. NULL = pending
   *  sync. */
  local_synced_at: Date | null;
}

export interface FormSubmissionAnswerRow {
  id: string;
  submission_id: string;
  consent_purpose_id: string;
  consent_purpose_name: string | null;
  granted: boolean;
  consent_event_id: string | null;
  legal_basis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
}

export interface SubjectAnswerRow {
  submission_id: string;
  consent_purpose_id: string;
  consent_purpose_name: string | null;
  granted: boolean;
  legal_basis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
  purpose_key: string | null;
  retention_months: number | null;
  statutory_hold_reason: string | null;
}

export type SubjectSubmissionRow = FormSubmissionRow & {
  form_name: string;
  answers: SubjectAnswerRow[];
  files: SubmissionFileRow[];
};

/**
 * The new-UX consent forms store: a form (`consent_forms`) plus its mutable flat
 * list of consent rows (`consent_form_rows`). See 1737002800000. Nothing here
 * writes consent_events — that stays ConsentService.recordConsent()'s job (R3);
 * this only records the form/rows and the submission bookkeeping.
 */
@Injectable()
export class ConsentFormsRepository {
  constructor(private readonly db: TenantDatabaseService) {}

  createForm(input: {
    name: string;
    description: string | null;
    retentionMonths: number | null;
    createdBy: string | null;
  }): Promise<ConsentFormRow> {
    return this.db.withTenant(async (client) => {
      // Mint the hosted-link slug at creation so a per-form share link exists as
      // soon as the form has active rows (the slug is an identifier, not a
      // credential — same as the portal slug). status stays 'published' so the
      // hosted-link directory/route treat it as servable; is_active is the live
      // switch that actually gates public visibility.
      const { rows } = await client.query<ConsentFormRow>(
        `INSERT INTO consent_forms (name, description, retention_months, created_by, status, slug)
         VALUES ($1, $2, $3, $4, 'published', app.mint_form_slug($1, gen_random_uuid()))
         RETURNING *`,
        [input.name, input.description, input.retentionMonths, input.createdBy],
      );
      return rows[0]!;
    });
  }

  getForm(formId: string): Promise<ConsentFormRow | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<ConsentFormRow>(
        'SELECT * FROM consent_forms WHERE id = $1',
        [formId],
      );
      return rows[0] ?? null;
    });
  }

  updateForm(
    formId: string,
    input: {
      name: string;
      description: string | null;
      noticeText: string | null;
      retentionMonths: number | null;
    },
  ): Promise<ConsentFormRow | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<ConsentFormRow>(
        `UPDATE consent_forms SET name = $2, description = $3, notice_text = $4, retention_months = $5, updated_at = now() WHERE id = $1 RETURNING *`,
        [formId, input.name, input.description, input.noticeText, input.retentionMonths],
      );
      return rows[0] ?? null;
    });
  }

  setFormActive(formId: string, isActive: boolean): Promise<ConsentFormRow | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<ConsentFormRow>(
        `UPDATE consent_forms SET is_active = $2, updated_at = now() WHERE id = $1 RETURNING *`,
        [formId, isActive],
      );
      return rows[0] ?? null;
    });
  }

  listForms(): Promise<
    Array<
      ConsentFormRow & { row_count: number; active_row_count: number; submission_count: number }
    >
  > {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query(
        `SELECT f.*,
                (SELECT count(*)::int FROM consent_form_rows r WHERE r.form_id = f.id AND r.status = 'active') AS row_count,
                (SELECT count(*)::int FROM consent_form_rows r WHERE r.form_id = f.id AND r.status = 'active' AND r.active) AS active_row_count,
                (SELECT count(*)::int FROM consent_form_submissions s WHERE s.form_id = f.id) AS submission_count
           FROM consent_forms f
          ORDER BY f.updated_at DESC`,
      );
      return rows as Array<
        ConsentFormRow & { row_count: number; active_row_count: number; submission_count: number }
      >;
    });
  }

  listRows(formId: string, activeOnly: boolean): Promise<FormRow[]> {
    return this.db.withTenant(async (client) => this.listRowsInClient(client, formId, activeOnly));
  }

  private async listRowsInClient(
    client: PoolClient,
    formId: string,
    activeOnly: boolean,
  ): Promise<FormRow[]> {
    const { rows } = await client.query<FormRow>(
      `SELECT r.id, r.form_id, r.consent_purpose_id, r.notice_version_id, r.label, r.notice_text,
              r.inventory_entry_id, r.active, r.display_order, r.status,
              r.legal_basis, r.purpose_key, r.statutory_hold_reason, r.retention_months,
              ev.category AS inventory_entry_category
         FROM consent_form_rows r
         LEFT JOIN LATERAL (
           SELECT category FROM inventory_register_entry_versions
            WHERE entry_id = r.inventory_entry_id ORDER BY version_number DESC LIMIT 1
         ) ev ON true
        WHERE r.form_id = $1 AND r.status = 'active'
          ${activeOnly ? 'AND r.active = true' : ''}
        ORDER BY r.display_order, r.label`,
      [formId],
    );
    return rows;
  }

  nextDisplayOrder(formId: string): Promise<number> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<{ next: number }>(
        `SELECT COALESCE(MAX(display_order), -1) + 1 AS next FROM consent_form_rows WHERE form_id = $1 AND status = 'active'`,
        [formId],
      );
      return rows[0]!.next;
    });
  }

  // --- Form fields — a simple, Google-Forms-like field list -------------------

  listCustomerFields(formId: string): Promise<CustomerFieldRow[]> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<CustomerFieldRow>(
        `SELECT id, form_id, label, field_type, required, is_identifier, is_customer_name, display_order, status, description, allowed_file_kinds, max_file_bytes, purpose_row_id
           FROM consent_form_customer_fields
          WHERE form_id = $1 AND status = 'active'
          ORDER BY display_order, label`,
        [formId],
      );
      return rows;
    });
  }

  nextCustomerFieldDisplayOrder(formId: string): Promise<number> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<{ next: number }>(
        `SELECT COALESCE(MAX(display_order), -1) + 1 AS next FROM consent_form_customer_fields WHERE form_id = $1 AND status = 'active'`,
        [formId],
      );
      return rows[0]!.next;
    });
  }

  addCustomerField(input: {
    formId: string;
    label: string;
    fieldType: string;
    required: boolean;
    purposeRowId: string | null;
    displayOrder: number;
    description: string | null;
    allowedFileKinds: string | null;
    maxFileBytes: number | null;
  }): Promise<CustomerFieldRow> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<CustomerFieldRow>(
        `INSERT INTO consent_form_customer_fields
           (form_id, label, field_type, required, is_identifier, is_customer_name, display_order,
            description, allowed_file_kinds, max_file_bytes, purpose_row_id)
         VALUES ($1, $2, $3, $4, false, false, $5, $6, $7, $8, $9)
         RETURNING id, form_id, label, field_type, required, is_identifier, is_customer_name, display_order, status, description, allowed_file_kinds, max_file_bytes, purpose_row_id`,
        [
          input.formId,
          input.label,
          input.fieldType,
          input.required,
          input.displayOrder,
          input.description,
          input.allowedFileKinds,
          input.maxFileBytes,
          input.purposeRowId,
        ],
      );
      return rows[0]!;
    });
  }

  updateCustomerField(
    fieldId: string,
    input: {
      label: string;
      fieldType: string;
      required: boolean;
      purposeRowId: string | null;
      description: string | null;
      allowedFileKinds: string | null;
      maxFileBytes: number | null;
    },
  ): Promise<CustomerFieldRow | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<CustomerFieldRow>(
        `UPDATE consent_form_customer_fields
            SET label = $2, field_type = $3, required = $4, is_identifier = false, is_customer_name = false,
                purpose_row_id = $5, description = $6, allowed_file_kinds = $7, max_file_bytes = $8, updated_at = now()
          WHERE id = $1 AND status = 'active'
          RETURNING id, form_id, label, field_type, required, is_identifier, is_customer_name, display_order, status, description, allowed_file_kinds, max_file_bytes, purpose_row_id`,
        [
          fieldId,
          input.label,
          input.fieldType,
          input.required,
          input.purposeRowId,
          input.description,
          input.allowedFileKinds,
          input.maxFileBytes,
        ],
      );
      return rows[0] ?? null;
    });
  }

  /** Soft-removed (I4-consistent) — never a hard delete. */
  removeCustomerField(fieldId: string): Promise<boolean> {
    return this.db.withTenant(async (client) => {
      const { rowCount } = await client.query(
        `UPDATE consent_form_customer_fields SET status = 'removed', updated_at = now() WHERE id = $1 AND status = 'active'`,
        [fieldId],
      );
      return (rowCount ?? 0) > 0;
    });
  }

  addRow(input: {
    formId: string;
    consentPurposeId: string;
    noticeVersionId: string;
    label: string;
    noticeText: string;
    inventoryEntryId: string | null;
    displayOrder: number;
    legalBasis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
    purposeKey: string;
    statutoryHoldReason: string | null;
    retentionMonths: number | null;
  }): Promise<FormRow> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO consent_form_rows
           (form_id, consent_purpose_id, notice_version_id, label, notice_text, inventory_entry_id, display_order,
            legal_basis, purpose_key, statutory_hold_reason, retention_months)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [
          input.formId,
          input.consentPurposeId,
          input.noticeVersionId,
          input.label,
          input.noticeText,
          input.inventoryEntryId,
          input.displayOrder,
          input.legalBasis,
          input.purposeKey,
          input.statutoryHoldReason,
          input.retentionMonths,
        ],
      );
      const [row] = await this.oneRow(client, rows[0]!.id);
      return row!;
    });
  }

  updateRow(
    rowId: string,
    input: {
      label: string;
      noticeText: string;
      noticeVersionId: string;
      inventoryEntryId: string | null;
      legalBasis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
      purposeKey: string;
      statutoryHoldReason: string | null;
      retentionMonths: number | null;
    },
  ): Promise<FormRow | null> {
    return this.db.withTenant(async (client) => {
      const { rowCount } = await client.query(
        `UPDATE consent_form_rows
            SET label = $2, notice_text = $3, notice_version_id = $4, inventory_entry_id = $5,
                legal_basis = $6, purpose_key = $7, statutory_hold_reason = $8, retention_months = $9, updated_at = now()
          WHERE id = $1 AND status = 'active'`,
        [
          rowId,
          input.label,
          input.noticeText,
          input.noticeVersionId,
          input.inventoryEntryId,
          input.legalBasis,
          input.purposeKey,
          input.statutoryHoldReason,
          input.retentionMonths,
        ],
      );
      if (!rowCount) return null;
      const [row] = await this.oneRow(client, rowId);
      return row ?? null;
    });
  }

  setRowActive(rowId: string, active: boolean): Promise<FormRow | null> {
    return this.db.withTenant(async (client) => {
      const { rowCount } = await client.query(
        `UPDATE consent_form_rows SET active = $2, updated_at = now() WHERE id = $1 AND status = 'active'`,
        [rowId, active],
      );
      if (!rowCount) return null;
      const [row] = await this.oneRow(client, rowId);
      return row ?? null;
    });
  }

  removeRow(rowId: string): Promise<boolean> {
    return this.db.withTenant(async (client) => {
      const { rowCount } = await client.query(
        `UPDATE consent_form_rows SET status = 'removed', active = false, updated_at = now()
          WHERE id = $1 AND status = 'active'`,
        [rowId],
      );
      return (rowCount ?? 0) > 0;
    });
  }

  private async oneRow(client: PoolClient, rowId: string): Promise<FormRow[]> {
    const { rows } = await client.query<FormRow>(
      `SELECT r.id, r.form_id, r.consent_purpose_id, r.notice_version_id, r.label, r.notice_text,
              r.inventory_entry_id, r.active, r.display_order, r.status,
              r.legal_basis, r.purpose_key, r.statutory_hold_reason, r.retention_months,
              ev.category AS inventory_entry_category
         FROM consent_form_rows r
         LEFT JOIN LATERAL (
           SELECT category FROM inventory_register_entry_versions
            WHERE entry_id = r.inventory_entry_id ORDER BY version_number DESC LIMIT 1
         ) ev ON true
        WHERE r.id = $1`,
      [rowId],
    );
    return rows;
  }

  /** Every live form (is_active) with its active rows — the tenant-wide embed's
   *  one read. */
  activeFormsWithRows(): Promise<Array<{ form: ConsentFormRow; rows: FormRow[] }>> {
    return this.db.withTenant(async (client) => {
      const { rows: forms } = await client.query<ConsentFormRow>(
        `SELECT * FROM consent_forms WHERE is_active = true ORDER BY created_at`,
      );
      const out: Array<{ form: ConsentFormRow; rows: FormRow[] }> = [];
      for (const form of forms) {
        const formRows = await this.listRowsInClient(client, form.id, true);
        if (formRows.length > 0) out.push({ form, rows: formRows });
      }
      return out;
    });
  }

  createSubmission(input: {
    formId: string;
    subjectRef: string;
    channel: 'widget' | 'link';
    consentRefId: string;
    captureChannel: string;
    language: string;
    localReference: string | null;
    answers: Array<{
      consentPurposeId: string;
      granted: boolean;
      consentEventId: string | null;
      noticeVersionId: string;
      legalBasis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
    }>;
  }): Promise<FormSubmissionRow> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<FormSubmissionRow>(
        `INSERT INTO consent_form_submissions
           (form_id, subject_ref, channel, consent_ref_id, capture_channel, language, local_reference)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          input.formId,
          input.subjectRef,
          input.channel,
          input.consentRefId,
          input.captureChannel,
          input.language,
          input.localReference,
        ],
      );
      const submission = rows[0]!;
      for (const a of input.answers) {
        await client.query(
          `INSERT INTO consent_form_submission_answers
             (submission_id, consent_purpose_id, granted, consent_event_id, notice_version_id, legal_basis)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            submission.id,
            a.consentPurposeId,
            a.granted,
            a.consentEventId,
            a.noticeVersionId,
            a.legalBasis,
          ],
        );
      }
      return submission;
    });
  }

  listSubmissions(
    formId: string,
  ): Promise<Array<FormSubmissionRow & { answers: FormSubmissionAnswerRow[] }>> {
    return this.db.withTenant(async (client) => {
      const { rows: submissions } = await client.query<FormSubmissionRow>(
        `SELECT * FROM consent_form_submissions WHERE form_id = $1 ORDER BY submitted_at DESC`,
        [formId],
      );
      if (submissions.length === 0) return [];
      const { rows: answers } = await client.query<FormSubmissionAnswerRow>(
        `SELECT a.id, a.submission_id, a.consent_purpose_id, a.granted, a.consent_event_id, a.legal_basis,
                cpv.purpose_name AS consent_purpose_name
           FROM consent_form_submission_answers a
           LEFT JOIN LATERAL (
             SELECT purpose_name FROM consent_purpose_versions
              WHERE purpose_id = a.consent_purpose_id ORDER BY version_number DESC LIMIT 1
           ) cpv ON true
          WHERE a.submission_id = ANY($1::uuid[])`,
        [submissions.map((s) => s.id)],
      );
      const byId = new Map<string, FormSubmissionAnswerRow[]>();
      for (const a of answers) {
        const list = byId.get(a.submission_id) ?? [];
        list.push(a);
        byId.set(a.submission_id, list);
      }
      return submissions.map((s) => ({ ...s, answers: byId.get(s.id) ?? [] }));
    });
  }

  /** Every currently-active form's id — the worker-side sync sweep's outer
   *  loop (it has no HTTP request to key off; it just needs "every template
   *  this tenant currently has"). */
  listActiveFormIds(): Promise<string[]> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM consent_forms WHERE is_active = true`,
      );
      return rows.map((r) => r.id);
    });
  }

  // --- submissions export ---------------------------------------------------

  /**
   * Records that an upload field produced a file. METADATA ONLY — label, the
   * filename THIS SERVER generated, a byte count, the content type proved
   * from the bytes, and the destination. No bytes and no customer path ever
   * reach this table.
   *
   * Idempotent per (submission, field): a retried delivery of the same
   * submission must not double-count a file in the export.
   */
  recordSubmissionFile(input: {
    submissionId: string;
    formId: string;
    fieldId: string;
    fieldLabel: string;
    filename: string;
    byteSize: number;
    contentType: string;
    storageRootId: string | null;
  }): Promise<void> {
    return this.db.withTenant(async (client) => {
      await client.query(
        `INSERT INTO consent_form_submission_files
           (submission_id, form_id, field_id, field_label, filename, byte_size, content_type, storage_root_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (submission_id, field_id) DO NOTHING`,
        [
          input.submissionId,
          input.formId,
          input.fieldId,
          input.fieldLabel,
          input.filename,
          input.byteSize,
          input.contentType,
          input.storageRootId,
        ],
      );
    });
  }

  /** Every file collected for this form, for the export. Metadata only. */
  listSubmissionFiles(formId: string): Promise<SubmissionFileRow[]> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<SubmissionFileRow>(
        `SELECT id, submission_id, field_id, field_label, filename, byte_size, content_type, storage_root_id, created_at
           FROM consent_form_submission_files
          WHERE form_id = $1
          ORDER BY created_at`,
        [formId],
      );
      return rows;
    });
  }

  /** Is this consent_ref_id already taken in this tenant? (Generation retries on a clash.) */
  consentRefExists(consentRefId: string): Promise<boolean> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query(
        'SELECT 1 FROM consent_form_submissions WHERE consent_ref_id = $1 LIMIT 1',
        [consentRefId],
      );
      return rows.length > 0;
    });
  }

  /** The business name and public portal slug, for the itemised notice. */
  organisationForNotice(): Promise<{ name: string; portal_slug: string | null } | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<{ name: string; portal_slug: string | null }>(
        'SELECT name, portal_slug FROM organisations WHERE id = app.current_tenant()',
      );
      return rows[0] ?? null;
    });
  }

  /**
   * When the form's definition was last changed: the latest edit of the form
   * itself, any of its purpose rows or any of its customer fields (removed
   * ones included — a removal is an edit). Forms are edited in place and have
   * no version number; this timestamp identifies the form a customer saw.
   */
  formLastEditedAt(formId: string): Promise<Date | null> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query<{ at: Date | null }>(
        `SELECT GREATEST(
                  f.updated_at,
                  (SELECT max(r.updated_at) FROM consent_form_rows r WHERE r.form_id = f.id),
                  (SELECT max(c.updated_at) FROM consent_form_customer_fields c WHERE c.form_id = f.id)
                ) AS at
           FROM consent_forms f
          WHERE f.id = $1`,
        [formId],
      );
      return rows[0]?.at ?? null;
    });
  }

  // --- Customer Detail Lookup (Phase 3) ---------------------------------------

  /** Does this person have any form submission (so the vault may hold records)? */
  hasSubmissionsForSubject(subjectRef: string): Promise<boolean> {
    return this.db.withTenant(async (client) => {
      const { rows } = await client.query(
        'SELECT 1 FROM consent_form_submissions WHERE subject_ref = $1 LIMIT 1',
        [subjectRef],
      );
      return rows.length > 0;
    });
  }

  /** The subject keys a consent reference or a local reference (folio / client
   *  code) points at. A local reference can be reused, so several may match. */
  subjectRefsFor(by: 'consent_ref' | 'local_reference', value: string): Promise<string[]> {
    return this.db.withTenant(async (client) => {
      const where =
        by === 'consent_ref' ? 'consent_ref_id = $1' : 'lower(local_reference) = lower($1)';
      const { rows } = await client.query<{ subject_ref: string }>(
        `SELECT subject_ref FROM consent_form_submissions WHERE ${where}
          GROUP BY subject_ref ORDER BY max(submitted_at) DESC LIMIT 5`,
        [value],
      );
      return rows.map((r) => r.subject_ref);
    });
  }

  /** Every submission of one person, with each answer's purpose settings and
   *  the file metadata recorded for it. Metadata only — no field values. */
  listSubmissionsForSubject(subjectRef: string): Promise<SubjectSubmissionRow[]> {
    return this.db.withTenant(async (client) => {
      const { rows: submissions } = await client.query<FormSubmissionRow & { form_name: string }>(
        `SELECT s.*, f.name AS form_name
           FROM consent_form_submissions s JOIN consent_forms f ON f.id = s.form_id
          WHERE s.subject_ref = $1 ORDER BY s.submitted_at DESC LIMIT 200`,
        [subjectRef],
      );
      if (submissions.length === 0) return [];
      const ids = submissions.map((s) => s.id);
      const { rows: answers } = await client.query<SubjectAnswerRow>(
        `SELECT a.submission_id, a.consent_purpose_id, a.granted, a.legal_basis,
                cpv.purpose_name AS consent_purpose_name,
                r.purpose_key, r.retention_months, r.statutory_hold_reason
           FROM consent_form_submission_answers a
           JOIN consent_form_submissions s ON s.id = a.submission_id
           LEFT JOIN consent_form_rows r ON r.form_id = s.form_id AND r.consent_purpose_id = a.consent_purpose_id
           LEFT JOIN LATERAL (
             SELECT purpose_name FROM consent_purpose_versions
              WHERE purpose_id = a.consent_purpose_id ORDER BY version_number DESC LIMIT 1
           ) cpv ON true
          WHERE a.submission_id = ANY($1::uuid[])`,
        [ids],
      );
      const { rows: files } = await client.query<SubmissionFileRow>(
        `SELECT id, submission_id, field_id, field_label, filename, byte_size, content_type, storage_root_id, created_at
           FROM consent_form_submission_files WHERE submission_id = ANY($1::uuid[]) ORDER BY created_at`,
        [ids],
      );
      return submissions.map((s) => ({
        ...s,
        answers: answers.filter((a) => a.submission_id === s.id),
        files: files.filter((f) => f.submission_id === s.id),
      }));
    });
  }
}
