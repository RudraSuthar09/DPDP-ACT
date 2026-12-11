import { Injectable, Logger } from '@nestjs/common';
import type { VaultSubmissionRecord } from '@dpdp/shared';
import {
  SubmissionDeliveryRepository,
  type SubmissionDeliveryRow,
  type SubmissionDeliveryStatus,
} from './submission-delivery.repository';
import { SubmissionDeliveryCipher } from './submission-delivery-crypto';
import type { DeliveryClaimInput } from './submission-delivery.dto';

/**
 * The submission delivery queue: the cloud relay that carries one consent-form
 * submission (a VaultSubmissionRecord) to the business's own Gateway, which
 * writes it into the local vault (Consent_Register.xlsx + the customer
 * folder in 01_Registers/Consent). A customer fills a hosted link on their OWN device,
 * which can never touch the business's filesystem, and the business's Gateway
 * may be offline at that moment, so the record waits here.
 *
 * ============================================================================
 * DELIBERATE, DOCUMENTED CLAUDE.md I1/R6 EXCEPTION — read before touching this.
 * ============================================================================
 * The payload is encrypted at rest (AES-256-GCM, a key for this table only),
 * decrypted only in memory inside claim() for the one authenticated HTTPS
 * response to the tenant's enrolled Gateway, never logged or audited, and
 * nulled the instant ack() runs.
 *
 * LIFECYCLE: PENDING -> DELIVERING -> DELIVERED | FAILED (retried while under
 * the attempt cap — see the repository).
 */
@Injectable()
export class SubmissionDeliveryService {
  private readonly logger = new Logger(SubmissionDeliveryService.name);

  constructor(
    private readonly repo: SubmissionDeliveryRepository,
    private readonly cipher: SubmissionDeliveryCipher,
  ) {}

  /**
   * Stages one submission for the business's local vault (the Gateway writes
   * it into Consent_Register.xlsx + the customer folder). Encrypted
   * at rest; offered only to a Gateway that reports a vault; nulled on ack.
   * Never throws: the consent is already recorded, and a staging failure is
   * logged rather than failing the submission.
   */
  async stageVaultRecord(
    submissionId: string,
    formId: string,
    record: VaultSubmissionRecord,
  ): Promise<boolean> {
    try {
      const plaintext = Buffer.from(JSON.stringify(record), 'utf8');
      const { ciphertext, iv, authTag } = this.cipher.encrypt(plaintext, vaultAad(submissionId));
      await this.repo.create({
        submissionId,
        formId,
        ciphertext,
        iv,
        authTag,
        payloadFormat: 'vault',
      });
      this.logger.log(`Submission staged for the vault (submission=${submissionId}).`);
      return true;
    } catch (err) {
      this.logger.error(
        `Could not stage a submission for the vault (submission=${submissionId}): ${err instanceof Error ? err.name : 'error'}`,
      );
      return false;
    }
  }

  /** Hands a claimed vault row to the device: the decrypted record, nothing else. */
  private async prepareVaultRecord(claimed: SubmissionDeliveryRow): Promise<ClaimResult> {
    try {
      if (!claimed.payload_ciphertext || !claimed.payload_iv || !claimed.payload_auth_tag)
        throw new Error('This delivery has no staged payload.');
      const plaintext = this.cipher.decrypt(
        claimed.payload_ciphertext,
        claimed.payload_iv,
        claimed.payload_auth_tag,
        vaultAad(claimed.submission_id),
      );
      const record = JSON.parse(plaintext.toString('utf8')) as VaultSubmissionRecord;
      return { ready: true, target: 'vault', deliveryId: claimed.id, record };
    } catch (err) {
      await this.repo.markFailed(
        claimed.id,
        err instanceof Error ? err.message : 'Could not prepare this delivery.',
      );
      throw err;
    }
  }

  /** Newest delivery state per submission, one entry per destination
   *  (Central = target null, or each Enterprise storage root). Metadata only —
   *  no payload, no error text. A submission with no rows is absent. */
  async latestStatuses(
    submissionIds: string[],
  ): Promise<
    Map<
      string,
      Array<{ target: string | null; status: SubmissionDeliveryStatus; attemptCount: number }>
    >
  > {
    const rows = await this.repo.latestStatusForSubmissions(submissionIds);
    const out = new Map<
      string,
      Array<{ target: string | null; status: SubmissionDeliveryStatus; attemptCount: number }>
    >();
    for (const r of rows) {
      const list = out.get(r.submission_id) ?? [];
      list.push({
        target: r.target_storage_root_id,
        status: r.status,
        attemptCount: r.attempt_count,
      });
      out.set(r.submission_id, list);
    }
    return out;
  }

  /** Claimable metadata only — no payload. */
  async listPending(): Promise<
    Array<{ id: string; formId: string; createdAt: string; attemptCount: number }>
  > {
    const rows = await this.repo.listClaimable(50);
    return rows.map((r) => ({
      id: r.id,
      formId: r.form_id,
      createdAt: r.created_at.toISOString(),
      attemptCount: r.attempt_count,
    }));
  }

  /**
   * Atomically claims one vault delivery and hands its decrypted record to
   * the device. A device without a configured vault is told NOT_CONFIGURED
   * when work is waiting, so its status can say "choose a vault folder".
   */
  async claim(deviceId: string, can: DeliveryClaimInput = { vault: false }): Promise<ClaimResult> {
    // Retention sweep for this tenant on every Gateway poll (cheap: indexed,
    // usually zero rows) — failed payloads are not kept indefinitely.
    const purged = await this.repo.purgeExpiredFailedPayloads();
    if (purged > 0) this.logger.log(`Purged ${purged} expired failed delivery payload(s).`);
    if (!can.vault) {
      const waiting = await this.repo.listClaimableFor(1, { vault: true });
      return { ready: false, reason: waiting.length > 0 ? 'NOT_CONFIGURED' : 'NOTHING_PENDING' };
    }
    const target = (await this.repo.listClaimableFor(1, { vault: true }))[0];
    if (!target) return { ready: false, reason: 'NOTHING_PENDING' };
    const claimed = await this.repo.claim(target.id, deviceId);
    if (!claimed) return { ready: false, reason: 'NOTHING_PENDING' }; // lost the race to another claimant
    return this.prepareVaultRecord(claimed);
  }

  async ack(deliveryId: string, deviceId: string): Promise<boolean> {
    const claimed = await this.repo.findClaimedByDevice(deliveryId, deviceId);
    if (!claimed) return false;
    const updated = await this.repo.markDelivered(deliveryId);
    if (updated) this.logger.log(`Submission delivered (delivery=${deliveryId}).`);
    return !!updated;
  }

  async fail(deliveryId: string, deviceId: string, error: string): Promise<boolean> {
    const claimed = await this.repo.findClaimedByDevice(deliveryId, deviceId);
    if (!claimed) return false;
    const updated = await this.repo.markFailed(deliveryId, error);
    if (updated)
      this.logger.warn(
        `Submission delivery failed (delivery=${deliveryId} status=${updated.status}): ${error}`,
      );
    return !!updated;
  }
}

/**
 * The file name of one field's Enterprise copy: unique per submission AND
 * field (labels are not unique within a form), and identical on every retry
 * of the same delivery — which is what lets the agent treat "already exists"
 * as "a previous attempt of this delivery completed" without ever
 * overwriting. Human-readable label first, same sanitizing rule as every
 * writer (sanitizeLabel). A document keeps only its original
 * extension (a long original name could otherwise push the name past the
 * Gateway's length limit); an unusual extension is dropped rather than
 * guessed. Text values are .txt, like the existing value.txt convention.
 */
export function enterpriseCopyFilename(input: {
  submissionId: string;
  fieldId: string;
  label: string;
  originalFilename: string | null;
  /** The extension PROVED from the file's own bytes (consent-uploads.ts:
   *  inspectUpload). When present it wins outright, and originalFilename is
   *  not consulted at all — a respondent chooses neither what their file is
   *  called on the client's disk nor what it claims to be. Absent only for
   *  the legacy upload types, which still fall back to the sanitized
   *  extension below. */
  extension?: string | null;
}): string {
  const base = `${sanitizeLabel(input.label).slice(0, 60)} - ${input.submissionId} - ${input.fieldId}`;
  if (input.extension && /^\.[a-z0-9]{1,10}$/.test(input.extension))
    return `${base}${input.extension}`;
  if (input.originalFilename === null) return `${base}.txt`;
  const dot = input.originalFilename.lastIndexOf('.');
  const ext = dot > 0 ? input.originalFilename.slice(dot).toLowerCase() : '';
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? `${base}${ext}` : base;
}

function sanitizeLabel(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|-]/g, '_')
    // Dots too. No separator survives the line above, so directory traversal
    // was already impossible; but a label of "../.." still left a leading
    // ".." in the stored filename — a name no client should be handed, and
    // one some tools treat specially. Each run of dots becomes one
    // underscore. This also affects an ordinary label like "Photo v1.2",
    // which now stores as "Photo v1_2": a cosmetic change to a filename,
    // and the safer default.
    .replace(/\.+/g, '_')
    .slice(0, 120);
  return cleaned || 'unnamed';
}

export type ClaimResult =
  | { ready: false; reason: 'NOTHING_PENDING' | 'NOT_CONFIGURED' }
  | { ready: true; target: 'vault'; deliveryId: string; record: VaultSubmissionRecord };

/** AAD for a vault payload: bound to its submission and to the vault format,
 *  so a vault ciphertext can never be decrypted as any other kind of row. */
export function vaultAad(submissionId: string): string {
  return `${submissionId}:vault`;
}
