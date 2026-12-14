// The update manager used by BOTH locally installed apps (DPDP Platform and
// DPDP Gateway Setup) -- one implementation, wired up by each app's main
// process. No Electron import: everything platform-specific is injected, so
// update-core.test.js drives it end to end with a fake release server.
//
// It never installs anything itself. Flow:
//   check()      fetch + verify the signed release manifest (signature,
//                expiry, replay), compare with what is installed here
//   download()   download a component's STANDARD installer into the user's
//                Downloads folder (size + SHA-256 checked against the signed
//                manifest while streaming; a mismatch deletes the file)
//                -- and, for "Install latest version", open it: the normal
//                Setup wizard starts, asks Windows for permission itself, and
//                handles the service, the upgrade in place and recovery.
//                The app then closes so it does not hold files Setup replaces.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const http = require('node:http');
const core = require('./update-core');

const STATE_FILE = 'client-updates-state.json';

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
 *   tmpDir           the user's temp dir (old leftovers are cleaned from it)
 *   downloadsDir     where verified installers are saved (the user's Downloads)
 *   callerComponent  'desktop' | 'gateway' -- whose installer replaces THIS app
 *   canInstall       true in an installed copy (a development copy only downloads)
 *   openInstaller    (file) => Promise<string>   '' when started, else the reason
 *   showInFolder     (file) => void
 *   quitApp          () => void
 *   send             (event) => void   -- progress/status to the UI
 *   readInstalled    () => { desktop, gateway }  (default: registry)
 *   appVersion       this app's own version
 *   probeGateway     () => Promise<{running, version, enrolled, connection}>
 *   trust            optional preloaded trust (tests)
 *   env, now, stallMs, quitDelayMs
 */
function createUpdateController(o) {
  const trust = o.trust || core.loadTrust();
  const env = o.env || process.env;
  const now = o.now || (() => new Date());
  const readInstalled = o.readInstalled || (() => readInstalledVersionsFromRegistry());
  const probeGateway = o.probeGateway || (() => probeGatewayHealth());
  // A download that receives nothing for this long is abandoned.
  const stallMs = o.stallMs || 60 * 1000;
  const quitDelayMs = o.quitDelayMs ?? 1500;
  const statePath = path.join(o.userDataDir, STATE_FILE);

  let manifest = null;
  let lastError = null;
  let lastCheckedAt = null;
  let busy = null; // { phase: 'checking'|'downloading'|'starting-installer', component?, received?, total? }
  let lastResult = null; // { state: 'downloaded'|'installer-started'|'failed', message, component?, version? }
  let lastDownload = null; // { component, version, file }

  function readState() {
    try {
      const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return { lastSequence: Number.isSafeInteger(s.lastSequence) ? s.lastSequence : 0 };
    } catch {
      return { lastSequence: 0 };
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
      canInstall: !!o.canInstall,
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
      lastDownload: lastDownload
        ? {
            component: lastDownload.component,
            version: lastDownload.version,
            fileName: path.basename(lastDownload.file),
          }
        : null,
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

  /** Called once at app start. */
  function start() {
    void core.cleanupTemp(o.tmpDir);
  }

  function fail(code, component) {
    lastResult = {
      state: 'failed',
      code,
      message: describeCode(code),
      component: component || null,
    };
    setBusy(null);
    return { ok: false, code, error: lastResult.message };
  }

  /** SHA-256 of an existing file, or null. */
  async function fileSha256(file) {
    try {
      const hash = require('node:crypto').createHash('sha256');
      await new Promise((resolve, reject) => {
        fs.createReadStream(file)
          .on('data', (c) => hash.update(c))
          .on('end', resolve)
          .on('error', reject);
      });
      return hash.digest('hex');
    } catch {
      return null;
    }
  }

  /**
   * Downloads the verified installer of `component` from the latest signed
   * release. With `launch`, opens it (the normal Setup wizard) and closes
   * this app when that installer replaces this app's own files.
   */
  async function download(component, { launch = false } = {}) {
    if (busy) return { ok: false, code: 'BUSY', error: describeCode('BUSY') };
    if (!core.COMPONENTS.includes(component)) return fail('COMPONENT_UNKNOWN');
    if (launch && !o.canInstall) return fail('NOT_INSTALLED_COPY', component);
    setBusy({ phase: 'checking', component });
    // Always the LATEST signed release information, verified now.
    await check();
    if (!manifest || lastError) return fail(lastError || 'MANIFEST_UNAVAILABLE', component);
    const entry = manifest.components[component];
    if (!entry) return fail('NOT_IN_RELEASE', component);
    const installed = readInstalled()[component];
    if (launch && installed && core.compareVersions(entry.version, installed) <= 0) {
      return fail('NOTHING_TO_UPDATE', component);
    }

    const finalPath = path.join(o.downloadsDir, path.posix.basename(entry.package.file));
    try {
      fs.mkdirSync(o.downloadsDir, { recursive: true });
      // Already downloaded and still intact: reuse it.
      const existing = (await fileSha256(finalPath)) === entry.package.sha256;
      if (!existing) {
        const partial = `${finalPath}.${core.newId()}.partial`;
        const ac = new AbortController();
        let stall = setTimeout(() => ac.abort(), stallMs);
        let lastEmit = 0;
        setBusy({ phase: 'downloading', component, received: 0, total: entry.package.size });
        try {
          await core.downloadPackage({
            fetchImpl: o.fetchImpl,
            url: core.packageUrl(core.effectiveBaseUrl(trust, env), entry.package.file),
            dest: partial,
            size: entry.package.size,
            sha256: entry.package.sha256,
            signal: ac.signal,
            onProgress: (received, total) => {
              clearTimeout(stall);
              stall = setTimeout(() => ac.abort(), stallMs);
              if (received === total || Date.now() - lastEmit > 250) {
                lastEmit = Date.now();
                setBusy({ phase: 'downloading', component, received, total });
              }
            },
          });
        } catch (err) {
          if (ac.signal.aborted && codeOf(err) === 'DOWNLOAD_FAILED')
            throw new core.UpdateError('DOWNLOAD_STALLED');
          throw err;
        } finally {
          clearTimeout(stall);
        }
        fs.rmSync(finalPath, { force: true });
        fs.renameSync(partial, finalPath);
      }
    } catch (err) {
      return fail(codeOf(err), component);
    }
    lastDownload = { component, version: entry.version, file: finalPath };

    if (!launch) {
      lastResult = {
        state: 'downloaded',
        component,
        version: entry.version,
        message: `${core.CATALOG[component].displayName} ${entry.version} was downloaded and verified: ${path.basename(finalPath)} in your Downloads folder.`,
      };
      setBusy(null);
      return { ok: true, file: path.basename(finalPath), version: entry.version };
    }

    setBusy({ phase: 'starting-installer', component });
    let reason = '';
    try {
      reason = (await o.openInstaller(finalPath)) || '';
    } catch (err) {
      reason = (err && err.message) || 'unknown error';
    }
    if (reason) {
      lastResult = {
        state: 'failed',
        code: 'INSTALLER_NOT_STARTED',
        component,
        version: entry.version,
        message: `${describeCode('INSTALLER_NOT_STARTED')} (${reason})`,
      };
      setBusy(null);
      return { ok: false, code: 'INSTALLER_NOT_STARTED', error: lastResult.message };
    }
    lastResult = {
      state: 'installer-started',
      component,
      version: entry.version,
      message: `The ${core.CATALOG[component].displayName} ${entry.version} installer has started. Follow its steps; it upgrades the existing installation in place.`,
    };
    setBusy(null);
    // This app's own files are about to be replaced: close, so Setup never
    // finds them in use. Setup reopens it at the end.
    if (component === o.callerComponent) setTimeout(() => o.quitApp(), quitDelayMs);
    return { ok: true, started: true, version: entry.version };
  }

  function showDownloaded() {
    if (!lastDownload) return { ok: false };
    o.showInFolder(lastDownload.file);
    return { ok: true };
  }

  return { check, download, showDownloaded, snapshot, start, statePath };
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
    case 'BUSY':
      return 'A download is already in progress.';
    case 'COMPONENT_UNKNOWN':
      return 'Unknown component.';
    case 'NOT_INSTALLED_COPY':
      return 'This is not an installed copy of the app, so it cannot start an installer.';
    case 'NOT_IN_RELEASE':
      return 'The latest release does not include this component.';
    case 'DOWNLOAD_STALLED':
      return 'The download stopped making progress. Check the internet connection and try again.';
    case 'INSTALLER_NOT_STARTED':
      return 'Windows did not start the installer. The verified installer is saved in your Downloads folder: open the folder and run it.';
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
