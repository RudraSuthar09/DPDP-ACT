// Tests for the shared update core + controller (node --test). Self-contained:
// keys are generated here, releases are served by a local HTTP server, the
// elevated applier is simulated by writing its status file.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const core = require('./update-core');
const { createUpdateController } = require('./update-controller');

function makeKey(purpose = 'test', keyId = 'k-test') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  const jwk = publicKey.export({ format: 'jwk' });
  return { privateKey, pub: { kty: 'RSA', n: jwk.n, e: jwk.e, keyId, purpose } };
}

const KEY = makeKey();
const OTHER_KEY = makeKey('test', 'k-test');

function trustDir(key = KEY, baseUrl = 'https://releases.example.invalid/client-releases/') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dpdp-trust-'));
  fs.writeFileSync(path.join(dir, 'release-public-key.json'), JSON.stringify(key.pub));
  fs.writeFileSync(
    path.join(dir, 'release-config.json'),
    JSON.stringify({ baseUrl, channel: 'stable' }),
  );
  return dir;
}

function pkg(component, version, bytes) {
  const name =
    component === 'gateway'
      ? `DPDPGatewaySetup-${version}.exe`
      : `DPDP-Platform-Update-${version}.exe`;
  return {
    file: `packages/${component}/${version}/${name}`,
    size: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
}

function payload({ sequence = 1, components, expiresAt, release = '1.2.0' }) {
  const out = {
    schema: 1,
    product: 'dpdp-client',
    channel: 'stable',
    sequence,
    release,
    publishedAt: '2026-12-01T00:00:00.000Z',
    expiresAt: expiresAt || '2027-12-01T00:00:00.000Z',
    sourceCommit: 'abc',
    notes: 'Release notes',
    components: {},
  };
  for (const [name, c] of Object.entries(components)) {
    out.components[name] = {
      version: c.version,
      minimumVersion: c.minimumVersion || '0.1.0',
      releasedAt: '2026-12-01T00:00:00.000Z',
      notes: `${name} notes`,
      rollback: 'safe',
      package: pkg(name, c.version, c.bytes),
      ...(c.requires ? { requires: c.requires } : {}),
    };
  }
  return out;
}

function sign(p, key = KEY, keyId = key.pub.keyId) {
  const bytes = Buffer.from(JSON.stringify(p));
  return JSON.stringify({
    format: 'dpdp-signed-manifest-1',
    algorithm: 'RS256',
    keyId,
    payload: bytes.toString('base64'),
    signature: crypto
      .sign('sha256', bytes, { key: key.privateKey, padding: crypto.constants.RSA_PKCS1_PADDING })
      .toString('base64'),
  });
}

const NOW = new Date('2026-12-11T00:00:00Z');
const GW = Buffer.from('gateway installer 0.2.0');
const DT = Buffer.from('desktop installer 1.2.0');

// --- signature / replay / expiry -----------------------------------------------

test('a correctly signed manifest verifies and detects new platform and Gateway versions', () => {
  const trust = core.loadTrust(trustDir());
  const m = core.verifyEnvelope(
    sign(
      payload({
        components: {
          gateway: { version: '0.2.0', bytes: GW },
          desktop: { version: '1.2.0', bytes: DT },
        },
      }),
    ),
    trust,
    { now: NOW },
  );
  const s = core.summarize(m, { desktop: '1.1.0', gateway: '0.1.0' });
  assert.deepEqual(
    s.map((x) => [x.component, x.installed, x.latest, x.updateAvailable]),
    [
      ['gateway', '0.1.0', '0.2.0', true],
      ['desktop', '1.1.0', '1.2.0', true],
    ],
  );
});

test('a tampered manifest, a foreign key and an unknown key id are rejected', () => {
  const trust = core.loadTrust(trustDir());
  const good = JSON.parse(
    sign(payload({ components: { gateway: { version: '0.2.0', bytes: GW } } })),
  );
  const p = JSON.parse(Buffer.from(good.payload, 'base64').toString());
  p.components.gateway.package.sha256 = 'f'.repeat(64);
  const tampered = JSON.stringify({
    ...good,
    payload: Buffer.from(JSON.stringify(p)).toString('base64'),
  });
  assert.throws(() => core.verifyEnvelope(tampered, trust, { now: NOW }), {
    code: 'MANIFEST_SIGNATURE_INVALID',
  });
  const foreign = sign(
    payload({ components: { gateway: { version: '0.2.0', bytes: GW } } }),
    OTHER_KEY,
  );
  assert.throws(() => core.verifyEnvelope(foreign, trust, { now: NOW }), {
    code: 'MANIFEST_SIGNATURE_INVALID',
  });
  const unknown = sign(payload({ components: {} }), KEY, 'someone-else');
  assert.throws(() => core.verifyEnvelope(unknown, trust, { now: NOW }), {
    code: 'MANIFEST_UNKNOWN_KEY',
  });
});

test('replayed (older sequence) and expired manifests are rejected', () => {
  const trust = core.loadTrust(trustDir());
  const env = sign(payload({ sequence: 4, components: {} }));
  assert.throws(() => core.verifyEnvelope(env, trust, { now: NOW, minSequence: 5 }), {
    code: 'MANIFEST_REPLAYED',
  });
  assert.equal(core.verifyEnvelope(env, trust, { now: NOW, minSequence: 4 }).sequence, 4);
  const old = sign(payload({ components: {}, expiresAt: '2026-12-10T00:00:00.000Z' }));
  assert.throws(() => core.verifyEnvelope(old, trust, { now: NOW }), { code: 'MANIFEST_EXPIRED' });
});

test('package paths outside the component folder or of another component are rejected', () => {
  const trust = core.loadTrust(trustDir());
  const p = payload({ components: { gateway: { version: '0.2.0', bytes: GW } } });
  p.components.gateway.package.file = 'packages/desktop/0.2.0/DPDPGatewaySetup-0.2.0.exe';
  assert.throws(() => core.verifyEnvelope(sign(p), trust, { now: NOW }), {
    code: 'MANIFEST_INVALID',
  });
  p.components.gateway.package.file = 'packages/gateway/0.2.0/evil.exe';
  assert.throws(() => core.verifyEnvelope(sign(p), trust, { now: NOW }), {
    code: 'MANIFEST_INVALID',
  });
  assert.throws(
    () => core.packageUrl('https://x.invalid/r/', 'packages/gateway/0.2.0/../../a.exe'),
    { code: 'PACKAGE_PATH_INVALID' },
  );
  assert.equal(
    core.packageUrl('https://x.invalid/r/', 'packages/gateway/0.2.0/DPDPGatewaySetup-0.2.0.exe'),
    'https://x.invalid/r/packages/gateway/0.2.0/DPDPGatewaySetup-0.2.0.exe',
  );
});

test('only a TEST key honours the local test release location; production ignores it', () => {
  const env = { DPDP_UPDATE_TEST_BASE_URL: 'http://127.0.0.1:9/r/' };
  const testTrust = core.loadTrust(trustDir(KEY));
  assert.equal(core.effectiveBaseUrl(testTrust, env), 'http://127.0.0.1:9/r/');
  const prodTrust = core.loadTrust(
    trustDir({ ...KEY, pub: { ...KEY.pub, purpose: 'production' } }),
  );
  assert.equal(
    core.effectiveBaseUrl(prodTrust, env),
    'https://releases.example.invalid/client-releases/',
  );
  assert.equal(core.checkBaseUrl('http://evil.example/r/', true), null);
});

// --- planning --------------------------------------------------------------------

test('no downgrade: an older or equal version is never offered', () => {
  const trust = core.loadTrust(trustDir());
  const m = core.verifyEnvelope(
    sign(payload({ components: { desktop: { version: '1.2.0', bytes: DT } } })),
    trust,
    { now: NOW },
  );
  const s = core.summarize(m, { desktop: '1.3.0', gateway: null });
  assert.equal(s.find((x) => x.component === 'desktop').updateAvailable, false);
  assert.equal(
    core.summarize(m, { desktop: '1.2.0', gateway: null }).find((x) => x.component === 'desktop')
      .updateAvailable,
    false,
  );
});

test('below the minimum supported version is flagged as a required update', () => {
  const trust = core.loadTrust(trustDir());
  const m = core.verifyEnvelope(
    sign(
      payload({
        components: { gateway: { version: '0.3.0', minimumVersion: '0.2.0', bytes: GW } },
      }),
    ),
    trust,
    { now: NOW },
  );
  assert.equal(core.summarize(m, { gateway: '0.1.0' })[0].required, true);
  assert.equal(core.summarize(m, { gateway: '0.2.0' })[0].required, false);
});

// --- controller end to end (fake release server) -------------------------------

function startServer(routes) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    const body = routes[req.url];
    if (body === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (body === 'HANG') {
      res.writeHead(200, { 'content-length': '1000' });
      res.write('x');
      return; // never finishes
    }
    res.writeHead(200);
    res.end(body);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, hits, base: `http://127.0.0.1:${server.address().port}/r/` }),
    ),
  );
}

function releaseRoutes(p, envelope, overrides = {}) {
  const routes = { '/r/stable/manifest.json': envelope };
  for (const [name, c] of Object.entries(p.components)) {
    routes[`/r/${c.package.file}`] = overrides[name] || (name === 'gateway' ? GW : DT);
  }
  return routes;
}

async function controllerFixture({
  envelope,
  p,
  installed,
  callerComponent = 'gateway',
  overrides,
}) {
  const { server, hits, base } = await startServer(releaseRoutes(p, envelope, overrides));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dpdp-upd-'));
  const userData = path.join(dir, 'userdata');
  const tmp = path.join(dir, 'tmp');
  const downloads = path.join(dir, 'Downloads');
  fs.mkdirSync(tmp);
  const opened = [];
  const shown = [];
  let quit = 0;
  const make = (extra = {}) =>
    createUpdateController({
      trust: core.loadTrust(trustDir()),
      env: { DPDP_UPDATE_TEST_BASE_URL: base },
      now: () => NOW,
      fetchImpl: fetch,
      userDataDir: userData,
      tmpDir: tmp,
      downloadsDir: downloads,
      callerComponent,
      canInstall: true,
      openInstaller: async (file) => {
        opened.push(file);
        return '';
      },
      showInFolder: (file) => shown.push(file),
      quitApp: () => {
        quit += 1;
      },
      send: () => {},
      readInstalled: () => installed,
      probeGateway: async () => ({
        running: true,
        version: installed.gateway,
        enrolled: true,
        connection: 'connected',
      }),
      quitDelayMs: 10,
      ...extra,
    });
  return { server, hits, base, downloads, opened, shown, make, quits: () => quit };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const gatewayRelease = (sequence = 3) =>
  payload({
    sequence,
    components: {
      gateway: { version: '0.2.0', bytes: GW },
      desktop: { version: '1.2.0', bytes: DT },
    },
  });

test('controller: Download installer saves the verified Gateway installer and does not start it', async () => {
  const p = gatewayRelease();
  const f = await controllerFixture({
    envelope: sign(p),
    p,
    installed: { desktop: '1.2.0', gateway: '0.1.0' },
  });
  try {
    const c = f.make();
    const r = await c.download('gateway');
    assert.equal(r.ok, true, r.error);
    assert.equal(r.file, 'DPDPGatewaySetup-0.2.0.exe');
    assert.deepEqual(fs.readdirSync(f.downloads), ['DPDPGatewaySetup-0.2.0.exe']);
    assert.deepEqual(fs.readFileSync(path.join(f.downloads, r.file)), GW);
    assert.equal(f.opened.length, 0);
    await wait(30);
    assert.equal(f.quits(), 0);
    const s = await c.snapshot();
    assert.equal(s.lastResult.state, 'downloaded');
    assert.equal(s.lastDownload.fileName, 'DPDPGatewaySetup-0.2.0.exe');
    // Only the Gateway package was fetched; a second download reuses the
    // intact file instead of fetching it again.
    await c.download('gateway');
    assert.equal(f.hits.filter((h) => h.includes('/packages/')).length, 1);
    assert.equal(c.showDownloaded().ok, true);
    assert.equal(f.shown[0], path.join(f.downloads, 'DPDPGatewaySetup-0.2.0.exe'));
  } finally {
    f.server.close();
  }
});

test('controller: Install latest version opens the verified installer and closes Gateway Setup', async () => {
  const p = gatewayRelease();
  const f = await controllerFixture({
    envelope: sign(p),
    p,
    installed: { desktop: null, gateway: '0.1.0' },
  });
  try {
    const c = f.make();
    const r = await c.download('gateway', { launch: true });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.started, true);
    assert.deepEqual(f.opened, [path.join(f.downloads, 'DPDPGatewaySetup-0.2.0.exe')]);
    assert.equal((await c.snapshot()).lastResult.state, 'installer-started');
    await wait(50);
    assert.equal(f.quits(), 1);
  } finally {
    f.server.close();
  }
});

test('controller: if Windows does not start the installer, the app stays open and says where the file is', async () => {
  const p = gatewayRelease();
  const f = await controllerFixture({
    envelope: sign(p),
    p,
    installed: { desktop: null, gateway: '0.1.0' },
  });
  try {
    const c = f.make({ openInstaller: async () => 'The operation was canceled by the user.' });
    const r = await c.download('gateway', { launch: true });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'INSTALLER_NOT_STARTED');
    assert.match(r.error, /Downloads folder/);
    assert.match(r.error, /canceled by the user/);
    await wait(50);
    assert.equal(f.quits(), 0);
    assert.ok(fs.existsSync(path.join(f.downloads, 'DPDPGatewaySetup-0.2.0.exe')));
    // Retry works.
    assert.equal((await c.snapshot()).busy, null);
  } finally {
    f.server.close();
  }
});

test('controller: a tampered installer is rejected and deleted; nothing is saved or started', async () => {
  const p = gatewayRelease();
  const f = await controllerFixture({
    envelope: sign(p),
    p,
    installed: { desktop: null, gateway: '0.1.0' },
    overrides: { gateway: Buffer.from('gateway installer 0.2.X') },
  });
  try {
    const c = f.make();
    const r = await c.download('gateway', { launch: true });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'PACKAGE_HASH_MISMATCH');
    assert.deepEqual(fs.readdirSync(f.downloads), []);
    assert.equal(f.opened.length, 0);
    // A pre-existing file with the same name but wrong content is never reused.
    fs.writeFileSync(path.join(f.downloads, 'DPDPGatewaySetup-0.2.0.exe'), 'not the release');
    assert.equal((await c.download('gateway')).ok, false);
    assert.equal(f.opened.length, 0);
  } finally {
    f.server.close();
  }
});

test('controller: nothing newer means nothing is started; a development copy only downloads', async () => {
  const p = gatewayRelease();
  const f = await controllerFixture({
    envelope: sign(p),
    p,
    installed: { desktop: null, gateway: '0.2.0' },
  });
  try {
    const r = await f.make().download('gateway', { launch: true });
    assert.equal(r.code, 'NOTHING_TO_UPDATE');
    assert.equal(f.opened.length, 0);
    const dev = f.make({ canInstall: false });
    assert.equal((await dev.download('gateway', { launch: true })).code, 'NOT_INSTALLED_COPY');
    assert.equal((await dev.download('gateway')).ok, true);
  } finally {
    f.server.close();
  }
});

test('controller: one download at a time, and a stalled download is abandoned', async () => {
  const p = gatewayRelease();
  const f = await controllerFixture({
    envelope: sign(p),
    p,
    installed: { desktop: null, gateway: '0.1.0' },
    overrides: { gateway: 'HANG' },
  });
  try {
    const c = f.make({ stallMs: 300 });
    const first = c.download('gateway');
    await wait(100);
    assert.equal((await c.download('gateway')).code, 'BUSY');
    const r = await first;
    assert.equal(r.code, 'DOWNLOAD_STALLED');
    assert.deepEqual(fs.readdirSync(f.downloads), []);
    assert.equal((await c.snapshot()).busy, null);
  } finally {
    f.server.closeAllConnections();
    f.server.close();
  }
});

function baseOpts(f, base) {
  return {
    trust: core.loadTrust(trustDir()),
    env: { DPDP_UPDATE_TEST_BASE_URL: base },
    now: () => NOW,
    fetchImpl: fetch,
    userDataDir: path.join(f.downloads, '..', 'userdata'),
    tmpDir: path.join(f.downloads, '..', 'tmp'),
    downloadsDir: f.downloads,
    callerComponent: 'gateway',
    canInstall: false,
    openInstaller: async () => '',
    showInFolder: () => {},
    quitApp: () => {},
    send: () => {},
    readInstalled: () => ({ desktop: null, gateway: '0.1.0' }),
    probeGateway: async () => ({ running: false }),
  };
}

test('controller: after accepting sequence 5, a replayed sequence 4 is ignored', async () => {
  const p5 = payload({ sequence: 5, components: { gateway: { version: '0.2.0', bytes: GW } } });
  const f = await controllerFixture({
    envelope: sign(p5),
    p: p5,
    installed: { desktop: null, gateway: '0.1.0' },
  });
  try {
    const ctl5 = createUpdateController(baseOpts(f, f.base));
    assert.equal((await ctl5.check()).lastError, null);
    const p4 = payload({ sequence: 4, components: { gateway: { version: '0.1.5', bytes: GW } } });
    const s4 = await startServer(releaseRoutes(p4, sign(p4)));
    try {
      const snap = await createUpdateController(baseOpts(f, s4.base)).check();
      assert.equal(snap.lastError, 'MANIFEST_REPLAYED');
      assert.equal(snap.updatesAvailable, false);
    } finally {
      s4.server.close();
    }
  } finally {
    f.server.close();
  }
});

test('a failed manifest fetch says what actually happened (not always "check the internet")', async () => {
  const reply = (status) => async () => new Response('', { status });
  const failWith = async (fetchImpl) =>
    core.fetchManifestText(fetchImpl, 'https://x.invalid/r/stable/manifest.json').then(
      () => null,
      (err) => err.code,
    );
  // S3 NoSuchBucket / nothing published yet / no read access.
  assert.equal(await failWith(reply(404)), 'UPDATE_SERVICE_NOT_CONFIGURED');
  assert.equal(await failWith(reply(403)), 'UPDATE_SERVICE_NOT_CONFIGURED');
  assert.equal(await failWith(reply(503)), 'UPDATE_SERVICE_UNAVAILABLE');
  assert.equal(await failWith(reply(429)), 'UPDATE_SERVICE_UNAVAILABLE');
  // No HTTP answer at all: offline, DNS, TLS, proxy.
  assert.equal(
    await failWith(async () => {
      throw new TypeError('fetch failed');
    }),
    'NETWORK_UNREACHABLE',
  );
});

test('controller: the check result is reported truthfully (up to date only after a verified manifest)', async () => {
  const p = payload({ components: { gateway: { version: '0.2.0', bytes: GW } } });
  const installed = { desktop: null, gateway: '0.2.0' };
  const f = await controllerFixture({ envelope: sign(p), p, installed });
  try {
    const base = `http://127.0.0.1:${f.server.address().port}/`;
    // Nothing published at this address (the server answers 404).
    const missing = createUpdateController({ ...baseOpts(f, `${base}missing/`) });
    let s = await missing.check();
    assert.equal(s.lastError, 'UPDATE_SERVICE_NOT_CONFIGURED');
    assert.equal(s.lastCheckOk, false);
    assert.match(s.lastErrorText, /no release information/);
    assert.equal(s.releaseTrust, 'test');
    assert.equal(s.updatesAvailable, false);

    // A manifest signed by a key this build does not trust.
    const foreign = makeKey('test', 'k-other');
    const routes = { '/r/stable/manifest.json': sign(p, foreign, 'k-other') };
    const other = await startServer(routes);
    try {
      const untrusted = createUpdateController({ ...baseOpts(f, other.base) });
      s = await untrusted.check();
      assert.ok(['MANIFEST_UNKNOWN_KEY', 'MANIFEST_SIGNATURE_INVALID'].includes(s.lastError));
      assert.equal(s.lastCheckOk, false);
      assert.match(s.lastErrorText, /not signed by DPDP/);
    } finally {
      other.server.close();
    }

    // A valid, trusted manifest with nothing newer: up to date, and only now.
    const good = createUpdateController({
      ...baseOpts(f, `${base}r/`),
      readInstalled: () => installed,
    });
    s = await good.check();
    assert.equal(s.lastError, null);
    assert.equal(s.lastErrorText, null);
    assert.equal(s.lastCheckOk, true);
    assert.equal(s.updatesAvailable, false);
  } finally {
    f.server.close();
  }
});
