// DPDP client software updates -- the ONE shared update core.
//
// Used by both locally installed Electron apps (desktop/ = DPDP Platform,
// gateway-app/ = DPDP Gateway Setup). Pure Node: no Electron dependency, so it
// is unit-tested directly (update-core.test.js). It never installs anything:
// it fetches and verifies the signed release information and downloads a
// component's standard installer, verified against it. The user runs that
// installer (the normal interactive Setup wizard, its own UAC prompt).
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
// Security properties enforced here:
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

function newId() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * Removes what the retired silent-update mechanism (`dpdp-update-*` request,
 * status and download folders) left in the user's temp folder.
 */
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
  packageUrl,
  downloadPackage,
  fetchManifestText,
  cleanupTemp,
  newId,
  REQUEST_FILE_RE,
};
