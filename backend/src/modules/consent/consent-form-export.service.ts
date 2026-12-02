import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { AuditContextService } from '../audit/audit-context.service';
import { SubmissionDeliveryService } from '../delivery/submission-delivery.service';
import { ConsentFormsRepository } from './consent-forms.repository';
import { deriveDeliveryState } from './consent-delivery-state';
import {
  renderSubmissionsXlsx,
  type ExportField,
  type ExportSubmission,
} from './consent-form-export-xlsx';

/**
 * The submissions spreadsheet (download only; vault exports are made by the
 * Gateway into 05_exports).
 *
 * A SEPARATE service from ConsentFormsService on purpose — that one is the
 * write path for consent (it records events, stages deliveries, resolves
 * customers) and is already large. This one only READS what is already
 * recorded and renders it. It never writes a consent event, never touches a
 * submission row, and never deletes anything: generating an export cannot
 * alter the records it exports, which is the property that makes it safe to
 * expose as a repeatable action.
 *
 * It composes the existing services (R2): SubmissionDeliveryService for
 * delivery status, the forms
 * repository for everything else. It owns no table.
 */
@Injectable()
export class ConsentFormExportService {
  private readonly logger = new Logger(ConsentFormExportService.name);

  constructor(
    private readonly repo: ConsentFormsRepository,
    private readonly delivery: SubmissionDeliveryService,
    private readonly audit: AuditContextService,
  ) {}

  /**
   * Renders this form's submissions, live. Never a cached snapshot: the sheet
   * reflects what is recorded at the moment it is generated, which is what
   * "reflect the latest authorized submissions" has to mean for a register
   * whose rows keep arriving.
   *
   * Tenant scoping is not done here and must not be: every repository call
   * runs inside the request's tenant context, so a form id belonging to
   * another tenant is indistinguishable from one that does not exist. The
   * role check is on the route.
   */
  async renderXlsx(formId: string): Promise<{ filename: string; buffer: Buffer }> {
    const form = await this.repo.getForm(formId);
    if (!form) throw new NotFoundException('Consent form not found.');

    const [fields, rows, submissions, files] = await Promise.all([
      this.repo.listCustomerFields(formId),
      this.repo.listRows(formId, false),
      this.repo.listSubmissions(formId),
      this.repo.listSubmissionFiles(formId),
    ]);

    const filesBySubmission = new Map<string, ExportSubmission['files']>();
    for (const f of files) {
      const list = filesBySubmission.get(f.submission_id) ?? [];
      list.push({
        fieldLabel: f.field_label,
        filename: f.filename,
        byteSize: f.byte_size,
        contentType: f.content_type,
        destination: 'Local vault',
      });
      filesBySubmission.set(f.submission_id, list);
    }

    const statuses = await this.delivery.latestStatuses(submissions.map((s) => s.id));

    const exportSubmissions: ExportSubmission[] = submissions.map((s) => ({
      submittedAt: s.submitted_at instanceof Date ? s.submitted_at : new Date(s.submitted_at),
      channel: s.channel,
      // The system consent reference identifies the submission (no customer name is held centrally).
      customerName: s.consent_ref_id ?? null,
      answers: s.answers.map((a) => ({
        purposeName: a.consent_purpose_name ?? 'Consent',
        granted: a.granted,
      })),
      files: filesBySubmission.get(s.id) ?? [],
      deliveryState: deriveDeliveryState({
        localSyncedAt: null,
        deliveries: statuses.get(s.id) ?? [],
        centralConfigured: true,
      }).state,
    }));

    const exportFields: ExportField[] = fields
      .filter((f) => f.status === 'active')
      .map((f) => ({ label: f.label, isFile: f.field_type !== 'text' }));

    const buffer = await renderSubmissionsXlsx({
      organisationName: 'DPDP workspace',
      formName: form.name,
      generatedAt: new Date(),
      fields: exportFields,
      purposeNames: rows.filter((r) => r.status === 'active').map((r) => r.label),
      submissions: exportSubmissions,
    });

    this.audit.annotate({
      targetType: 'consent_form',
      targetId: formId,
      reason: `Submissions spreadsheet generated for "${form.name}" (${submissions.length} submission(s)).`,
      afterState: { submissions: submissions.length, files: files.length },
    });
    // Counts only. A form name is the client's own wording, and no customer
    // value, filename or destination ever reaches a log line.
    this.logger.log(
      `Submissions export rendered (form=${formId}, submissions=${submissions.length}).`,
    );

    return { filename: exportFilename(form.name), buffer };
  }
}

/**
 * A safe, recognisable filename. Built from the form's own name, which is
 * client-authored text and therefore untrusted for this purpose: anything
 * that is not a plain character becomes a hyphen, so no path separator,
 * traversal sequence, drive letter, quote or control character can reach a
 * Content-Disposition header or a Gateway write.
 */
export function exportFilename(formName: string, now = new Date()): string {
  const stem = formName
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9 _-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-\s]+|[-\s]+$/g, '')
    .slice(0, 60);
  const date = now.toISOString().slice(0, 10);
  return `${stem || 'consent-form'} submissions ${date}.xlsx`;
}
