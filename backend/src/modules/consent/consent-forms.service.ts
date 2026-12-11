import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { TenantContextService } from '../../tenancy/tenant-context.service';
import { AuditContextService } from '../audit/audit-context.service';
import { EntryPurposesService } from '../inventory/entry-purposes.service';
import { ConsentService } from './consent.service';
import { ConsentNoticesService } from './consent-notices.service';
import { SubjectRefHasher } from './subject-ref';
import {
  ConsentFormsRepository,
  type CustomerFieldRow,
  type FormRow,
} from './consent-forms.repository';
import { ConsentInventoryLinkRepository } from './consent-inventory-link.repository';
import { SubmissionDeliveryService } from '../delivery/submission-delivery.service';
import { deriveDeliveryState } from './consent-delivery-state';
import {
  acceptUpload,
  isTypeCheckedUpload,
  uploadRulesFor,
  type AcceptedUpload,
} from './consent-form-uploads';
import { enterpriseCopyFilename } from '../delivery/submission-delivery.service';
import { IdentityService } from '../identity/identity.service';
import { normaliseContact, purposeKeyFromLabel } from './consent-forms.dto';
import type {
  AddRowInput,
  LinkSubmissionFieldValueInput,
  LinkSubmissionInput,
  SaveCustomerFieldDtoInput,
  SaveFormInput,
  UpdateRowInput,
  WidgetSubmissionInput,
} from './consent-forms.dto';
import {
  FORM_PRESETS,
  findPreset,
  goLiveProblems,
  newConsentRefId,
  type ReadinessContacts,
} from './consent-form-purposes';
import type {
  ConsentCaptureChannel,
  VaultFieldValue,
  VaultPurposeEntry,
  VaultSubmissionRecord,
} from '@dpdp/shared';

const EN = 'en';

/**
 * The new-UX consent form builder. A form is a name + a mutable flat list of
 * "consent rows"; each row is a typed label + a short notice sentence + an
 * active toggle + an optional Data Inventory element link, and BEHIND THE SCENES
 * resolves to a real, versioned consent_purpose + consent_notice_version — the
 * user never visits a separate Purposes or Notices screen.
 *
 * Every submission (site-wide embed OR per-form hosted link) still goes through
 * ConsentService.recordConsent() — the same single write path (R3) — so a
 * form-driven grant is an ordinary consent_event carrying the exact notice
 * version the row showed. Proof-of-consent is unchanged.
 */
@Injectable()
export class ConsentFormsService {
  private readonly logger = new Logger(ConsentFormsService.name);

  constructor(
    private readonly repo: ConsentFormsRepository,
    private readonly consent: ConsentService,
    private readonly notices: ConsentNoticesService,
    private readonly subjectRef: SubjectRefHasher,
    private readonly entryPurposes: EntryPurposesService,
    private readonly inventoryLinks: ConsentInventoryLinkRepository,
    private readonly delivery: SubmissionDeliveryService,
    private readonly tenantContext: TenantContextService,
    private readonly audit: AuditContextService,
    private readonly identity: IdentityService,
  ) {}

  // --- published contacts (DPDP Rule 9) and go-live readiness -----------------

  /** The DPO and Grievance Officer currently designated (active users only),
   *  as published on the itemised notice. Identity's own contract (R2). */
  private async publishedContacts(): Promise<ReadinessContacts> {
    const ladder = await this.identity.resolveEscalationLadder(['dpo', 'grievance_officer']);
    const pick = (k: 'dpo' | 'grievance_officer') => {
      const v = ladder.get(k);
      return v ? { fullName: v.fullName, email: v.email } : null;
    };
    return { dpo: pick('dpo'), grievanceOfficer: pick('grievance_officer') };
  }

  /** Every reason this form cannot go live yet (empty = ready). */
  async readiness(formId: string): Promise<string[]> {
    const rows = await this.repo.listRows(formId, true);
    const fields = await this.repo.listCustomerFields(formId);
    return goLiveProblems(
      rows.map((r) => ({
        id: r.id,
        label: r.label,
        noticeText: r.notice_text,
        legalBasis: r.legal_basis,
        purposeKey: r.purpose_key,
        statutoryHoldReason: r.statutory_hold_reason,
        retentionMonths: r.retention_months,
      })),
      fields.map((f) => ({ label: f.label, purposeRowId: f.purpose_row_id })),
      await this.publishedContacts(),
    );
  }

  // --- starter presets (Hotel / CA) ---------------------------------------------

  listPresets() {
    return FORM_PRESETS.map((p) => ({ key: p.key, title: p.title, description: p.description }));
  }

  /** Creates a NEW, inactive form from a preset: its purposes (with legal
   *  basis, vault folder, hold reason, retention) and its fields, each
   *  assigned to its purpose. The owner reviews it before going live. */
  async createFromPreset(key: string) {
    const preset = findPreset(key);
    if (!preset) throw new NotFoundException('Unknown preset.');
    const created = await this.createForm({
      name: preset.name,
      description: preset.description,
      noticeText: null,
      retentionMonths: null,
    });
    const formId = created.id;
    for (const p of preset.purposes) {
      await this.addRow(formId, {
        label: p.label,
        noticeText: p.noticeText,
        inventoryEntryId: null,
        legalBasis: p.legalBasis,
        purposeKey: p.purposeKey,
        statutoryHoldReason: p.statutoryHoldReason,
        retentionMonths: p.retentionMonths,
      });
    }
    const rows = await this.repo.listRows(formId, false);
    const rowByKey = new Map(rows.map((r) => [r.purpose_key, r.id]));
    for (const f of preset.fields) {
      await this.addCustomerField(formId, {
        label: f.label,
        fieldType: f.fieldType,
        required: f.required,
        purposeRowId: rowByKey.get(f.purposeKey) ?? null,
        description: f.description,
        allowedFileKinds: f.allowedFileKinds,
        maxFileBytes: f.allowedFileKinds ? 10 * 1024 * 1024 : null,
      });
    }
    this.audit.annotate({
      targetType: 'consent_form',
      targetId: formId,
      reason: `Consent form "${preset.name}" created from the ${preset.title} preset (inactive until reviewed).`,
      afterState: { preset: preset.key },
    });
    return this.getForm(formId);
  }

  // --- staff: forms ----------------------------------------------------------

  async createForm(input: SaveFormInput) {
    const ctx = this.tenantContext.getOrThrow();
    const form = await this.repo.createForm({
      name: input.name,
      description: input.description,
      retentionMonths: input.retentionMonths,
      createdBy: ctx.userId,
    });
    this.audit.annotate({
      targetType: 'consent_form',
      targetId: form.id,
      reason: `Consent form "${input.name}" created.`,
      afterState: { name: input.name },
    });
    return this.getForm(form.id);
  }

  async updateForm(formId: string, input: SaveFormInput) {
    const form = await this.repo.updateForm(formId, {
      name: input.name,
      description: input.description,
      noticeText: input.noticeText,
      retentionMonths: input.retentionMonths,
    });
    if (!form) throw new NotFoundException('Consent form not found.');
    this.audit.annotate({
      targetType: 'consent_form',
      targetId: formId,
      reason: `Consent form "${input.name}" updated.`,
      afterState: {
        name: input.name,
        hasNoticeText: !!input.noticeText,
        retentionMonths: input.retentionMonths,
      },
    });
    return this.getForm(formId);
  }

  async setActive(formId: string, isActive: boolean) {
    // Going live is blocked until the itemised notice can be complete: every
    // purpose has notice text, a legal basis and a vault folder; statutory
    // purposes state why records are held and for how long; every field
    // belongs to a purpose; and a DPO or Grievance Officer is published.
    if (isActive) {
      if (!(await this.repo.getForm(formId)))
        throw new NotFoundException('Consent form not found.');
      const problems = await this.readiness(formId);
      if (problems.length > 0) {
        throw new BadRequestException({
          message: `This form cannot go live yet: ${problems.join(' ')}`,
          problems,
        });
      }
    }
    const form = await this.repo.setFormActive(formId, isActive);
    if (!form) throw new NotFoundException('Consent form not found.');
    this.audit.annotate({
      targetType: 'consent_form',
      targetId: formId,
      reason: `Consent form ${isActive ? 'activated (now live on the website embed and its link)' : 'deactivated (removed from the live embed and its link)'}.`,
      beforeState: { isActive: !isActive },
      afterState: { isActive },
    });
    return this.getForm(formId);
  }

  async list() {
    const forms = await this.repo.listForms();
    return forms.map((f) => ({
      id: f.id,
      name: f.name,
      description: f.description,
      slug: f.slug,
      isActive: f.is_active,
      retentionMonths: f.retention_months,
      rowCount: f.row_count,
      activeRowCount: f.active_row_count,
      submissionCount: f.submission_count,
      updatedAt: f.updated_at,
    }));
  }

  async getForm(formId: string) {
    const form = await this.repo.getForm(formId);
    if (!form) throw new NotFoundException('Consent form not found.');
    const rows = await this.repo.listRows(formId, false);
    const customerFields = await this.repo.listCustomerFields(formId);
    return {
      id: form.id,
      name: form.name,
      description: form.description,
      noticeText: form.notice_text,
      slug: form.slug,
      isActive: form.is_active,
      /** Central DPDP Storage simplification: months to retain this
       *  template's consent data in the client's local storage, or null if
       *  not configured. */
      retentionMonths: form.retention_months,
      rows: rows.map(toRowResponse),
      customerFields: customerFields.map(toCustomerFieldResponse),
      /** Why this form cannot go live yet (empty = ready). */
      goLiveProblems: await this.readiness(formId),
    };
  }

  // --- Form fields — a simple, Google-Forms-like field list -------------------
  //
  // A field is CONFIGURATION ONLY: label/type/required, nothing else. Nothing
  // here reads, writes, or stores a submitted VALUE — the browser writes that
  // directly to Central DPDP Storage (and, if configured, the field's own
  // additional local folder via storage_mappings module_key
  // 'consent_form_field') without it ever reaching this service or PostgreSQL.

  async addCustomerField(formId: string, input: SaveCustomerFieldDtoInput) {
    const form = await this.repo.getForm(formId);
    if (!form) throw new NotFoundException('Consent form not found.');
    await this.assertPurposeOfForm(formId, input.purposeRowId);
    const displayOrder = await this.repo.nextCustomerFieldDisplayOrder(formId);
    let field;
    try {
      field = await this.repo.addCustomerField({ formId, displayOrder, ...input });
    } catch (err) {
      throw toFieldConflictError(err);
    }
    this.audit.annotate({
      targetType: 'consent_form_customer_field',
      targetId: field.id,
      reason: `Field "${input.label}" added (type: ${input.fieldType}).`,
      afterState: {
        label: input.label,
        fieldType: input.fieldType,
        required: input.required,
        purposeRowId: input.purposeRowId,
      },
    });
    return this.getForm(formId);
  }

  /** A field may only be assigned to an active purpose of the SAME form. */
  private async assertPurposeOfForm(formId: string, purposeRowId: string | null): Promise<void> {
    if (!purposeRowId) return;
    const rows = await this.repo.listRows(formId, false);
    if (!rows.some((r) => r.id === purposeRowId)) {
      throw new BadRequestException('purposeRowId is not a purpose of this form.');
    }
  }

  async updateCustomerField(formId: string, fieldId: string, input: SaveCustomerFieldDtoInput) {
    await this.assertPurposeOfForm(formId, input.purposeRowId);
    let field;
    try {
      field = await this.repo.updateCustomerField(fieldId, input);
    } catch (err) {
      throw toFieldConflictError(err);
    }
    if (!field) throw new NotFoundException('Field not found.');
    this.audit.annotate({
      targetType: 'consent_form_customer_field',
      targetId: fieldId,
      reason: `Field "${input.label}" edited (type: ${input.fieldType}).`,
      afterState: {
        label: input.label,
        fieldType: input.fieldType,
        required: input.required,
        purposeRowId: input.purposeRowId,
      },
    });
    return this.getForm(formId);
  }

  async removeCustomerField(formId: string, fieldId: string) {
    const removed = await this.repo.removeCustomerField(fieldId);
    if (!removed) throw new NotFoundException('Field not found or already removed.');
    this.audit.annotate({
      targetType: 'consent_form_customer_field',
      targetId: fieldId,
      reason: 'Field removed from a form.',
      afterState: { status: 'removed' },
    });
    return this.getForm(formId);
  }

  // --- staff: rows -----------------------------------------------------------

  async addRow(formId: string, input: AddRowInput) {
    const form = await this.repo.getForm(formId);
    if (!form) throw new NotFoundException('Consent form not found.');

    const { consentPurposeId, noticeVersionId } = await this.resolvePurposeAndNotice(
      input.label,
      input.noticeText,
    );
    const displayOrder = await this.repo.nextDisplayOrder(formId);

    let row: FormRow;
    try {
      row = await this.repo.addRow({
        formId,
        consentPurposeId,
        noticeVersionId,
        label: input.label,
        noticeText: input.noticeText,
        inventoryEntryId: input.inventoryEntryId,
        displayOrder,
        legalBasis: input.legalBasis,
        purposeKey: input.purposeKey ?? purposeKeyFromLabel(input.label),
        statutoryHoldReason: input.statutoryHoldReason,
        retentionMonths: input.retentionMonths,
      });
    } catch (err) {
      throw toRowConflictError(err);
    }

    if (input.inventoryEntryId) {
      await this.linkInventory(consentPurposeId, input.inventoryEntryId);
    }
    if (input.active === false) {
      await this.repo.setRowActive(row.id, false);
      row = { ...row, active: false };
    }

    this.audit.annotate({
      targetType: 'consent_form_row',
      targetId: row.id,
      reason: `Purpose "${input.label}" (${input.legalBasis}) added to a form${input.inventoryEntryId ? ' and linked to a Data Inventory element' : ''}.`,
      afterState: {
        formId,
        consentPurposeId,
        inventoryEntryId: input.inventoryEntryId,
        legalBasis: input.legalBasis,
        purposeKey: row.purpose_key,
      },
    });
    return this.getForm(formId);
  }

  async updateRow(formId: string, rowId: string, input: UpdateRowInput) {
    const { consentPurposeId, noticeVersionId } = await this.resolvePurposeAndNotice(
      input.label,
      input.noticeText,
    );
    let row: FormRow | null;
    try {
      row = await this.repo.updateRow(rowId, {
        label: input.label,
        noticeText: input.noticeText,
        noticeVersionId,
        inventoryEntryId: input.inventoryEntryId,
        legalBasis: input.legalBasis,
        purposeKey: input.purposeKey ?? purposeKeyFromLabel(input.label),
        statutoryHoldReason: input.statutoryHoldReason,
        retentionMonths: input.retentionMonths,
      });
    } catch (err) {
      throw toRowConflictError(err);
    }
    if (!row) throw new NotFoundException('Consent row not found.');
    if (input.inventoryEntryId) {
      await this.linkInventory(consentPurposeId, input.inventoryEntryId);
    }
    this.audit.annotate({
      targetType: 'consent_form_row',
      targetId: rowId,
      reason: `Purpose "${input.label}" edited.`,
      afterState: {
        noticeVersionId,
        inventoryEntryId: input.inventoryEntryId,
        legalBasis: input.legalBasis,
        purposeKey: row.purpose_key,
      },
    });
    return this.getForm(formId);
  }

  async toggleRow(formId: string, rowId: string, active: boolean) {
    const row = await this.repo.setRowActive(rowId, active);
    if (!row) throw new NotFoundException('Consent row not found.');
    this.audit.annotate({
      targetType: 'consent_form_row',
      targetId: rowId,
      reason: `Consent row "${row.label}" ${active ? 'activated' : 'deactivated'}.`,
      afterState: { active },
    });
    return this.getForm(formId);
  }

  async removeRow(formId: string, rowId: string) {
    const removed = await this.repo.removeRow(rowId);
    if (!removed) throw new NotFoundException('Consent row not found or already removed.');
    this.audit.annotate({
      targetType: 'consent_form_row',
      targetId: rowId,
      reason: 'Consent row removed from a form.',
      afterState: { status: 'removed' },
    });
    return this.getForm(formId);
  }

  async listSubmissions(formId: string) {
    const form = await this.repo.getForm(formId);
    if (!form) throw new NotFoundException('Consent form not found.');
    const submissions = await this.repo.listSubmissions(formId);
    // Delivery lifecycle comes from the delivery module's own service (R2 —
    // never a join into its table from here). Metadata only.
    const deliveries = await this.delivery.latestStatuses(submissions.map((s) => s.id));
    return submissions.map((s) => {
      // Whether the Gateway has written this submission into the vault yet.
      const derived = deriveDeliveryState({
        localSyncedAt: null,
        deliveries: deliveries.get(s.id) ?? [],
        centralConfigured: true,
      });
      return {
        id: s.id,
        consentRefId: s.consent_ref_id,
        channel: s.channel,
        captureChannel: s.capture_channel,
        localReference: s.local_reference,
        submittedAt: s.submitted_at,
        subjectRef: s.subject_ref,
        answers: s.answers.map((a) => ({
          consentPurposeId: a.consent_purpose_id,
          purposeName: a.consent_purpose_name,
          granted: a.granted,
          legalBasis: a.legal_basis,
        })),
        /** Vault delivery: pending (waiting for the Gateway), delivered, or failed. */
        deliveryState: derived.state,
        deliveryAttempts: derived.retryAttempts,
      };
    });
  }

  // --- public: the tenant-wide embed + the per-form hosted link --------------

  /** The one read the site-wide embed makes: every live form with its active
   *  rows. Toggling a form or row active/inactive changes this with no client
   *  code change. */
  async activeFormsForTenant() {
    const forms = await this.repo.activeFormsWithRows();
    return forms.map(({ form, rows }) => ({
      formId: form.id,
      name: form.name,
      description: form.description,
      noticeText: form.notice_text,
      rows: rows.map(toPublicRow),
    }));
  }

  /** The per-form hosted link (by resolved form id). 404s unless the form is
   *  active and has active rows. */
  async publicFormForLink(formId: string) {
    const form = await this.repo.getForm(formId);
    // Each refusal carries a stable `reason` as well as its message: the
    // public page tells the visitor which of these actually happened, instead
    // of showing "we couldn't find that form" for all of them. The reason
    // names no tenant, no form content and no id.
    if (!form || !form.is_active) {
      throw new NotFoundException({
        message: 'This form is not currently available.',
        reason: 'FORM_NOT_LIVE',
      });
    }
    const rows = await this.repo.listRows(formId, true);
    if (rows.length === 0) {
      throw new NotFoundException({
        message: 'This form has no active consent items yet.',
        reason: 'FORM_NOT_READY',
      });
    }
    const customerFields = await this.repo.listCustomerFields(formId);
    const rowById = new Map(rows.map((r) => [r.id, r]));
    return {
      formId: form.id,
      name: form.name,
      description: form.description,
      noticeText: form.notice_text,
      retentionMonths: form.retention_months,
      rows: rows.map(toPublicRow),
      // Field CONFIGURATION only — never a value. Each field names the
      // purpose it is collected for.
      fields: customerFields.map((f) => ({
        ...toCustomerFieldResponse(f),
        purposeLabel: f.purpose_row_id ? (rowById.get(f.purpose_row_id)?.label ?? null) : null,
      })),
      /** The standalone itemised notice shown BEFORE any toggle (DPDP §5,
       *  Rule 3): what is collected for which purpose, how to withdraw or
       *  complain, and the published contact (Rule 9). */
      notice: await this.itemisedNotice(rows, customerFields),
    };
  }

  /** Builds the itemised notice from the form's own purposes and fields plus
   *  the business's published contacts — nothing invented, nothing hidden. */
  private async itemisedNotice(rows: FormRow[], fields: CustomerFieldRow[]) {
    const org = await this.repo.organisationForNotice();
    const contacts = await this.publishedContacts();
    return {
      businessName: org?.name ?? null,
      purposes: rows.map((r) => ({
        purposeId: r.consent_purpose_id,
        label: r.label,
        legalBasis: r.legal_basis,
        description: r.notice_text,
        dataItems: fields.filter((f) => f.purpose_row_id === r.id).map((f) => f.label),
        retentionMonths: r.retention_months,
      })),
      // Always collected, for every purpose: identifies the person so they
      // can withdraw or exercise their rights later. Never stored centrally.
      contactItem:
        'Mobile number or email (to identify you for withdrawal and your rights requests)',
      contacts: {
        dpo: contacts.dpo,
        grievanceOfficer: contacts.grievanceOfficer,
      },
      // Where the person withdraws consent or raises a request/complaint.
      requestPortalPath: org?.portal_slug ? `/portal/${org.portal_slug}` : null,
      withdrawalText:
        'You can withdraw any optional consent at any time, as easily as you gave it, using the request portal or by contacting us. Withdrawal does not affect processing already done, or records we must keep by law.',
      boardComplaintText:
        'If you are not satisfied with how we handle your grievance, you may complain to the Data Protection Board of India.',
    };
  }

  async submitWidget(formId: string, input: WidgetSubmissionInput) {
    // The website embed: the business's own site supplies its customer id.
    return this.submit(formId, {
      channel: 'widget',
      customerId: input.customerId,
      // The widget's id is the business's own customer id, not a contact.
      contact: null,
      answers: input.answers,
      fieldValues: [],
      captureChannel: 'WEB_WIDGET',
      language: input.language,
      localReference: null,
    });
  }

  async submitLink(formId: string, input: LinkSubmissionInput) {
    // Identity comes from the form's fixed contact input (mobile or email),
    // normalised so the same person is recognised on a repeat visit, then
    // HMAC'd into the subject_key. No arbitrary form field is ever used as
    // the identifier any more.
    const contact = normaliseContact(input.contact);
    return this.submit(formId, {
      channel: 'link',
      customerId: contact,
      contact,
      answers: input.answers,
      fieldValues: input.fieldValues,
      captureChannel: input.captureChannel,
      language: input.language,
      localReference: input.localReference,
    });
  }

  /**
   * Builds the VaultSubmissionRecord and stages it for the Gateway. Field
   * values are grouped under the purpose they belong to; a field with no
   * purpose (an older form) goes under "general". Upload content types are the
   * ones PROVED from the bytes (acceptUpload), not what the browser claimed.
   */
  private async stageVaultRecord(input: {
    formId: string;
    formName: string;
    submissionId: string;
    consentRefId: string;
    subjectRef: string;
    contact: string | null;
    localReference: string | null;
    captureChannel: ConsentCaptureChannel;
    language: string;
    submittedAt: string;
    rows: FormRow[];
    recorded: Array<{
      consentPurposeId: string;
      granted: boolean;
      consentEventId: string | null;
      legalBasis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
    }>;
    fieldValues: LinkSubmissionFieldValueInput[];
    accepted: AcceptedUpload[];
  }): Promise<boolean> {
    try {
      const fields = await this.repo.listCustomerFields(input.formId);
      const fieldById = new Map(fields.map((f) => [f.id, f]));
      const provedType = new Map(input.accepted.map((a) => [a.fieldId, a.contentType]));
      const valuesByRow = new Map<string, VaultFieldValue[]>();
      for (const v of input.fieldValues) {
        const field = fieldById.get(v.fieldId);
        if (!field) continue;
        const key = field.purpose_row_id ?? 'general';
        const list = valuesByRow.get(key) ?? [];
        if (v.file) {
          list.push({
            fieldId: field.id,
            label: field.label,
            file: {
              filename: v.file.filename,
              contentBase64: v.file.contentBase64,
              contentType: provedType.get(field.id) ?? null,
            },
          });
        } else if (typeof v.textValue === 'string' && v.textValue.trim()) {
          list.push({ fieldId: field.id, label: field.label, textValue: v.textValue });
        }
        valuesByRow.set(key, list);
      }
      const answer = new Map(input.recorded.map((r) => [r.consentPurposeId, r]));
      const purposes: VaultPurposeEntry[] = input.rows.map((row) => {
        const a = answer.get(row.consent_purpose_id);
        const statutory = row.legal_basis !== 'CONSENT';
        return {
          purposeId: row.consent_purpose_id,
          purposeKey: row.purpose_key ?? purposeKeyFromLabel(row.label),
          label: row.label,
          legalBasis: row.legal_basis,
          granted: statutory ? null : a?.granted === true,
          consentEventId: a?.consentEventId ?? null,
          noticeVersionId: row.notice_version_id,
          noticeText: row.notice_text,
          retentionMonths: row.retention_months,
          statutoryHoldReason: row.statutory_hold_reason,
          fields: valuesByRow.get(row.id) ?? [],
        };
      });
      const general = valuesByRow.get('general');
      if (general && general.length > 0) {
        purposes.push({
          purposeId: 'general',
          purposeKey: 'general',
          label: 'General (no purpose assigned)',
          legalBasis: 'STATUTORY_OR_SERVICE',
          granted: null,
          consentEventId: null,
          noticeVersionId: input.rows[0]!.notice_version_id,
          noticeText: '',
          retentionMonths: null,
          statutoryHoldReason: null,
          fields: general,
        });
      }
      const org = await this.repo.organisationForNotice();
      const record: VaultSubmissionRecord = {
        format: 'dpdp-vault-submission',
        version: 1,
        consentRefId: input.consentRefId,
        subjectKey: input.subjectRef,
        contact: input.contact,
        localReference: input.localReference,
        captureChannel: input.captureChannel,
        language: input.language,
        submittedAt: input.submittedAt,
        form: {
          id: input.formId,
          name: input.formName,
          lastEditedAt: (await this.repo.formLastEditedAt(input.formId))?.toISOString() ?? null,
        },
        businessName: org?.name ?? null,
        contacts: await this.publishedContacts(),
        purposes,
      };
      return await this.delivery.stageVaultRecord(input.submissionId, input.formId, record);
    } catch (err) {
      this.logger.error(
        `Could not build the vault record (form=${input.formId}): ${err instanceof Error ? err.name : 'error'}`,
      );
      return false;
    }
  }

  /** A fresh, unused consent_ref_id (retries on the rare clash). */
  private async mintConsentRef(): Promise<string> {
    for (let i = 0; i < 5; i += 1) {
      const ref = newConsentRefId();
      if (!(await this.repo.consentRefExists(ref))) return ref;
    }
    throw new Error('Could not allocate a unique consent reference.');
  }

  private async submit(
    formId: string,
    input: {
      channel: 'widget' | 'link';
      customerId: string;
      /** The normalised contact (hosted link) — goes ONLY to the local vault. */
      contact: string | null;
      answers: Array<{ consentPurposeId: string; granted: boolean }>;
      fieldValues: LinkSubmissionFieldValueInput[];
      captureChannel: ConsentCaptureChannel;
      language: string;
      localReference: string | null;
    },
  ) {
    const { channel, customerId, answers, fieldValues } = input;
    const form = await this.repo.getForm(formId);
    if (!form || !form.is_active) {
      throw new NotFoundException('This form is not currently available.');
    }
    const rows = await this.repo.listRows(formId, true);
    const byPurpose = new Map(rows.map((r) => [r.consent_purpose_id, r]));
    for (const a of answers) {
      const row = byPurpose.get(a.consentPurposeId);
      if (!row) {
        throw new BadRequestException('An answer refers to a row that is not active on this form.');
      }
    }
    // A statutory/service purpose is not a consent choice. An "answer" for one
    // (e.g. from a website widget bundle published before legal bases existed,
    // which still renders every row as a tick-box) is ignored: the purpose is
    // recorded as applying, and no consent event is written for it.

    // UPLOADS ARE VALIDATED FIRST, before a single consent event is written.
    // The file's real type, size and extension are re-derived from the bytes
    // (acceptUpload) against the FIELD's own configuration, never against
    // anything in this request. A refusal throws, so the respondent is told
    // what is wrong and nothing is recorded — the alternative, recording the
    // consent and dropping the file, would leave the client holding a consent
    // whose evidence silently never arrived.
    const accepted = this.validateUploads(await this.repo.listCustomerFields(formId), fieldValues);

    const ctx = this.tenantContext.getOrThrow();
    // subject_key: the per-tenant HMAC of the normalised contact (I2) — links
    // repeat interactions without the platform ever holding the contact.
    const subjectRef = await this.subjectRef.hash(ctx.tenantId, customerId);
    const consentRefId = await this.mintConsentRef();
    const occurredAt = new Date().toISOString();
    const recorded: Array<{
      consentPurposeId: string;
      granted: boolean;
      consentEventId: string | null;
      noticeVersionId: string;
      legalBasis: 'CONSENT' | 'STATUTORY_OR_SERVICE';
    }> = [];
    const answered = new Map(answers.map((a) => [a.consentPurposeId, a.granted]));

    for (const row of rows) {
      // Statutory/service purposes apply by their nature: recorded as applying
      // to this submission, with no consent event (it was not a consent).
      if (row.legal_basis !== 'CONSENT') {
        recorded.push({
          consentPurposeId: row.consent_purpose_id,
          granted: false,
          consentEventId: null,
          noticeVersionId: row.notice_version_id,
          legalBasis: 'STATUTORY_OR_SERVICE',
        });
        continue;
      }
      // An opt-in left untouched is NOT a grant (unchecked by default).
      if (answered.get(row.consent_purpose_id) !== true) {
        recorded.push({
          consentPurposeId: row.consent_purpose_id,
          granted: false,
          consentEventId: null,
          noticeVersionId: row.notice_version_id,
          legalBasis: 'CONSENT',
        });
        continue;
      }
      const { receipt } = await this.consent.recordConsent({
        customerId,
        purposeId: row.consent_purpose_id,
        status: 'GRANTED',
        noticeVersionId: row.notice_version_id,
        occurredAt,
        source: channel === 'widget' ? 'web_sdk' : 'portal',
        // Per submission: re-consenting after a withdrawal is a new event.
        idempotencyKey: `consent-form:${consentRefId}:${row.consent_purpose_id}`,
        language: input.language,
        captureChannel: input.captureChannel,
        consentRefId,
      });
      recorded.push({
        consentPurposeId: row.consent_purpose_id,
        granted: true,
        consentEventId: receipt.eventId,
        noticeVersionId: row.notice_version_id,
        legalBasis: 'CONSENT',
      });
    }

    const submission = await this.repo.createSubmission({
      formId,
      subjectRef,
      channel,
      consentRefId,
      captureChannel: input.captureChannel,
      language: input.language,
      localReference: input.localReference,
      answers: recorded,
    });

    // The internal customer UUID — never subject_ref itself, and never the
    // raw `customerId` parameter above (that's the pre-hash identity value,
    // e.g. an email) — resolved from the SAME subject_ref every other
    // consent write for this person uses. The SAME person submitting again
    // always resolves to the SAME internalCustomerId;
    // storage_mappings.entity_id (moduleKey 'data_principal') uses ONLY
    // this value, never the 64-character subject_ref hash.
    //
    // The business's local vault: one encrypted record per submission, relayed
    // to their Gateway, which writes Consent_Register.xlsx + the customer
    // folder (01_Registers/Consent). Best-effort: never fails the recorded consent.
    const vaultQueued = await this.stageVaultRecord({
      formId,
      formName: form.name,
      submissionId: submission.id,
      consentRefId,
      subjectRef,
      contact: input.contact,
      localReference: input.localReference,
      captureChannel: input.captureChannel,
      language: input.language,
      submittedAt: occurredAt,
      rows,
      recorded,
      fieldValues,
      accepted,
    });

    // Durable METADATA about each file collected — label, the filename this
    // server generated, size, the proved content type. The delivery payload
    // is nulled on acknowledgement by design, so without this the platform
    // would forget a file was ever collected the moment it was safely
    // delivered, and could neither list it in an export nor tell an auditor
    // it existed. No bytes, no customer path. Best-effort: a submission that
    // is already recorded must never fail because its bookkeeping did.
    for (const file of accepted) {
      try {
        await this.repo.recordSubmissionFile({
          submissionId: submission.id,
          formId,
          fieldId: file.fieldId,
          fieldLabel: file.label,
          filename: enterpriseCopyFilename({
            submissionId: submission.id,
            fieldId: file.fieldId,
            label: file.label,
            originalFilename: null,
            extension: file.extension,
          }),
          byteSize: file.byteSize,
          contentType: file.contentType,
          storageRootId: null,
        });
      } catch (err) {
        this.logger.warn(
          `Could not record file metadata for a submission (form=${formId}): ${err instanceof Error ? err.name : 'error'}`,
        );
      }
    }

    this.audit.annotate({
      actorLabel: channel === 'widget' ? 'consent_form:widget' : 'consent_form:link',
      targetType: 'consent_form_submission',
      targetId: submission.id,
      reason: `Consent form submitted (${channel}) — ${recorded.filter((r) => r.granted).length}/${recorded.length} granted.`,
      afterState: {
        formId,
        channel,
        consentRefId,
        vaultQueued,
      },
    });

    return {
      submissionId: submission.id,
      /** The receipt reference shown to the data principal. */
      consentRefId,
      /** The pseudonymous subject_key (HMAC; not reversible by the platform). */
      subjectRef,
      captureChannel: input.captureChannel,
      language: input.language,
      answers: recorded.map((r) => ({
        consentPurposeId: r.consentPurposeId,
        granted: r.granted,
        legalBasis: r.legalBasis,
      })),
    };
  }

  /**
   * Checks every submitted file against ITS OWN field's configuration and
   * returns what was accepted. Throws on the first refusal.
   *
   * A value sent for a field that does not exist (or was removed) is ignored
   * rather than fatal — the same tolerance the rest of this path already has
   * for a form edited while someone had it open. A file sent for a TEXT field
   * is a refusal, though: that is a caller doing something the form never
   * offered.
   */
  private validateUploads(
    customerFields: Array<{
      id: string;
      label: string;
      field_type: string;
      allowed_file_kinds: string | null;
      max_file_bytes: number | null;
    }>,
    fieldValues: LinkSubmissionFieldValueInput[],
  ): AcceptedUpload[] {
    const byId = new Map(customerFields.map((f) => [f.id, f]));
    const out: AcceptedUpload[] = [];
    for (const v of fieldValues) {
      if (!v.file) continue;
      const field = byId.get(v.fieldId);
      if (!field) continue;
      // Only a TEXT field refuses a file outright. Every other type is an
      // upload type, and an absent/unknown type is treated as one too rather
      // than failing a submission — field_type is NOT NULL with a default in
      // the schema, so an unknown value here means something changed under
      // us, and the byte check below is what actually guards the content.
      if (field.field_type === 'text') {
        throw new BadRequestException(`"${field.label}" does not accept a file.`);
      }
      // The legacy 'excel' type is outside the byte allowlist by design (a
      // .xlsx is a zip container) — it keeps exactly the behaviour it had
      // before uploads were type-checked, rather than breaking live forms.
      if (!isTypeCheckedUpload(field.field_type)) continue;
      out.push(acceptUpload(uploadRulesFor(field), v.file.contentBase64));
    }
    return out;
  }

  // --- the "behind the scenes" resolution ------------------------------------

  /** Reuse an existing consent purpose with this exact label, else create one;
   *  then reuse its current notice version if the text is unchanged, else
   *  publish a new one. This is what lets the builder be a single screen. */
  private async resolvePurposeAndNotice(
    label: string,
    noticeText: string,
  ): Promise<{ consentPurposeId: string; noticeVersionId: string }> {
    const purposes = await this.consent.listPurposes(false);
    const existing = purposes.find(
      (p) => p.name.trim().toLowerCase() === label.trim().toLowerCase(),
    );
    const consentPurposeId = existing
      ? existing.id
      : (await this.consent.createPurpose({ name: label, description: null })).purpose.id;

    // Reuse the latest notice version if its English body already matches.
    const notices = await this.notices.listForPurpose(consentPurposeId);
    const latest = notices[0];
    const latestEn = latest?.translations.find((t) => t.language === EN);
    if (latest && latestEn && latestEn.body === noticeText) {
      return { consentPurposeId, noticeVersionId: latest.version.id };
    }
    const published = await this.notices.create(consentPurposeId, [
      { language: EN, body: noticeText },
    ]);
    return { consentPurposeId, noticeVersionId: published.version.id };
  }

  /** Link the row's purpose to every active inventory purpose of the chosen
   *  element, so Tier-1 PDS attributes that element to this consent (Prompt 32
   *  bridge, reused). */
  private async linkInventory(consentPurposeId: string, inventoryEntryId: string): Promise<void> {
    const ctx = this.tenantContext.getOrThrow();
    const purposes = await this.entryPurposes.listForEntry(inventoryEntryId, false);
    const inventoryPurposeIds = purposes.map((p) => p.id);
    await this.inventoryLinks.linkPurposeToInventoryPurposes(
      consentPurposeId,
      inventoryPurposeIds,
      ctx.userId,
    );
  }
}

function toRowResponse(r: FormRow) {
  return {
    id: r.id,
    label: r.label,
    noticeText: r.notice_text,
    consentPurposeId: r.consent_purpose_id,
    noticeVersionId: r.notice_version_id,
    inventoryEntryId: r.inventory_entry_id,
    inventoryEntryCategory: r.inventory_entry_category,
    active: r.active,
    displayOrder: r.display_order,
    legalBasis: r.legal_basis,
    purposeKey: r.purpose_key,
    statutoryHoldReason: r.statutory_hold_reason,
    retentionMonths: r.retention_months,
  };
}

function toCustomerFieldResponse(f: CustomerFieldRow) {
  return {
    id: f.id,
    formId: f.form_id,
    label: f.label,
    fieldType: f.field_type,
    required: f.required,
    purposeRowId: f.purpose_row_id,
    displayOrder: f.display_order,
    description: f.description,
    // Upload configuration. Safe to send to the PUBLIC form: it is what the
    // respondent must be told anyway ("JPG, PNG or PDF, up to 10 MB"), and
    // neither value is a secret or a server-side decision the client could
    // subvert by editing it — the backend re-checks both against the stored
    // field, never against the request.
    allowedFileKinds: f.allowed_file_kinds,
    maxFileBytes: f.max_file_bytes,
  };
}

function toPublicRow(r: FormRow) {
  return {
    consentPurposeId: r.consent_purpose_id,
    label: r.label,
    noticeText: r.notice_text,
    noticeVersionId: r.notice_version_id,
    // CONSENT rows render as an unchecked opt-in; STATUTORY_OR_SERVICE rows
    // render as required information with no toggle.
    legalBasis: r.legal_basis,
    purposeKey: r.purpose_key,
  };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
}

function toFieldConflictError(err: unknown): Error {
  if (!isUniqueViolation(err)) return err as Error;
  return new BadRequestException('That field conflicts with an existing field on this form.');
}

/** Which uniqueness rule a purpose save tripped: the same purpose twice, or
 *  two purposes sharing one vault folder name. */
function toRowConflictError(err: unknown): Error {
  if (!isUniqueViolation(err)) return err as Error;
  const constraint = (err as { constraint?: string }).constraint ?? '';
  if (constraint.includes('purpose_key')) {
    return new BadRequestException(
      'Another purpose on this form already uses that vault folder name.',
    );
  }
  return new BadRequestException('This form already has a row for that purpose.');
}
