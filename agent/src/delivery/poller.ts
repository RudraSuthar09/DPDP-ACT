/**
 * The submission delivery poller — the client half of the cloud relay queue
 * (backend/src/modules/delivery). Runs as part of the Gateway service, so
 * submissions keep arriving in the vault with no app open.
 *
 * Loop, every pollIntervalSeconds: claim ONE pending vault record (atomic,
 * decrypted only in memory on the backend) -> write it into the local vault
 * (vault-store.ts) -> ack on success, or fail with a SANITIZED code (never a
 * field value, never an OS path) so it is retried rather than lost.
 *
 * Then the withdrawal & erasure tasks (vault-tasks.ts), AFTER the deliveries,
 * so a submission that arrived while this Gateway was offline is in the vault
 * before an erasure that came later is applied to it.
 *
 * Log lines carry ids, the consent reference and counts only — never a field
 * value or document content.
 */
import type { GatewayControlPlaneClient } from '../enrollment';
import { writeVaultSubmission } from '../vault/vault-store';
import { applyVaultTask } from '../vault/vault-tasks';

/** Per poll tick, drain up to this many claims before waiting for the next
 *  tick — so a backlog (submissions collected while this Gateway was offline)
 *  clears quickly instead of one-per-interval. */
const MAX_CLAIMS_PER_TICK = 10;

export interface DeliveryPollerOptions {
  client: GatewayControlPlaneClient;
  deviceToken: string;
  pollIntervalSeconds: number;
  /** The ONE local compliance vault folder (config.json vaultRoot), already
   *  prepared by ensureVaultLayout. Null = not set yet: nothing is claimed. */
  vaultRoot: string | null;
  log: (line: string) => void;
}

/**
 * Starts the poller; returns a stop function. Never throws out of the loop —
 * every failure is logged and retried on the next tick.
 *
 * A RECURSIVE setTimeout, not setInterval: the next tick is scheduled only
 * once the current one (which can drain up to MAX_CLAIMS_PER_TICK records,
 * each a network round-trip) has settled, so two ticks never overlap.
 */
export function startDeliveryPoller(options: DeliveryPollerOptions): () => void {
  let notConfiguredWarned = false;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const tick = async (): Promise<void> => {
    const vaultRoot = options.vaultRoot;
    if (!vaultRoot) {
      if (!notConfiguredWarned) {
        options.log(
          '[Vault] No vault folder is set yet (choose one in Gateway Setup) — pending submissions will wait.',
        );
        notConfiguredWarned = true;
      }
      return;
    }

    for (let i = 0; i < MAX_CLAIMS_PER_TICK; i += 1) {
      const claimed = await options.client
        .claimSubmission(options.deviceToken, { vault: true })
        .catch((err: unknown) => {
          options.log(
            `[Agent] Could not reach the backend to claim a submission (will retry): ${describeError(err)}`,
          );
          return null;
        });
      if (!claimed || !claimed.ready) break; // network error or nothing pending — move on to tasks

      // Idempotent: a retry after a lost acknowledgement finds the receipt
      // already written and changes nothing.
      try {
        const r = await writeVaultSubmission(vaultRoot, claimed.record);
        await options.client.ackSubmission(options.deviceToken, claimed.deliveryId);
        options.log(
          `[Vault] Stored delivery=${claimed.deliveryId} ref=${claimed.record.consentRefId} ` +
            (r.alreadyWritten
              ? 'alreadyWritten=true'
              : `purposes=${r.purposeFolders.length} files=${r.files.length} events=${r.eventsAppended} discardedFields=${r.discardedFields}`),
        );
      } catch (err) {
        const reason = describeWriteError(err);
        options.log(`[Vault] Write failed delivery=${claimed.deliveryId} error=${reason}`);
        await options.client
          .failSubmission(options.deviceToken, claimed.deliveryId, reason)
          .catch((failErr: unknown) =>
            options.log(
              `[Agent] Could not report the failure to the backend: ${describeError(failErr)}`,
            ),
          );
      }
    }

    for (let i = 0; i < MAX_CLAIMS_PER_TICK; i += 1) {
      const claimed = await options.client
        .claimVaultTask(options.deviceToken)
        .catch((err: unknown) => {
          options.log(
            `[Agent] Could not reach the backend to claim a vault task (will retry): ${describeError(err)}`,
          );
          return null;
        });
      if (!claimed || !claimed.ready) return;
      const task = claimed.task;
      try {
        // Idempotent: a retry finds the task file and reports the same outcome.
        const { alreadyDone: _alreadyDone, ...result } = await applyVaultTask(vaultRoot, task);
        await options.client.completeVaultTask(options.deviceToken, task.id, result);
        options.log(
          `[Vault] Task ${task.kind} ${result.status} task=${task.id} records=${result.recordsMatched} ` +
            `erased=${result.purposesErased} held=${result.purposesHeld} filesRemoved=${result.filesRemoved}`,
        );
      } catch (err) {
        const reason = describeWriteError(err);
        options.log(`[Vault] Task failed task=${task.id} error=${reason}`);
        await options.client
          .failVaultTask(options.deviceToken, task.id, reason)
          .catch((failErr: unknown) =>
            options.log(
              `[Agent] Could not report the failure to the backend: ${describeError(failErr)}`,
            ),
          );
      }
    }
  };

  const runTick = (): void => {
    tick()
      .catch((err: unknown) =>
        options.log(`[Agent] Delivery poll tick failed unexpectedly: ${describeError(err)}`),
      )
      .finally(() => {
        if (stopped) return;
        timer = setTimeout(runTick, options.pollIntervalSeconds * 1000);
        timer.unref?.();
      });
  };

  // Runs once immediately (so a backlog starts draining at once), then
  // reschedules itself.
  runTick();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

/** A stable code only (e.g. PERMISSION_DENIED, VAULT_INVALID_RECORD) — a Node
 *  fs error message names the OS path, which never leaves the Gateway. */
export function describeWriteError(err: unknown): string {
  const code = (err as { code?: unknown }).code;
  if (code === 'EACCES' || code === 'EPERM') return 'PERMISSION_DENIED';
  if (typeof code === 'string' && /^[A-Z_]{3,40}$/.test(code)) return code;
  // vault-store's own refusals are fixed codes carried as the message.
  if (err instanceof Error && /^VAULT_[A-Z_]{2,40}$/.test(err.message)) return err.message;
  return 'WRITE_FAILED';
}

/** For local logs only. */
function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
