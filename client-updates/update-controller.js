// The update manager used by BOTH locally installed apps (DPDP Platform and
// DPDP Gateway Setup) -- one implementation, wired up by each app's main
// process. No Electron import: everything platform-specific is injected, so
// update-controller.test.js drives it end to end with a fake release server.
//
// Flow of one update:
//   check()   fetch + verify the signed manifest, remember its sequence,
//             compare with what is installed on this machine
//   install() plan (dependencies, order) -> download each package into a new
//             private temp folder (size + SHA-256 checked while streaming)
//             -> write a request file -> start the non-elevated wrapper that
//             asks Windows (UAC) to run the installed applier
//             -> follow the applier's status file; when the applier is about
//             to replace THIS app's files it says 'waiting-for-app' and the
//             app quits; the wrapper restarts it afterwards
//   On the next start the app reads the final status and shows the result.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const http = require('node:http');
const core = require('./update-core');

const STATE_FILE = 'client-updates-state.json';
const FINAL_STATES = new Set(['done', 'failed', 'rolled-back', 'cancelled']);

/** Installed versions from the Inno Setup uninstall entries (readable by any
 *  user; the 64-bit registry view, where these x64 installers register). */
function readInstalledVersionsFromRegistry(run = spawnSync) {
  const out = {};
  for (const name of core.COMPONENTS) {
    const key = `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${core.CATALOG[name].appId}_is1`;
    out[name] = null;
    try {
      const r = run('reg.exe', ['query', key, '/v', 'DisplayVersion', '/reg:64'], {
        windowsHide: true,
        timeout: 10_000,
        encoding: 'utf8',
      });
      const m = r.status === 0 && /DisplayVersion\s+REG_SZ\s+(\S+)/.exec(r.stdout || '');
      if (m && core.parseVersion(m[1])) out[name] = m[1];
    } catch {
      // not installed / not readable
    }
  }
  return out;
}

/** The Gateway's own loopback status (detailed for a non-browser local caller). */
function probeGatewayHealth(url = 'http://127.0.0.1:7071/health') {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 2000 }, (res) => {
      let data = '';
      res.on('data', (c) => {
        data += c;
        if (data.length > 64 * 1024) req.destroy();
      });
      res.on('end', () => {
        try {
          const h = JSON.parse(data);
          const g = h.gateway || {};
          resolve({
            running: true,
            version: typeof h.agentVersion === 'string' ? h.agentVersion : null,
            enrolled: !!g.enrolled,
            connection: typeof g.heartbeat === 'string' ? g.heartbeat : null,
          });
        } catch {
          resolve({ running: false });
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ running: false });
    });
    req.on('error', () => resolve({ running: false }));
  });
}

/**
 * @param {object} o
 *   fetchImpl        (url, init) => Response   (Electron net.fetch in the apps)
 *   userDataDir      per-user app data dir (state file lives here)
 *   tmpDir           the user's temp dir
 *   callerComponent  'desktop' | 'gateway' -- whose files this app is
 *   applierPath      absolute path of the INSTALLED dpdp-update.ps1, or null
 *                    (a development copy cannot install updates)
 *   relaunch         { exe, appDir } to restart this app after its own update
 *   quitApp          () => void
 *   send             (event) => void   -- progress/status to the UI
 *   readInstalled    () => { desktop, gateway }  (default: registry)
 *   appVersion       this app's own version (shown when not installed)
 *   probeGateway     () => Promise<{running, version, enrolled, connection}>
 *   spawnWrapper     (command) => child   (default: powershell.exe, detached)
 *   trust            optional preloaded trust (tests)
 *   env, now, pollMs
 */
function createUpdateController(o) {
  const trust = o.trust || core.loadTrust();
  const env = o.env || process.env;
  const now = o.now || (() => new Date());
  const pollMs = o.pollMs || 500;
  // No status at all this long after starting the wrapper: it never ran, so
  // Windows was never asked. Then the Windows prompt itself may stay open
  // this long before the app stops waiting (the request is withdrawn first,
  // so a late approval changes nothing).
  const startTimeoutMs = o.startTimeoutMs || 30 * 1000;
  const permissionTimeoutMs = o.permissionTimeoutMs || 10 * 60 * 1000;
  const readInstalled = o.readInstalled || (() => readInstalledVersionsFromRegistry());
  const probeGateway = o.probeGateway || (() => probeGatewayHealth());
  const spawnWrapper =
    o.spawnWrapper ||
    ((command) => {
      // See core.wrapperLaunch: a detached powershell.exe never runs.
      const l = core.wrapperLaunch(command, env.SystemRoot);
      const child = spawn(l.file, l.args, l.options);
      child.unref();
      return child;
    });
  const statePath = path.join(o.userDataDir, STATE_FILE);

  let manifest = null;
  let manifestText = null; // the exact verified envelope, handed to the applier
  let lastError = null;
  let lastCheckedAt = null;
  let busy = null; // { phase, component?, received?, total?, message? }
  let lastResult = null;

  function readState() {
    try {
      const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return {
        lastSequence: Number.isSafeInteger(s.lastSequence) ? s.lastSequence : 0,
        pendingStatusPath: typeof s.pendingStatusPath === 'string' ? s.pendingStatusPath : null,
        lastResult: s.lastResult && typeof s.lastResult === 'object' ? s.lastResult : null,
      };
    } catch {
      return { lastSequence: 0, pendingStatusPath: null, lastResult: null };
    }
  }

  function writeState(patch) {
    const next = { ...readState(), ...patch };
    fs.mkdirSync(o.userDataDir, { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(next));
    return next;
  }

  function emit(event) {
    try {
      o.send(event);
    } catch {
      // window gone
    }
  }

  function setBusy(b) {
    busy = b;
    emit({ type: 'progress', busy });
  }

  async function snapshot() {
    const installed = readInstalled();
    const gateway = installed.gateway ? await probeGateway() : null;
    const summary = core.summarize(manifest, installed);
    return {
      canInstall: !!o.applierPath,
      callerComponent: o.callerComponent,
      appVersion: o.appVersion || null,
      release: manifest
        ? { version: manifest.release, notes: manifest.notes, publishedAt: manifest.publishedAt }
        : null,
      components: summary,
      gateway: gateway
        ? {
            running: gateway.running,
            version: gateway.version || null,
            enrolled: !!gateway.enrolled,
            connection: gateway.connection || null,
          }
        : null,
      lastCheckedAt,
      lastError,
      // Plain-language reason for lastError (null when the last check succeeded).
      lastErrorText: lastError ? describeCode(lastError) : null,
      // True only when the last check fetched AND verified a signed manifest.
      lastCheckOk: !!lastCheckedAt && !lastError && !!manifest,
      // 'test' builds accept only releases signed with the test key.
      releaseTrust: trust.purpose,
      busy,
      lastResult,
      updatesAvailable: summary.some((s) => s.updateAvailable),
      updateRequired: summary.some((s) => s.required),
    };
  }

  async function check() {
    try {
      const url = core.manifestUrl(trust, env);
      const text = await core.fetchManifestText(o.fetchImpl, url);
      const st = readState();
      const m = core.verifyEnvelope(text, trust, { now: now(), minSequence: st.lastSequence });
      manifest = m;
      manifestText = text;
      lastError = null;
      if (m.sequence > st.lastSequence) writeState({ lastSequence: m.sequence });
    } catch (err) {
      lastError = codeOf(err);
    }
    lastCheckedAt = now().toISOString();
    const snap = await snapshot();
    emit({ type: 'state', state: snap });
    return snap;
  }

  /** Called once at app start: picks up the outcome of an update that
   *  restarted this app. */
  function resumeAfterRestart() {
    const st = readState();
    lastResult = st.lastResult;
    if (st.pendingStatusPath) {
      const status = core.readStatus(st.pendingStatusPath);
      if (status && FINAL_STATES.has(status.state)) {
        lastResult = { ...status, finishedAt: status.at || now().toISOString() };
        writeState({ pendingStatusPath: null, lastResult });
        try {
          fs.rmSync(st.pendingStatusPath, { force: true });
        } catch {
          // best effort
        }
      } else if (status) {
        // Still running (the app was restarted early): keep following it.
        follow(st.pendingStatusPath, false);
      }
    }
    void core.cleanupTemp(o.tmpDir);
  }

  function finish(result) {
    lastResult = { ...result, finishedAt: now().toISOString() };
    writeState({ pendingStatusPath: null, lastResult });
    setBusy(null);
    emit({ type: 'result', result: lastResult });
  }

  function follow(statusPath, closesThisApp, requestPath = null) {
    let quitting = false;
    const startedAt = Date.now();
    let askingSince = null;
    const giveUp = (message) => {
      clearInterval(timer);
      // Withdraw the request: an applier approved after this point finds
      // nothing to do and changes nothing.
      if (requestPath) {
        try {
          fs.rmSync(requestPath, { force: true });
        } catch {
          // best effort
        }
      }
      finish({ state: 'failed', message });
    };
    const timer = setInterval(() => {
      const status = core.readStatus(statusPath);
      if (!status) {
        if (Date.now() - startedAt > startTimeoutMs) {
          giveUp(
            'The update could not be started: Windows was not asked for permission. Nothing was changed. Try again.',
          );
        }
        return;
      }
      if (status.state === 'permission') {
        if (askingSince === null) askingSince = Date.now();
        else if (Date.now() - askingSince > permissionTimeoutMs) {
          giveUp(
            'Windows permission was not given in time. Nothing was changed. Click Update to ask again.',
          );
          return;
        }
      }
      if (FINAL_STATES.has(status.state)) {
        clearInterval(timer);
        try {
          fs.rmSync(statusPath, { force: true });
        } catch {
          // best effort
        }
        finish(status);
        return;
      }
      setBusy({
        phase: status.state,
        component: status.component || null,
        message: status.message || '',
      });
      if (status.state === 'waiting-for-app' && closesThisApp && !quitting) {
        quitting = true;
        clearInterval(timer);
        o.quitApp();
      }
    }, pollMs);
    if (timer.unref) timer.unref();
    return timer;
  }

  async function install(requested) {
    if (busy) return { ok: false, error: 'An update is already in progress.' };
    if (!o.applierPath) {
      return { ok: false, error: 'Updates can only be installed in an installed copy of the app.' };
    }
    if (!manifest) await check();
    if (!manifest) return { ok: false, error: describeCode(lastError) };
    let steps;
    try {
      steps = core.planUpdates(manifest, readInstalled(), requested === 'all' ? 'all' : requested);
    } catch (err) {
      return { ok: false, error: describeCode(codeOf(err)), code: codeOf(err) };
    }
    const base = core.effectiveBaseUrl(trust, env);
    let dl;
    try {
      dl = await core.createDownloadDir(o.tmpDir);
      const packages = {};
      for (const step of steps) {
        const url = core.packageUrl(base, step.package.file);
        const dest = path.join(dl.dir, path.posix.basename(step.package.file));
        setBusy({
          phase: 'downloading',
          component: step.component,
          received: 0,
          total: step.package.size,
        });
        let lastEmit = 0;
        await core.downloadPackage({
          fetchImpl: o.fetchImpl,
          url,
          dest,
          size: step.package.size,
          sha256: step.package.sha256,
          onProgress: (received, total) => {
            if (received === total || Date.now() - lastEmit > 250) {
              lastEmit = Date.now();
              setBusy({ phase: 'downloading', component: step.component, received, total });
            }
          },
        });
        packages[step.component] = dest;
      }
      const closesThisApp = steps.some((s) => s.component === o.callerComponent);
      // The applier re-verifies this exact envelope with its own copy of the key.
      const envelope = manifestText;
      const { requestPath, statusPath } = await core.writeRequest(o.tmpDir, dl.id, {
        envelope,
        components: steps.map((s) => s.component),
        packages,
        callerPid: process.pid,
        callerComponent: o.callerComponent,
      });
      const command = core.buildApplierCommand({
        applierPath: o.applierPath,
        requestPath,
        statusPath,
        relaunch: closesThisApp && o.relaunch ? { ...o.relaunch, callerPid: process.pid } : null,
      });
      writeState({ pendingStatusPath: statusPath });
      setBusy({ phase: 'starting', message: 'Starting the update.' });
      const child = spawnWrapper(command);
      const timer = follow(statusPath, closesThisApp, requestPath);
      if (child && typeof child.on === 'function') {
        child.on('error', () => {
          clearInterval(timer);
          try {
            fs.rmSync(requestPath, { force: true });
          } catch {
            // best effort
          }
          finish({
            state: 'failed',
            message:
              'The update could not be started on this computer. Nothing was changed. Try again.',
          });
        });
      }
      return {
        ok: true,
        steps: steps.map((s) => ({
          component: s.component,
          from: s.from,
          to: s.to,
          dependency: s.dependency,
        })),
      };
    } catch (err) {
      if (dl) fs.rmSync(dl.dir, { recursive: true, force: true });
      setBusy(null);
      const code = codeOf(err);
      return { ok: false, code, error: describeCode(code) };
    }
  }

  return { check, install, snapshot, resumeAfterRestart, statePath };
}

function codeOf(err) {
  return (err && err.code) || 'UPDATE_FAILED';
}

/** Plain-language text for the UI. Never contains a path or a server reply. */
function describeCode(code) {
  switch (code) {
    case 'MANIFEST_SIGNATURE_INVALID':
    case 'MANIFEST_UNKNOWN_KEY':
      return 'The release information is not signed by DPDP and was ignored.';
    case 'MANIFEST_REPLAYED':
      return 'The release information is older than what this computer has already seen and was ignored.';
    case 'MANIFEST_EXPIRED':
      return 'The release information has expired. Try again later.';
    case 'MANIFEST_INVALID':
      return 'The release information could not be read and was ignored.';
    case 'NETWORK_UNREACHABLE':
      return 'Could not connect to the DPDP update server. Check this computer’s internet connection (or proxy) and try again.';
    case 'UPDATE_SERVICE_NOT_CONFIGURED':
      return 'The update server has no release information for this application yet. Updates have not been published, so nothing can be installed from here.';
    case 'UPDATE_SERVICE_UNAVAILABLE':
      return 'The DPDP update server is temporarily unavailable. Try again later.';
    case 'MANIFEST_UNAVAILABLE':
      return 'Could not get the release information from the DPDP update server. Try again later.';
    case 'DOWNLOAD_FAILED':
      return 'The update could not be downloaded. Check the internet connection and try again.';
    case 'PACKAGE_HASH_MISMATCH':
    case 'PACKAGE_SIZE_MISMATCH':
      return 'The downloaded update did not match the published release and was deleted. Nothing was installed.';
    case 'NOTHING_TO_UPDATE':
      return 'Everything is already up to date.';
    case 'DEPENDENCY_UNAVAILABLE':
      return 'This update needs another component that is not available yet.';
    case null:
    case undefined:
      return '';
    default:
      return 'The update check failed. Try again later.';
  }
}

module.exports = {
  createUpdateController,
  readInstalledVersionsFromRegistry,
  probeGatewayHealth,
  describeCode,
};
