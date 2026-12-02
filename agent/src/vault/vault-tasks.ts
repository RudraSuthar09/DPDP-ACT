/**
 * The Gateway's half of the withdrawal & erasure task loop.
 *
 * For one task it finds every receipt in the vault carrying the task's subject
 * key, then for each targeted purpose record:
 *   - CONSENT purpose  -> ERASED: the files are deleted and the typed values
 *     dropped. record.json stays as a tombstone (file names, sizes and SHA-256
 *     hashes, plus the history) so the vault can show what was erased and when.
 *   - STATUTORY_OR_SERVICE purpose -> HELD: nothing is deleted; the record is
 *     flagged with the hold reason and kept until its retention date.
 * A WITHDRAWAL targets one purpose; an ERASURE targets every purpose.
 *
 * Writes to the vault log (append-only): a WITHDRAWN consent line per record
 * for a withdrawal; one ERASURE_REQUESTED line for an erasure. A task file in
 * 04_requests_and_breaches/tasks/ is written LAST and write-once — its
 * existence means the task is done, so a retry (lost acknowledgement) changes
 * nothing and reports the same outcome.
 */
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import type {
  VaultConsentEventLine,
  VaultErasureLine,
  VaultTask,
  VaultTaskResult,
} from '@dpdp/shared';
import {
  CONSENT_REF_RE,
  EVENTS_FILE,
  PURPOSE_KEY_RE,
  ensureVaultLayout,
  listReceipts,
  vaultPath,
} from './vault-store';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBJECT_RE = /^[0-9a-f]{64}$/;

export interface VaultTaskOutcome extends VaultTaskResult {
  alreadyDone: boolean;
}

interface PurposeRecordFile {
  consentRefId: string;
  purposeId: string;
  purposeKey: string;
  legalBasis: string;
  status: string;
  statutoryHoldReason: string | null;
  retentionUntil: string | null;
  values: unknown[];
  files: Array<{ storedFilename: string; [k: string]: unknown }>;
  history: Array<Record<string, unknown>>;
  [k: string]: unknown;
}

export function validateTask(task: VaultTask): void {
  if (!task || !UUID_RE.test(task.id)) throw new Error('VAULT_TASK_INVALID');
  if (task.kind !== 'WITHDRAWAL' && task.kind !== 'ERASURE') throw new Error('VAULT_TASK_INVALID');
  if (!SUBJECT_RE.test(task.subjectKey)) throw new Error('VAULT_TASK_INVALID');
  if (task.kind === 'WITHDRAWAL' && !(task.purposeId && UUID_RE.test(task.purposeId)))
    throw new Error('VAULT_TASK_INVALID');
}

export async function applyVaultTask(
  root: string,
  task: VaultTask,
  now = new Date(),
): Promise<VaultTaskOutcome> {
  validateTask(task);
  await ensureVaultLayout(root);
  const at = now.toISOString();
  const tasksDir = vaultPath(root, '04_requests_and_breaches', 'tasks');
  await mkdir(tasksDir, { recursive: true });
  const taskFile = vaultPath(root, '04_requests_and_breaches', 'tasks', `${task.id}.json`);
  try {
    const done = JSON.parse(await readFile(taskFile, 'utf8')) as { outcome: VaultTaskResult };
    return { ...done.outcome, alreadyDone: true };
  } catch {
    // Not done yet.
  }

  const receipts = (await listReceipts(root)).filter((r) => r.subjectKey === task.subjectKey);
  let recordsMatched = 0;
  let purposesErased = 0;
  let purposesHeld = 0;
  let filesRemoved = 0;
  const holdReasons = new Set<string>();
  let retainUntil: string | null = null;
  const withdrawnLines: VaultConsentEventLine[] = [];

  for (const receipt of receipts) {
    if (!CONSENT_REF_RE.test(receipt.consentRefId)) continue;
    for (const p of receipt.purposes) {
      if (!p.recordFolder || !PURPOSE_KEY_RE.test(p.purposeKey)) continue;
      if (task.kind === 'WITHDRAWAL' && p.purposeId !== task.purposeId) continue;
      const recordPath = vaultPath(
        root,
        '03_purpose_records',
        p.purposeKey,
        receipt.consentRefId,
        'record.json',
      );
      let record: PurposeRecordFile;
      try {
        record = JSON.parse(await readFile(recordPath, 'utf8')) as PurposeRecordFile;
      } catch {
        continue; // folder missing or damaged — nothing to act on
      }
      recordsMatched += 1;

      if (record.legalBasis === 'STATUTORY_OR_SERVICE') {
        const reason = record.statutoryHoldReason || 'Required for service / by law.';
        holdReasons.add(reason);
        const until = record.retentionUntil ? record.retentionUntil.slice(0, 10) : null;
        if (until && (!retainUntil || until > retainUntil)) retainUntil = until;
        purposesHeld += 1;
        if (record.status !== 'HELD') {
          record.status = 'HELD';
          record.history = [
            ...(record.history ?? []),
            {
              at,
              status: 'HELD',
              taskId: task.id,
              note: `${task.kind === 'ERASURE' ? 'Erasure' : 'Withdrawal'} requested — kept: ${reason}`,
            },
          ];
          await writeFile(recordPath, JSON.stringify(record, null, 2));
        }
        continue;
      }

      // CONSENT purpose: erase the data, keep a tombstone.
      if (record.status !== 'ERASED') {
        for (const file of record.files ?? []) {
          try {
            await rm(
              vaultPath(
                root,
                '03_purpose_records',
                p.purposeKey,
                receipt.consentRefId,
                String(file.storedFilename),
              ),
              { force: true },
            );
            filesRemoved += 1;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          }
        }
        record.values = [];
        record.files = (record.files ?? []).map((f) => ({ ...f, erasedAt: at }));
        record.status = 'ERASED';
        record.history = [
          ...(record.history ?? []),
          {
            at,
            status: 'ERASED',
            taskId: task.id,
            note:
              task.kind === 'WITHDRAWAL'
                ? 'Consent withdrawn — data erased.'
                : 'Erasure requested — data erased.',
          },
        ];
        await writeFile(recordPath, JSON.stringify(record, null, 2));
      }
      purposesErased += 1;
      if (task.kind === 'WITHDRAWAL') {
        withdrawnLines.push({
          type: 'CONSENT_EVENT',
          eventId: task.consentEventId,
          status: 'WITHDRAWN',
          consentRefId: receipt.consentRefId,
          subjectKey: task.subjectKey,
          purposeId: p.purposeId,
          purposeKey: p.purposeKey,
          noticeVersionId: String(record['noticeVersionId'] ?? ''),
          language: receipt.language,
          captureChannel: receipt.captureChannel,
          occurredAt: task.requestedAt,
          writtenAt: at,
        });
      }
    }
  }

  const status: VaultTaskResult['status'] =
    purposesHeld > 0 ? 'HELD_BY_STATUTORY_LAW' : 'COMPLETED';
  const outcome: VaultTaskResult = {
    status,
    holdReason: purposesHeld > 0 ? [...holdReasons].join(' ').slice(0, 500) : null,
    retainUntil: purposesHeld > 0 ? retainUntil : null,
    recordsMatched,
    purposesErased,
    purposesHeld,
    filesRemoved,
  };

  // Vault log (append-only).
  const lines: Array<VaultConsentEventLine | VaultErasureLine> = [...withdrawnLines];
  if (task.kind === 'ERASURE') {
    lines.push({
      type: 'ERASURE_REQUESTED',
      taskId: task.id,
      subjectKey: task.subjectKey,
      requestReference: task.requestReference,
      requestedAt: task.requestedAt,
      outcome: status,
      purposesErased,
      purposesHeld,
      retainUntil: outcome.retainUntil,
      writtenAt: at,
    });
  }
  if (lines.length > 0) {
    await appendFile(
      vaultPath(root, '01_consent_records', EVENTS_FILE),
      lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    );
  }

  // Task record — last, write-once: its existence means "done".
  await writeFile(
    taskFile,
    JSON.stringify(
      {
        taskId: task.id,
        kind: task.kind,
        subjectKey: task.subjectKey,
        purposeId: task.purposeId,
        requestReference: task.requestReference,
        requestedAt: task.requestedAt,
        completedAt: at,
        outcome,
      },
      null,
      2,
    ),
    { flag: 'wx' },
  ).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EEXIST') throw err;
  });
  return { ...outcome, alreadyDone: false };
}
