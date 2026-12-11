import { Injectable, NotFoundException } from '@nestjs/common';
import type { ConsentRegisterItem, ConsentRegisterPurpose } from '@dpdp/shared';
import { VaultTasksService } from '../vault-tasks/vault-tasks.service';
import { ConsentRegisterRepository } from './consent-register.repository';

export const CAPTURE_CHANNEL_LABELS: Record<string, string> = {
  WEB_LINK: 'Hosted web link',
  QR_DESK: 'QR code at desk',
  CA_ONBOARDING: 'CA onboarding',
  WEB_WIDGET: 'Website form',
  API: 'API',
  PORTAL: 'Self-service portal',
};

export function channelLabel(channel: string | null): string {
  if (!channel) return '';
  return CAPTURE_CHANNEL_LABELS[channel] ?? channel;
}

const CONSENT_REF_RE = /^CR-[A-Z0-9]{8}$/;

/**
 * The Consent Register (one record per consent reference CR-…, one row per
 * purpose inside it), built from what the platform records: submissions,
 * answers, consent events and the Gateway's erasure outcomes. No personal
 * value is read or returned here — the customer's name, answers and files are
 * read live from the business's own vault through its Gateway (browser <->
 * Gateway), never via this service.
 */
@Injectable()
export class ConsentRegisterService {
  constructor(
    private readonly repo: ConsentRegisterRepository,
    private readonly vaultTasks: VaultTasksService,
  ) {}

  list(): Promise<ConsentRegisterItem[]> {
    return this.build(null);
  }

  async get(consentRefId: string): Promise<ConsentRegisterItem> {
    if (!CONSENT_REF_RE.test(consentRefId))
      throw new NotFoundException('Consent record not found.');
    const [item] = await this.build(consentRefId);
    if (!item) throw new NotFoundException('Consent record not found.');
    return item;
  }

  /** True when this tenant has a submission with this reference. */
  async exists(consentRefId: string): Promise<boolean> {
    if (!CONSENT_REF_RE.test(consentRefId)) return false;
    return (await this.build(consentRefId)).length > 0;
  }

  private async build(consentRefId: string | null): Promise<ConsentRegisterItem[]> {
    const { submissions, answers, withdrawals, files } = await this.repo.load(consentRefId);
    if (submissions.length === 0) return [];
    const tasks = await this.vaultTasks.listFinished();

    const answersBySubmission = group(answers, (a) => a.submission_id);
    const filesBySubmission = group(files, (f) => f.submission_id);
    const withdrawalByKey = new Map(
      withdrawals.map((w) => [`${w.subject_ref}|${w.purpose_id}`, w]),
    );

    return submissions.map((s): ConsentRegisterItem => {
      const purposes = (answersBySubmission.get(s.id) ?? []).map((a): ConsentRegisterPurpose => {
        const statutory = a.legal_basis === 'STATUTORY_OR_SERVICE';
        const w = withdrawalByKey.get(`${s.subject_ref}|${a.consent_purpose_id}`);
        const withdrawn =
          !statutory && a.granted && w && w.occurred_at >= s.submitted_at ? w : null;
        // A task covers this purpose when it names it (withdrawal) or covers
        // every purpose of the person (erasure), and finished after this submission.
        const task = tasks
          .filter(
            (t) =>
              t.subjectRef === s.subject_ref &&
              (t.purposeId === null || t.purposeId === a.consent_purpose_id) &&
              (!t.completedAt || new Date(t.completedAt) >= s.submitted_at),
          )
          .pop();
        const erased = task?.status === 'COMPLETED' && (a.granted || statutory);
        const held = task?.status === 'HELD_BY_STATUTORY_LAW' && statutory;

        let status: string;
        if (!statutory && !a.granted) status = 'Not given';
        else if (erased) status = 'Erased';
        else if (held) status = 'Held by law';
        else if (withdrawn) status = 'Withdrawn';
        else status = statutory ? 'Required for service / by law' : 'Active';

        return {
          purposeId: a.consent_purpose_id,
          label: a.purpose_label,
          legalBasis: a.legal_basis,
          granted: a.granted,
          noticeVersionId: a.notice_version_id,
          noticeVersion: a.notice_version_number,
          status,
          withdrawnAt: withdrawn ? withdrawn.occurred_at.toISOString() : null,
          withdrawalMethod: withdrawn
            ? channelLabel(withdrawn.capture_channel) || (withdrawn.source ?? '')
            : null,
          deletedAt: erased ? task!.completedAt : null,
          retentionException: statutory
            ? held && task?.holdReason
              ? `${task.holdReason}${task.retainUntil ? ` (kept until ${task.retainUntil})` : ''}`
              : 'Required for service / by law'
            : null,
          fieldLabels: a.field_labels ?? [],
        };
      });

      return {
        consentRefId: s.consent_ref_id,
        submissionId: s.id,
        subjectRef: s.subject_ref,
        dataPrincipalId: dataPrincipalId(s.local_reference, s.subject_ref),
        localReference: s.local_reference,
        submittedAt: s.submitted_at.toISOString(),
        formId: s.form_id,
        formName: s.form_name,
        captureChannel: s.capture_channel,
        language: s.language,
        purposes,
        status: summaryStatus(purposes),
        files: (filesBySubmission.get(s.id) ?? []).map((f) => ({
          fieldLabel: f.field_label,
          filename: f.filename,
          byteSize: Number(f.byte_size),
          contentType: f.content_type,
        })),
      };
    });
  }
}

/** The business's own reference when it gave one, else a short pseudonymous id. */
export function dataPrincipalId(localReference: string | null, subjectRef: string): string {
  return localReference?.trim() || `DP-${subjectRef.slice(0, 8).toUpperCase()}`;
}

export function summaryStatus(purposes: ConsentRegisterPurpose[]): string {
  const consent = purposes.filter((p) => p.legalBasis === 'CONSENT' && p.granted);
  if (purposes.some((p) => p.status === 'Erased') && !purposes.some((p) => p.status === 'Active'))
    return 'Erased';
  if (consent.length === 0)
    return purposes.length ? 'No consent given (service only)' : 'No purposes';
  const active = consent.filter((p) => p.status === 'Active').length;
  if (active === consent.length) return 'Active';
  if (active === 0) return 'Withdrawn';
  return 'Partly withdrawn';
}

function group<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = out.get(k) ?? [];
    list.push(item);
    out.set(k, list);
  }
  return out;
}
