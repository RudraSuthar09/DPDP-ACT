/**
 * Software updates of the locally installed DPDP software, through the
 * installed DPDP Platform app's narrow bridge (window.dpdpUpdates —
 * desktop/src/storage-preload.js → client-updates/electron-updates.js). The
 * desktop main process answers only this origin's top frame. Nothing installs
 * silently: the app downloads the DPDP Platform installer, verifies it against
 * the signed release, and (installLatest) opens the normal Setup wizard, which
 * asks Windows for permission itself. Gateway updates are installed from DPDP
 * Gateway Setup. Absent in a plain browser tab and in desktop apps older than
 * 1.2.0; apps up to 1.2.5 expose only the retired silent install(), which
 * this page no longer uses.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export type ComponentName = 'desktop' | 'gateway';

export interface ComponentUpdate {
  component: ComponentName;
  displayName: string;
  installed: string | null;
  latest: string | null;
  notes: string;
  updateAvailable: boolean;
  required: boolean;
}

export interface UpdateBusy {
  phase: string;
  component?: ComponentName | null;
  received?: number;
  total?: number;
  message?: string;
}

export interface UpdateResultItem {
  component: ComponentName;
  from?: string | null;
  to?: string | null;
  outcome: 'updated' | 'failed' | 'pending';
  rolledBack?: boolean;
  reconnected?: boolean | null;
  rollbackError?: string;
}

export interface UpdateResult {
  /** Current apps: downloaded | installer-started | failed. Older apps: done | rolled-back | cancelled too. */
  state: 'downloaded' | 'installer-started' | 'done' | 'failed' | 'rolled-back' | 'cancelled';
  message?: string;
  component?: ComponentName | null;
  version?: string;
  results?: UpdateResultItem[];
  finishedAt?: string;
}

export interface UpdateState {
  canInstall: boolean;
  appVersion: string | null;
  release: { version: string; notes: string; publishedAt: string } | null;
  components: ComponentUpdate[];
  gateway: {
    running: boolean;
    version: string | null;
    enrolled: boolean;
    connection: string | null;
  } | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  /** Newer apps: the reason in plain language, and whether the last check verified a manifest. */
  lastErrorText?: string | null;
  lastCheckOk?: boolean;
  /** 'test' builds accept only test-signed releases. */
  releaseTrust?: 'test' | 'production';
  busy: UpdateBusy | null;
  lastResult: UpdateResult | null;
  /** Current apps: the last verified installer saved to Downloads. */
  lastDownload?: { component: ComponentName; version: string; fileName: string } | null;
  updatesAvailable: boolean;
  updateRequired: boolean;
}

/**
 * What a failed update check means. Installed apps report a code; older ones
 * (Platform 1.2.x, Gateway 0.2.x) report MANIFEST_UNAVAILABLE for every HTTP
 * failure, which cannot tell "nothing published" from "offline", so it is
 * described as exactly that rather than blamed on the internet connection.
 */
export function updateCheckErrorText(state: UpdateState): string {
  if (state.lastErrorText) return state.lastErrorText;
  switch (state.lastError) {
    case 'NETWORK_UNREACHABLE':
      return 'Could not connect to the DPDP update server. Check this computer’s internet connection (or proxy) and try again.';
    case 'UPDATE_SERVICE_NOT_CONFIGURED':
      return 'The update server has no release information for this application yet. Updates have not been published, so nothing can be installed from here.';
    case 'UPDATE_SERVICE_UNAVAILABLE':
      return 'The DPDP update server is temporarily unavailable. Try again later.';
    case 'MANIFEST_UNAVAILABLE':
      return 'The DPDP update server did not provide release information. Either no update has been published yet or this computer cannot reach the server.';
    case 'MANIFEST_SIGNATURE_INVALID':
    case 'MANIFEST_UNKNOWN_KEY':
      return 'The release information is not signed with a key this application trusts, so it was ignored.';
    case 'MANIFEST_EXPIRED':
      return 'The published release information has expired. Try again later.';
    case 'MANIFEST_REPLAYED':
      return 'The release information is older than what this computer has already seen and was ignored.';
    case 'MANIFEST_INVALID':
      return 'The release information could not be read and was ignored.';
    default:
      return 'The update check failed. Try again later.';
  }
}

interface ActionResult {
  ok: boolean;
  error?: string;
}

interface DesktopUpdatesBridge {
  getState(): Promise<UpdateState>;
  check(): Promise<UpdateState>;
  /** Current apps (after 1.2.5). */
  download?(): Promise<ActionResult>;
  installLatest?(): Promise<ActionResult>;
  showDownloaded?(): Promise<ActionResult>;
}

declare global {
  interface Window {
    dpdpUpdates?: DesktopUpdatesBridge;
  }
}

export function desktopUpdatesBridge(): DesktopUpdatesBridge | null {
  if (typeof window === 'undefined') return null;
  return window.dpdpUpdates ?? null;
}

/** Whether this page runs inside the installed DPDP Platform app at all
 *  (any version: the older apps expose only the storage bridge). */
export function isInsideDesktopApp(): boolean {
  return (
    typeof window !== 'undefined' && !!(window as { electronStorage?: unknown }).electronStorage
  );
}

export function busyText(b: UpdateBusy): string {
  if (b.phase === 'downloading' && b.total) {
    const pct = Math.floor((100 * (b.received ?? 0)) / b.total);
    return `Downloading the DPDP Platform installer — ${pct}%`;
  }
  if (b.phase === 'starting-installer')
    return 'Opening the installer… Windows will ask for permission.';
  if (b.phase === 'checking') return 'Checking the latest release…';
  return b.message ?? 'Working…';
}

/**
 * The bridge's state, refreshed every second while an update runs and every
 * minute otherwise. `available` is false outside the installed app.
 */
export function useDesktopUpdates() {
  const [state, setState] = useState<UpdateState | null>(null);
  const [available] = useState(() => desktopUpdatesBridge() !== null);
  const busyRef = useRef(false);

  const refresh = useCallback(async () => {
    const b = desktopUpdatesBridge();
    if (!b) return;
    try {
      const s = await b.getState();
      busyRef.current = !!s?.busy;
      setState(s);
    } catch {
      // the main process answers with a refusal object; nothing to show
    }
  }, []);

  const check = useCallback(async () => {
    const b = desktopUpdatesBridge();
    if (!b) return;
    const s = await b.check();
    setState(s);
  }, []);

  /** Whether the installed app can download/open its own installer. */
  const [canDownload] = useState(() => typeof desktopUpdatesBridge()?.installLatest === 'function');

  const run = useCallback(
    async (action: 'download' | 'installLatest' | 'showDownloaded'): Promise<ActionResult> => {
      const b = desktopUpdatesBridge();
      const fn = b?.[action];
      if (!b || typeof fn !== 'function')
        return { ok: false, error: 'This version of the DPDP Platform app cannot do this.' };
      busyRef.current = true; // poll progress while it runs
      const r = await fn.call(b);
      await refresh();
      return r;
    },
    [refresh],
  );

  useEffect(() => {
    if (!available) return;
    void refresh();
    let ticks = 0;
    const id = setInterval(() => {
      ticks += 1;
      if (busyRef.current || ticks % 60 === 0) void refresh();
    }, 1000);
    return () => clearInterval(id);
  }, [available, refresh]);

  return { available, canDownload, state, refresh, check, run };
}
