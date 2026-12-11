/**
 * The Gateway's half of the withdrawal & erasure task loop (under the single
 * vault writer lock).
 *
 * For one task it finds every submission in Consent_Register.xlsx carrying the
 * task's subject key, then for each targeted purpose:
 *   - CONSENT purpose  -> ERASED: its documents are deleted from the customer
 *     folder and its answers blanked in Submitted Form Data (the rows stay as
 *     a tombstone: field, file size and SHA-256, status ERASED, erased-at).
 *   - STATUTORY_OR_SERVICE purpose -> HELD: nothing is deleted; the decision is
 *     flagged with the hold reason and kept until its retention date.
 * A WITHDRAWAL targets one purpose; an ERASURE targets every purpose.
 *
 * When nothing of a submission is kept any more, its name, contact and local
 * reference are removed from the Submissions sheet and the customer folder is
 * renamed to the bare Consent ID — the register sync can then never write the
 * name back (it reads names only from this workbook).
 *
 * Erased data must not survive elsewhere either: older workbook backups are
 * purged (a fresh backup of the erased state is written), on-demand exports
 * that contain the person are deleted (they can be regenerated), and a
 * legacy-format copy (unretired legacy folders or the pre-migration archive)
 * gets the same erasure.
 *
 * A file that must be deleted but is open in another program (an export, a
 * document, a backup) leaves the task PENDING: VAULT_FILES_LOCKED is reported
 * instead of "completed", a pseudonymous <id>.pending.json records progress,
 * and the task is retried on every poll (also after a restart).
 *
 * Append-only log lines go to 04_System/consent_events.jsonl; a task file in
 * 04_System/tasks/ is written LAST and write-once — its existence means the
 * task is done, so a retry (lost acknowledgement) changes nothing.
 */
import { readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { VaultTask, VaultTaskResult } from '@dpdp/shared';
import {
  blankRow,
  HISTORY_COLUMNS,
  loadConsentStoreForWrite,
  saveConsentStore,
  type ConsentStore,
} from './consent-workbook';
import { applyLegacyErasure, archiveIo } from './vault-legacy';
import {
  appendEventLines,
  BACKUPS_DIR,
  CUSTOMERS_DIR,
  customerFolderSegments,
  ensureVaultLayout,
  exists,
  EXPORTS_DIR,
  isLockedError,
  SYSTEM_DIR,
  vaultPath,
  withVaultLock,
  writeFileAtomically,
} from './vault-store';
import { LEGACY_EXPORTS_FOLDER } from '@dpdp/shared';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBJECT_RE = /^[0-9a-f]{64}$/;

export interface VaultTaskOutcome extends VaultTaskResult {
  alreadyDone: boolean;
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
  log: (line: string) => void = () => undefined,
): Promise<VaultTaskOutcome> {
  validateTask(task);
  return withVaultLock(root, async () => {
    try {
      return await applyUnlocked(root, task, now, log);
    } catch (err) {
      if ((err as { pended?: boolean }).pended) throw err;
      if (!isLockedError(err)) throw err;
      // Any other file held open (e.g. inside a legacy copy): pending as well.
      await pend(root, task, 0, now.toISOString(), 'A file is open in another program.');
      throw pendedError();
    }
  });
}

async function applyUnlocked(
  root: string,
  task: VaultTask,
  now: Date,
  log: (line: string) => void,
): Promise<VaultTaskOutcome> {
  await ensureVaultLayout(root);
  const at = now.toISOString();
  const taskFile = vaultPath(root, SYSTEM_DIR, 'tasks', `${task.id}.json`);
  try {
    const done = JSON.parse(await readFile(taskFile, 'utf8')) as { outcome: VaultTaskResult };
    return { ...done.outcome, alreadyDone: true };
  } catch {
    // Not done yet.
  }

  const { store } = await loadConsentStoreForWrite(root, log, now);
  const subs = store.submissions.filter((s) => s['Subject Key'] === task.subjectKey);
  let recordsMatched = 0;
  let purposesErased = 0;
  let purposesHeld = 0;
  let filesRemoved = 0;
  let changed = false;
  let newlyErased = 0;
  const erasedRefs = new Set<string>();
  const holdReasons = new Set<string>();
  let retainUntil: string | null = null;
  const withdrawnLines: object[] = [];

  for (const sub of subs) {
    const ref = sub['Consent ID'];
    const folder = customerFolderSegments(sub['Customer Folder'], ref);
    for (const d of store.decisions.filter((x) => x['Consent ID'] === ref && x.Status)) {
      if (task.kind === 'WITHDRAWAL' && d['Purpose ID'] !== task.purposeId) continue;
      recordsMatched += 1;

      if (d['Legal Basis'] === 'STATUTORY_OR_SERVICE') {
        const reason = d['Hold Reason'] || 'Required for service / by law.';
        holdReasons.add(reason);
        const until = d['Retention Until'] ? d['Retention Until'].slice(0, 10) : null;
        if (until && (!retainUntil || until > retainUntil)) retainUntil = until;
        purposesHeld += 1;
        if (d.Status !== 'HELD') {
          d.Status = 'HELD';
          d['Status Date'] = at;
          pushHistory(
            store,
            ref,
            d['Purpose ID'],
            d.Purpose,
            at,
            'HELD',
            task.id,
            `${task.kind === 'ERASURE' ? 'Erasure' : 'Withdrawal'} requested — kept: ${reason}`,
          );
          changed = true;
        }
        continue;
      }

      // CONSENT purpose: erase the answers and documents, keep a tombstone.
      if (d.Status !== 'ERASED') {
        for (const a of store.answers.filter(
          (x) => x['Consent ID'] === ref && x['Purpose ID'] === d['Purpose ID'],
        )) {
          if (a['Document File'] && folder && !a['Erased At']) {
            if (/^[^\\/:*?"<>|]{1,200}$/.test(a['Document File'])) {
              const file = vaultPath(root, ...folder, a['Document File']);
              if (await exists(file)) {
                try {
                  await rm(file, { force: true });
                } catch (err) {
                  if (!isLockedError(err)) throw err;
                  await pend(
                    root,
                    task,
                    filesRemoved,
                    at,
                    'A customer document is open in another program.',
                  );
                  throw pendedError();
                }
                filesRemoved += 1;
              }
            }
          }
          a['Submitted Value'] = '';
          a['Original File Name'] = '';
          a.Status = 'ERASED';
          a['Erased At'] = a['Erased At'] || at;
        }
        d.Status = 'ERASED';
        d['Status Date'] = at;
        pushHistory(
          store,
          ref,
          d['Purpose ID'],
          d.Purpose,
          at,
          'ERASED',
          task.id,
          task.kind === 'WITHDRAWAL'
            ? 'Consent withdrawn — data erased.'
            : 'Erasure requested — data erased.',
        );
        changed = true;
        newlyErased += 1;
        erasedRefs.add(ref);
      }
      purposesErased += 1;
      erasedRefs.add(ref); // also on a retry, so the backup/export purge is re-done
      if (task.kind === 'WITHDRAWAL') {
        withdrawnLines.push({
          type: 'CONSENT_EVENT',
          eventId: task.consentEventId,
          status: 'WITHDRAWN',
          consentRefId: ref,
          subjectKey: task.subjectKey,
          purposeId: d['Purpose ID'],
          purposeKey: d['Purpose Key'],
          noticeVersionId: d['Privacy Notice Version'],
          language: sub.Language,
          captureChannel: sub['Capture Channel'],
          occurredAt: task.requestedAt,
          writtenAt: at,
        });
      }
    }
  }

  // Nothing of a submission kept any more -> remove the identity too.
  const renames: Array<{ from: string; to: string }> = [];
  for (const sub of subs) {
    const ref = sub['Consent ID'];
    const kept = store.decisions.some(
      (d) => d['Consent ID'] === ref && (d.Status === 'ACTIVE' || d.Status === 'HELD'),
    );
    if (sub['Record Status'] === 'ERASED') erasedRefs.add(ref);
    if (kept || sub['Record Status'] === 'ERASED') continue;
    if (!store.decisions.some((d) => d['Consent ID'] === ref && d.Status === 'ERASED')) continue;
    sub['Data Principal Name'] = '';
    sub.Contact = '';
    sub['Local Reference'] = '';
    sub['Record Status'] = 'ERASED';
    changed = true;
    erasedRefs.add(ref);
    const from = sub['Customer Folder'];
    if (from !== ref && customerFolderSegments(from, ref)) {
      renames.push({ from, to: ref });
      sub['Customer Folder'] = ref;
    }
  }
  const done: Array<{ from: string; to: string }> = [];
  try {
    for (const r of renames) {
      const src = vaultPath(root, ...CUSTOMERS_DIR, r.from);
      const dst = vaultPath(root, ...CUSTOMERS_DIR, r.to);
      if ((await exists(src)) && !(await exists(dst))) {
        await rename(src, dst);
        done.push(r);
      }
    }
    // Saved on a retry too (erasedRefs non-empty), so an older backup a
    // previous attempt could not remove is purged now.
    if (changed || erasedRefs.size > 0)
      await saveConsentStore(root, store, {
        purgeBackups: newlyErased > 0 || renames.length > 0 || erasedRefs.size > 0,
        now,
      });
  } catch (err) {
    // Put folders back so the workbook on disk still points at them.
    for (const r of done.reverse()) {
      await rename(
        vaultPath(root, ...CUSTOMERS_DIR, r.to),
        vaultPath(root, ...CUSTOMERS_DIR, r.from),
      ).catch(() => undefined);
    }
    if (isLockedError(err)) {
      await pend(
        root,
        task,
        filesRemoved,
        at,
        'A customer folder or backup is open in another program.',
      );
      throw pendedError();
    }
    throw err;
  }

  // The same erasure on any legacy-format copy, then exports containing the person.
  if (await exists(vaultPath(root, '01_consent_records'))) await applyLegacyErasure(root, task, at);
  for (const archive of await rollbackArchives(root)) {
    await applyLegacyErasure(vaultPath(root, BACKUPS_DIR, archive), task, at, archiveIo);
  }
  if (erasedRefs.size > 0) {
    const { removed, locked } = await purgeExports(root, erasedRefs);
    if (removed > 0)
      log(`[Vault] Removed ${removed} on-demand export(s) that contained erased data.`);
    if (locked > 0) {
      log(
        `[Vault] ${locked} export(s) containing erased data are open in another program — the erasure stays PENDING and is retried automatically once they are closed.`,
      );
      await pend(root, task, filesRemoved, at, `${locked} export(s) open in another program.`);
      throw pendedError();
    }
  }
  const earlier = await readPending(root, task.id);
  filesRemoved += earlier?.filesRemoved ?? 0;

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

  const lines: object[] = [...withdrawnLines];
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
  await appendEventLines(root, lines);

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
  await rm(pendingPath(root, task.id), { force: true });
  return { ...outcome, alreadyDone: false };
}

/**
 * A task that could not finish because a file is open in another program
 * stays PENDING on the platform (the Gateway reports VAULT_FILES_LOCKED, never
 * "completed") and is retried on every poll. This local record (pseudonymous:
 * task id, counts, times — no names or paths) survives restarts and carries the
 * files already removed into the final outcome.
 */
interface PendingErasure {
  taskId: string;
  kind: string;
  firstPendingAt: string;
  lastAttemptAt: string;
  attempts: number;
  filesRemoved: number;
  reason: string;
}

function pendingPath(root: string, taskId: string): string {
  return vaultPath(root, SYSTEM_DIR, 'tasks', `${taskId}.pending.json`);
}

async function readPending(root: string, taskId: string): Promise<PendingErasure | null> {
  try {
    return JSON.parse(await readFile(pendingPath(root, taskId), 'utf8')) as PendingErasure;
  } catch {
    return null;
  }
}

async function pend(
  root: string,
  task: VaultTask,
  filesRemoved: number,
  at: string,
  reason: string,
): Promise<void> {
  const prev = await readPending(root, task.id);
  const next: PendingErasure = {
    taskId: task.id,
    kind: task.kind,
    firstPendingAt: prev?.firstPendingAt ?? at,
    lastAttemptAt: at,
    attempts: (prev?.attempts ?? 0) + 1,
    filesRemoved: (prev?.filesRemoved ?? 0) + filesRemoved,
    reason,
  };
  await writeFileAtomically(pendingPath(root, task.id), Buffer.from(JSON.stringify(next, null, 2)));
}

function pendedError(): Error {
  return Object.assign(new Error('VAULT_FILES_LOCKED'), { pended: true });
}

function pushHistory(
  store: ConsentStore,
  ref: string,
  purposeId: string,
  purpose: string,
  at: string,
  status: string,
  taskId: string,
  note: string,
): void {
  store.history.push({
    ...blankRow(HISTORY_COLUMNS),
    'Consent ID': ref,
    'Purpose ID': purposeId,
    Purpose: purpose,
    At: at,
    Status: status,
    'Task ID': taskId,
    Note: note,
  });
}

export async function rollbackArchives(root: string): Promise<string[]> {
  try {
    return (await readdir(vaultPath(root, BACKUPS_DIR))).filter((n) =>
      /^Pre_Migration_\d{8}-\d{6,9}$/.test(n),
    );
  } catch {
    return [];
  }
}

/**
 * Deletes on-demand exports that contain erased people: their personal
 * packages (folder named after the consent reference) and whole consent
 * register exports (regenerable at any time), in 02_Exports and the legacy
 * 05_exports — plus the obsolete pre-migration copy of the consent workbook.
 */
async function purgeExports(
  root: string,
  refs: Set<string>,
): Promise<{ removed: number; locked: number }> {
  let removed = 0;
  let locked = 0;
  for (const dir of [EXPORTS_DIR, LEGACY_EXPORTS_FOLDER]) {
    let names: string[] = [];
    try {
      names = await readdir(vaultPath(root, dir));
    } catch {
      continue;
    }
    for (const n of names) {
      const personPackage = [...refs].some((ref) =>
        new RegExp(`(^|__)${ref}_\\d{8}-\\d{6}$`).test(n),
      );
      const registerExport = /^consent_register_\d{8}-\d{6}\.(xlsx|csv|pdf)$/.test(n);
      const staleWorkbook = dir === LEGACY_EXPORTS_FOLDER && n === 'Consent_Register.xlsx';
      if (!personPackage && !registerExport && !staleWorkbook) continue;
      try {
        await rm(vaultPath(root, dir, n), { recursive: true, force: true });
        removed += 1;
      } catch (err) {
        if (!isLockedError(err)) throw err;
        locked += 1;
      }
    }
  }
  return { removed, locked };
}
