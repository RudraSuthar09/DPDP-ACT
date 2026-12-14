// DPDP client software updates -- the ONE shared update core.
//
// Used by both locally installed Electron apps (desktop/ = DPDP Platform,
// gateway-app/ = DPDP Gateway Setup). Pure Node: no Electron dependency, so it
// is unit-tested directly (update-core.test.js). The privileged half -- the
// part that actually installs anything -- is dpdp-update.ps1 (elevated, UAC),
// which re-verifies everything this file checks and trusts nothing from it.
//
// What a release is:
//   <baseUrl><channel>/manifest.json   a SIGNED envelope (see verifyEnvelope)
//   <baseUrl>packages/<component>/<version>/<file>.exe
// The envelope's payload lists each client component's version, minimum
// supported version, compatibility requirements, package path, size and
// SHA-256. The signature (RSA PKCS#1 v1.5, SHA-256) is checked against the
// public key shipped inside the app (release-public-key.json). The private
// key exists only in the release workflow's protected secret.
//
// Security properties enforced here (and again by the applier):
//   - manifest authenticity (signature) before JSON.parse of the payload;
//   - replay: a manifest's sequence must not be lower than the highest this
//     machine has already accepted; expired manifests are refused;
//   - downgrade: a component is only offered when its version is HIGHER than
//     the installed one;
//   - location: package paths are confined to <baseUrl>packages/, HTTPS only,
//     no redirects to elsewhere (the caller's fetch uses redirect:'error');
//   - integrity: size and SHA-256 are checked while downloading; a mismatch
//     deletes the file.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const CATALOG = require('./components.json');
const COMPONENTS = Object.freeze(
  Object.keys(CATALOG).sort((a, b) => CATALOG[a].order - CATALOG[b].order),
);

const ENVELOPE_FORMAT = 'dpdp-signed-manifest-1';
const MANIFEST_SCHEMA = 1;
const MANIFEST_PRODUCT = 'dpdp-client';
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_PACKAGE_BYTES = 1024 * 1024 * 1024;
const VERSION_RE = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const PACKAGE_FILE_RE =
  /^packages\/([a-z]+)\/(\d+\.\d+\.\d+)\/([A-Za-z0-9][A-Za-z0-9._-]{0,120}\.exe)$/;
const REQUEST_FILE_RE = /^dpdp-update-request-[0-9a-f]{32}\.json$/;
const DOWNLOAD_DIR_RE = /^dpdp-update-[0-9a-f]{32}$/;

class UpdateError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

// --- versions ----------------------------------------------------------------

function parseVersion(v) {
  if (typeof v !== 'string') return null;
  const m = VERSION_RE.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** -1 / 0 / 1; throws on an invalid version (callers validate first). */
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) throw new UpdateError('VERSION_INVALID');
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

// --- trust material ----------------------------------------------------------

/**
 * Loads the public key + release location shipped beside this file. `dir`
 * is always this module's own directory in the apps (never caller input).
 */
function loadTrust(dir = __dirname) {
  const keyFile = JSON.parse(fs.readFileSync(path.join(dir, 'release-public-key.json'), 'utf8'));
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'release-config.json'), 'utf8'));
  if (
    !keyFile ||
    keyFile.kty !== 'RSA' ||
    typeof keyFile.n !== 'string' ||
    typeof keyFile.e !== 'string'
  ) {
    throw new UpdateError('TRUST_KEY_INVALID');
  }
  if (typeof keyFile.keyId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(keyFile.keyId)) {
    throw new UpdateError('TRUST_KEY_INVALID');
  }
  const publicKey = crypto.createPublicKey({
    key: { kty: 'RSA', n: keyFile.n, e: keyFile.e },
    format: 'jwk',
  });
  if (publicKey.asymmetricKeyDetails.modulusLength < 3072)
    throw new UpdateError('TRUST_KEY_TOO_SMALL');
  const baseUrl = checkBaseUrl(config.baseUrl, false);
  if (!baseUrl) throw new UpdateError('TRUST_CONFIG_INVALID');
  if (typeof config.channel !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(config.channel)) {
    throw new UpdateError('TRUST_CONFIG_INVALID');
  }
  return {
    publicKey,
    keyId: keyFile.keyId,
    purpose: keyFile.purpose === 'production' ? 'production' : 'test',
    baseUrl,
    channel: config.channel,
  };
}

/** https only (http only to loopback, and only when allowLoopbackHttp). Must
 *  end in '/', no credentials, query or fragment. */
function checkBaseUrl(raw, allowLoopbackHttp) {
  if (typeof raw !== 'string') return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !(allowLoopbackHttp && loopback && u.protocol === 'http:'))
    return null;
  if (u.username || u.password || u.search || u.hash || !u.pathname.endsWith('/')) return null;
  return u.href;
}

/**
 * The release location actually used. A TEST build (purpose:'test' key) may
 * be pointed at a local test server with DPDP_UPDATE_TEST_BASE_URL; a
 * production build ignores that variable completely.
 */
function effectiveBaseUrl(trust, env = process.env) {
  if (trust.purpose === 'test' && env.DPDP_UPDATE_TEST_BASE_URL) {
    const override = checkBaseUrl(env.DPDP_UPDATE_TEST_BASE_URL, true);
    if (override) return override;
  }
  return trust.baseUrl;
}

function manifestUrl(trust, env) {
  return `${effectiveBaseUrl(trust, env)}${trust.channel}/manifest.json`;
}

// --- manifest ----------------------------------------------------------------

/**
 * Verifies the signed envelope and returns the parsed payload. The payload is
 * parsed only AFTER its signature verified, from the exact signed bytes.
 */
function verifyEnvelope(text, trust, { now = new Date(), minSequence = 0 } = {}) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_MANIFEST_BYTES) {
    throw new UpdateError('MANIFEST_INVALID');
  }
  let env;
  try {
    env = JSON.parse(text);
  } catch {
    throw new UpdateError('MANIFEST_INVALID');
  }
  if (
    !env ||
    env.format !== ENVELOPE_FORMAT ||
    env.algorithm !== 'RS256' ||
    typeof env.payload !== 'string' ||
    typeof env.signature !== 'string'
  ) {
    throw new UpdateError('MANIFEST_INVALID');
  }
  if (env.keyId !== trust.keyId) throw new UpdateError('MANIFEST_UNKNOWN_KEY');
  const payload = Buffer.from(env.payload, 'base64');
  const signature = Buffer.from(env.signature, 'base64');
  const ok = crypto.verify(
    'sha256',
    payload,
    { key: trust.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
    signature,
  );
  if (!ok) throw new UpdateError('MANIFEST_SIGNATURE_INVALID');
  let manifest;
  try {
    manifest = JSON.parse(payload.toString('utf8'));
  } catch {
    throw new UpdateError('MANIFEST_INVALID');
  }
  validateManifest(manifest, trust, now);
  if (manifest.sequence < minSequence) throw new UpdateError('MANIFEST_REPLAYED');
  return manifest;
}

function validateManifest(m, trust, now) {
  const fail = (detail) => {
    throw new UpdateError('MANIFEST_INVALID', `Release manifest rejected: ${detail}`);
  };
  if (!m || typeof m !== 'object') fail('not an object');
  if (m.schema !== MANIFEST_SCHEMA) fail('schema');
  if (m.product !== MANIFEST_PRODUCT) fail('product');
  if (m.channel !== trust.channel) fail('channel');
  if (!Number.isSafeInteger(m.sequence) || m.sequence < 1) fail('sequence');
  if (!parseVersion(m.release)) fail('release');
  const published = Date.parse(m.publishedAt);
  const expires = Date.parse(m.expiresAt);
  if (!Number.isFinite(published) || !Number.isFinite(expires) || expires <= published)
    fail('dates');
  if (now.getTime() > expires) throw new UpdateError('MANIFEST_EXPIRED');
  if (typeof m.notes !== 'string' || m.notes.length > 20000) fail('notes');
  if (!m.components || typeof m.components !== 'object') fail('components');
  for (const [name, c] of Object.entries(m.components)) {
    if (!CATALOG[name]) fail(`unknown component ${name}`);
    if (!c || typeof c !== 'object') fail(name);
    if (!parseVersion(c.version) || !parseVersion(c.minimumVersion)) fail(`${name} version`);
    if (compareVersions(c.minimumVersion, c.version) > 0) fail(`${name} minimumVersion`);
    if (typeof c.notes !== 'string' || c.notes.length > 20000) fail(`${name} notes`);
    if (c.rollback !== 'safe' && c.rollback !== 'unsafe') fail(`${name} rollback`);
    const p = c.package;
    if (!p || typeof p !== 'object') fail(`${name} package`);
    const fm = PACKAGE_FILE_RE.exec(p.file || '');
    if (!fm || fm[1] !== name || fm[2] !== c.version) fail(`${name} package path`);
    if (!new RegExp(CATALOG[name].packagePattern).test(fm[3])) fail(`${name} package name`);
    if (!Number.isSafeInteger(p.size) || p.size < 1 || p.size > MAX_PACKAGE_BYTES)
      fail(`${name} size`);
    if (!SHA256_RE.test(p.sha256 || '')) fail(`${name} sha256`);
    if (c.requires !== undefined) {
      if (!c.requires || typeof c.requires !== 'object') fail(`${name} requires`);
      for (const [dep, min] of Object.entries(c.requires)) {
        if (!CATALOG[dep] || dep === name || !parseVersion(min)) fail(`${name} requires ${dep}`);
      }
    }
  }
}

// --- planning ----------------------------------------------------------------

/**
 * What can / must be updated on THIS machine.
 *
 * `installed` maps component -> installed version or null (not installed).
 * A component that is not installed is never installed by the updater: a
 * SaaS-only machine without the Gateway never receives it.
 *
 * Returns one entry per catalog component:
 *   { component, installed, latest, updateAvailable, required, blockedReason }
 * where `required` = installed version is below the release's minimumVersion
 * (the platform no longer supports it).
 */
function summarize(manifest, installed) {
  return COMPONENTS.map((name) => {
    const c = manifest ? manifest.components[name] : undefined;
    const inst = installed[name] && parseVersion(installed[name]) ? installed[name] : null;
    const out = {
      component: name,
      displayName: CATALOG[name].displayName,
      installed: inst,
      latest: c ? c.version : null,
      notes: c ? c.notes : '',
      updateAvailable: false,
      required: false,
    };
    if (c && inst) {
      out.updateAvailable = compareVersions(c.version, inst) > 0;
      out.required = compareVersions(inst, c.minimumVersion) < 0;
    }
    return out;
  });
}

/**
 * Resolves the ordered install plan for `requested` ('all' or a list).
 * Dependencies: if a requested component `requires` a newer version of
 * another INSTALLED component, that one is added (and installed first, by
 * catalog order). If it requires a component that is not installed, it is
 * not a blocker (the requirement only applies where both exist).
 */
function planUpdates(manifest, installed, requested) {
  const summary = summarize(manifest, installed);
  const byName = Object.fromEntries(summary.map((s) => [s.component, s]));
  const wanted = new Set(
    requested === 'all'
      ? summary.filter((s) => s.updateAvailable).map((s) => s.component)
      : (Array.isArray(requested) ? requested : []).filter((n) => CATALOG[n]),
  );
  for (const n of wanted) {
    if (!byName[n].updateAvailable)
      throw new UpdateError('NOTHING_TO_UPDATE', `${n} is already up to date.`);
  }
  // Dependencies (one level is enough with two components, but loop to a fixpoint anyway).
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of [...wanted]) {
      const reqs = manifest.components[n].requires || {};
      for (const [dep, min] of Object.entries(reqs)) {
        const d = byName[dep];
        if (!d.installed) continue;
        if (compareVersions(d.installed, min) >= 0) continue;
        if (!d.latest || compareVersions(d.latest, min) < 0) {
          throw new UpdateError(
            'DEPENDENCY_UNAVAILABLE',
            `${n} needs ${dep} ${min}, which is not in this release.`,
          );
        }
        if (!wanted.has(dep)) {
          wanted.add(dep);
          grew = true;
        }
      }
    }
  }
  const steps = COMPONENTS.filter((n) => wanted.has(n)).map((n) => ({
    component: n,
    from: byName[n].installed,
    to: manifest.components[n].version,
    package: manifest.components[n].package,
    dependency: requested !== 'all' && !(Array.isArray(requested) && requested.includes(n)),
  }));
  if (steps.length === 0) throw new UpdateError('NOTHING_TO_UPDATE');
  return steps;
}

// --- downloads -----------------------------------------------------------------

/** The package URL, confined to <base>packages/. */
function packageUrl(baseUrl, file) {
  if (!PACKAGE_FILE_RE.test(file)) throw new UpdateError('PACKAGE_PATH_INVALID');
  const url = new URL(file, baseUrl);
  if (!url.href.startsWith(`${baseUrl}packages/`)) throw new UpdateError('PACKAGE_PATH_INVALID');
  return url.href;
}

/**
 * Streams `url` to `dest`, checking size and SHA-256 as it goes. `fetchImpl`
 * is Electron's net.fetch in the apps (system proxy aware) or global fetch in
 * tests; it is always called with redirect:'error'. On ANY failure the
 * partial file is deleted.
 */
async function downloadPackage({ fetchImpl, url, dest, size, sha256, onProgress, signal }) {
  let handle;
  try {
    const res = await fetchImpl(url, { redirect: 'error', cache: 'no-store', signal });
    if (!res.ok || !res.body) throw new UpdateError('DOWNLOAD_FAILED', `HTTP ${res.status}`);
    handle = await fsp.open(dest, 'wx');
    const hash = crypto.createHash('sha256');
    let received = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > size) throw new UpdateError('PACKAGE_SIZE_MISMATCH');
      hash.update(value);
      await handle.write(value);
      if (onProgress) onProgress(received, size);
    }
    await handle.sync();
    await handle.close();
    handle = null;
    if (received !== size) throw new UpdateError('PACKAGE_SIZE_MISMATCH');
    if (hash.digest('hex') !== sha256) throw new UpdateError('PACKAGE_HASH_MISMATCH');
    return dest;
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fsp.rm(dest, { force: true }).catch(() => {});
    if (err instanceof UpdateError) throw err;
    throw new UpdateError('DOWNLOAD_FAILED', err && err.message);
  }
}

/**
 * Fetches the manifest text with a size cap. Failures are told apart, so the
 * screen can say what actually happened instead of blaming the connection:
 *   - NETWORK_UNREACHABLE: no HTTP answer at all (offline, DNS, TLS, proxy);
 *   - UPDATE_SERVICE_NOT_CONFIGURED: the server answered that there is no
 *     release information at this address (404/403/410 — e.g. S3
 *     NoSuchBucket, or nothing published yet);
 *   - UPDATE_SERVICE_UNAVAILABLE: the server answered with an error (5xx,
 *     429, anything else).
 */
async function fetchManifestText(fetchImpl, url) {
  let res;
  try {
    res = await fetchImpl(url, { redirect: 'error', cache: 'no-store' });
  } catch (err) {
    throw new UpdateError('NETWORK_UNREACHABLE', err && err.message);
  }
  if (!res.ok) {
    const notThere = res.status === 404 || res.status === 403 || res.status === 410;
    throw new UpdateError(
      notThere ? 'UPDATE_SERVICE_NOT_CONFIGURED' : 'UPDATE_SERVICE_UNAVAILABLE',
      `HTTP ${res.status}`,
    );
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_MANIFEST_BYTES) throw new UpdateError('MANIFEST_INVALID');
  return buf.toString('utf8');
}

// --- hand-off to the elevated applier --------------------------------------

function newId() {
  return crypto.randomBytes(16).toString('hex');
}

/** A fresh, private download folder in the user's own temp directory. */
async function createDownloadDir(tmpDir, id = newId()) {
  const dir = path.join(tmpDir, `dpdp-update-${id}`);
  await fsp.mkdir(dir, { recursive: false });
  return { id, dir };
}

/**
 * Writes the request the applier reads: the verified envelope text (the
 * applier re-verifies it), the ordered components, the downloaded package
 * paths, and who asked. Never a secret. Created exclusively ('wx').
 */
async function writeRequest(tmpDir, id, request) {
  const requestPath = path.join(tmpDir, `dpdp-update-request-${id}.json`);
  const statusPath = path.join(tmpDir, `dpdp-update-status-${id}.json`);
  await fsp.writeFile(requestPath, JSON.stringify(request), { flag: 'wx' });
  return { requestPath, statusPath };
}

/** Reads the applier's status file (written by the elevated process). */
function readStatus(statusPath) {
  try {
    const raw = fs.readFileSync(statusPath, 'utf8').replace(/^﻿/, '');
    if (raw.length > 64 * 1024) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function quotePowerShellSingle(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function quoteWindowsArg(value) {
  const s = String(value);
  if (s.length > 0 && !/[\s"]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * The non-elevated PowerShell command that (1) asks Windows (UAC) to run the
 * installed applier with the request file, (2) waits for it, (3) records a
 * UAC refusal in the status file, and (4) optionally relaunches the calling
 * app AS THE USER (this wrapper is not elevated) once the applier is done.
 *
 * Same quoting rules as gateway-app/src/elevated-command.js (PowerShell 5.1
 * joins an array -ArgumentList without quoting, so ONE string is passed).
 */
function buildApplierCommand({ applierPath, requestPath, statusPath, relaunch }) {
  const win = path.win32;
  if (!win.isAbsolute(applierPath) || win.basename(applierPath) !== 'dpdp-update.ps1') {
    throw new UpdateError('APPLIER_PATH_INVALID');
  }
  if (!win.isAbsolute(requestPath) || !REQUEST_FILE_RE.test(win.basename(requestPath))) {
    throw new UpdateError('REQUEST_PATH_INVALID');
  }
  const inner = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    applierPath,
    '-RequestFile',
    requestPath,
  ]
    .map(quoteWindowsArg)
    .join(' ');
  const cancelled = JSON.stringify({
    state: 'cancelled',
    message: 'Windows permission was not granted. Nothing was changed.',
  });
  const failedToStart = JSON.stringify({
    state: 'failed',
    message: 'The update could not be started.',
  });
  // Written FIRST: proof for the app that this wrapper really started and
  // Windows is being asked (the app gives up quickly when it never appears).
  const asking = JSON.stringify({
    state: 'permission',
    message: 'Waiting for Windows permission.',
  });
  // The applier writes its own final status; if it ended without one (it
  // crashed or was stopped), say so instead of leaving the app waiting.
  const stoppedEarly = JSON.stringify({
    state: 'failed',
    message:
      'The update stopped before it finished. Nothing was installed unless the result says so; try again.',
  });
  const writeStatus = (json) =>
    `[IO.File]::WriteAllText(${quotePowerShellSingle(statusPath)}, ${quotePowerShellSingle(json)})`;
  let relaunchCmd = '';
  if (relaunch) {
    if (
      !win.isAbsolute(relaunch.exe) ||
      !win.isAbsolute(relaunch.appDir) ||
      !Number.isSafeInteger(relaunch.callerPid)
    ) {
      throw new UpdateError('RELAUNCH_INVALID');
    }
    // Only when the app really closed for the update (it is still open when
    // the update stopped early, e.g. permission refused or a check failed).
    relaunchCmd =
      `; if (-not (Get-Process -Id ${relaunch.callerPid} -ErrorAction SilentlyContinue)) { ` +
      `Start-Process -FilePath ${quotePowerShellSingle(relaunch.exe)} -ArgumentList ${quotePowerShellSingle(quoteWindowsArg(relaunch.appDir))} }`;
  }
  return (
    `${writeStatus(asking)}; ` +
    `try { $p = Start-Process -FilePath 'powershell.exe' -ArgumentList ${quotePowerShellSingle(inner)} -Verb RunAs -WindowStyle Hidden -Wait -PassThru; $code = $p.ExitCode } ` +
    `catch { $e = $_.Exception; while ($e -and -not ($e -is [System.ComponentModel.Win32Exception])) { $e = $e.InnerException }; ` +
    `if ($e -and $e.NativeErrorCode -eq 1223) { ${writeStatus(cancelled)}; $code = 1223 } else { ${writeStatus(failedToStart)}; $code = 2 } }; ` +
    `$s = $null; try { $s = [IO.File]::ReadAllText(${quotePowerShellSingle(statusPath)}) | ConvertFrom-Json } catch {}; ` +
    `if (-not $s -or @('done', 'failed', 'rolled-back', 'cancelled') -notcontains $s.state) { ${writeStatus(stoppedEarly)} }` +
    `${relaunchCmd}; exit $code`
  );
}

/**
 * How to start the wrapper so that it (a) really runs and (b) outlives the
 * app, which closes itself when it is the thing being updated.
 *
 * Node's detached spawn gives the child no console, and Windows PowerShell
 * 5.1 started without a console exits at once with code 0 WITHOUT running
 * its command (observed on Windows 11: no engine start, no UAC prompt, app
 * stuck at "Waiting for Windows permission"). A non-detached child is not
 * an option either: Node puts it in a kill-on-close job, so it would die
 * with the app. So the detached child is cmd.exe (fine without a console),
 * which starts powershell.exe; Windows gives that console program its own
 * console, hidden by -WindowStyle Hidden. -EncodedCommand carries the
 * command unchanged through cmd.exe's parsing (base64 has no metacharacters).
 */
function wrapperLaunch(command, systemRoot = process.env.SystemRoot || 'C:\\Windows') {
  const sys = path.win32.join(systemRoot, 'System32');
  const ps = path.win32.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(command, 'utf16le').toString('base64');
  return {
    file: path.win32.join(sys, 'cmd.exe'),
    args: [
      '/d',
      '/c',
      `"${ps}" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ${encoded}`,
    ],
    options: {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    },
  };
}

/** Deletes request/status/download leftovers older than `maxAgeMs`. */
async function cleanupTemp(tmpDir, maxAgeMs = 24 * 3600 * 1000, now = Date.now()) {
  let entries = [];
  try {
    entries = await fsp.readdir(tmpDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const isOurs =
      (e.isDirectory() && DOWNLOAD_DIR_RE.test(e.name)) ||
      (e.isFile() && /^dpdp-update-(request|status)-[0-9a-f]{32}\.json$/.test(e.name));
    if (!isOurs) continue;
    const full = path.join(tmpDir, e.name);
    try {
      const st = await fsp.lstat(full);
      if (now - st.mtimeMs > maxAgeMs) await fsp.rm(full, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

module.exports = {
  CATALOG,
  COMPONENTS,
  ENVELOPE_FORMAT,
  UpdateError,
  parseVersion,
  compareVersions,
  loadTrust,
  checkBaseUrl,
  effectiveBaseUrl,
  manifestUrl,
  verifyEnvelope,
  summarize,
  planUpdates,
  packageUrl,
  downloadPackage,
  fetchManifestText,
  createDownloadDir,
  writeRequest,
  readStatus,
  buildApplierCommand,
  wrapperLaunch,
  cleanupTemp,
  newId,
  REQUEST_FILE_RE,
};
