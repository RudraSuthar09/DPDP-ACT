/**
 * Keeps the seven consolidated register workbooks in <vault>\01_Registers current.
 *
 * Every refresh interval: fetch the register snapshot from DPDP (device token;
 * rows without personal values) -> regenerate each workbook whose content
 * changed (vault-registers.ts). A new or edited record in DPDP, or a new
 * submission written into the vault, therefore reaches the workbook within one
 * interval. Failures (offline, workbook open in Excel) are logged with a code
 * and retried on the next tick; the previous workbook stays intact.
 *
 * Log lines carry counts and codes only — never a cell value or a path.
 */
import type { GatewayControlPlaneClient } from '../enrollment';
import { writeRegisterWorkbooks } from './vault-registers';

export const DEFAULT_REGISTER_REFRESH_SECONDS = 30;

/** AGENT_REGISTERS_REFRESH_SECONDS, clamped to 5 s .. 1 h. */
export function registerRefreshSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.AGENT_REGISTERS_REFRESH_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_REGISTER_REFRESH_SECONDS;
  return Math.min(3600, Math.max(5, Math.round(raw)));
}

export interface RegisterSyncOptions {
  client: GatewayControlPlaneClient;
  deviceToken: string;
  vaultRoot: string | null;
  intervalSeconds: number;
  log: (line: string) => void;
}

/** Starts the loop; returns a stop function. Never throws out of the loop. */
export function startRegisterSync(
  options: RegisterSyncOptions,
): (() => void) & { runNow: () => Promise<void> } {
  const lastWritten = new Map<string, string>();
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let lastError: string | null = null;

  const tick = async (): Promise<void> => {
    const root = options.vaultRoot;
    const fetchSnapshot = options.client.getRegisterSnapshot;
    if (!root || !fetchSnapshot) return;
    let snapshot;
    try {
      snapshot = await fetchSnapshot.call(options.client, options.deviceToken);
    } catch (err) {
      const code = describe(err);
      if (code !== lastError) {
        options.log(
          `[Registers] Could not fetch the register data from DPDP (will retry): ${code}`,
        );
        lastError = code;
      }
      return;
    }
    try {
      const outcomes = await writeRegisterWorkbooks(
        root,
        snapshot,
        lastWritten,
        new Date(),
        options.log,
      );
      const written = outcomes.filter((o) => o.status === 'written');
      const blocked = outcomes.filter((o) => o.status === 'locked' || o.status === 'failed');
      if (written.length > 0) {
        options.log(
          `[Registers] Updated ${written.map((o) => `${o.fileName} (${o.rows} rows)`).join(', ')}`,
        );
      }
      for (const o of blocked) {
        options.log(
          o.status === 'locked'
            ? `[Registers] ${o.fileName} is open in another program; it will be updated once it is closed.`
            : `[Registers] ${o.fileName} could not be written (${o.error ?? 'WRITE_FAILED'}); will retry.`,
        );
      }
      lastError = null;
    } catch (err) {
      options.log(`[Registers] Workbook update failed (will retry): ${describe(err)}`);
    }
  };

  // One sync at a time: a "sync now" while a tick is running waits for it,
  // then runs once more (so it sees the change that prompted it).
  let running: Promise<void> = Promise.resolve();
  const runNow = (): Promise<void> => {
    running = running.then(() => tick().catch(() => undefined));
    return running;
  };

  const run = (): void => {
    runNow()
      .catch((err: unknown) => options.log(`[Registers] Unexpected error: ${describe(err)}`))
      .finally(() => {
        if (stopped) return;
        timer = setTimeout(run, options.intervalSeconds * 1000);
        timer.unref?.();
      });
  };
  run();

  return Object.assign(
    () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    { runNow },
  );
}

function describe(err: unknown): string {
  const code = (err as { code?: unknown; status?: unknown }).code;
  if (typeof code === 'string' && /^[A-Z_]{3,40}$/.test(code)) return code;
  const status = (err as { status?: unknown }).status;
  if (typeof status === 'number') return `HTTP_${status}`;
  if (err instanceof Error && /^[A-Z_]{3,60}$/.test(err.message)) return err.message;
  return 'ERROR';
}
