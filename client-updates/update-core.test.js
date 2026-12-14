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

test('Update All installs only components that changed, Gateway before Platform', () => {
  const trust = core.loadTrust(trustDir());
  const m = core.verifyEnvelope(
    sign(
      payload({
        components: {
          gateway: { version: '0.1.0', bytes: GW },
          desktop: { version: '1.2.0', bytes: DT },
        },
      }),
    ),
    trust,
    { now: NOW },
  );
  assert.deepEqual(
    core.planUpdates(m, { desktop: '1.1.0', gateway: '0.1.0' }, 'all').map((s) => s.component),
    ['desktop'],
  );
  const both = core.verifyEnvelope(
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
  assert.deepEqual(
    core.planUpdates(both, { desktop: '1.1.0', gateway: '0.1.0' }, 'all').map((s) => s.component),
    ['gateway', 'desktop'],
  );
});

test('a requirement pulls in the newer Gateway; without a Gateway (SaaS) it is never installed', () => {
  const trust = core.loadTrust(trustDir());
  const m = core.verifyEnvelope(
    sign(
      payload({
        components: {
          gateway: { version: '0.2.0', bytes: GW },
          desktop: { version: '1.2.0', bytes: DT, requires: { gateway: '0.2.0' } },
        },
      }),
    ),
    trust,
    { now: NOW },
  );
  const plan = core.planUpdates(m, { desktop: '1.1.0', gateway: '0.1.0' }, ['desktop']);
  assert.deepEqual(
    plan.map((s) => [s.component, s.dependency]),
    [
      ['gateway', true],
      ['desktop', false],
    ],
  );
  assert.deepEqual(
    core.planUpdates(m, { desktop: '1.1.0', gateway: null }, 'all').map((s) => s.component),
    ['desktop'],
  );
  assert.throws(() => core.planUpdates(m, { desktop: '1.1.0', gateway: null }, ['gateway']), {
    code: 'NOTHING_TO_UPDATE',
  });
});

test('no downgrade: an older or equal version is never offered', () => {
  const trust = core.loadTrust(trustDir());
  const m = core.verifyEnvelope(
    sign(payload({ components: { desktop: { version: '1.2.0', bytes: DT } } })),
    trust,
    { now: NOW },
  );
  const s = core.summarize(m, { desktop: '1.3.0', gateway: null });
  assert.equal(s.find((x) => x.component === 'desktop').updateAvailable, false);
  assert.throws(() => core.planUpdates(m, { desktop: '1.3.0' }, ['desktop']), {
    code: 'NOTHING_TO_UPDATE',
  });
  assert.throws(() => core.planUpdates(m, { desktop: '1.2.0' }, 'all'), {
    code: 'NOTHING_TO_UPDATE',
  });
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

// --- applier command -----------------------------------------------------------

test('the UAC command can only start dpdp-update.ps1 with a well-formed request file', () => {
  const req = `C:\\Users\\a b\\AppData\\Local\\Temp\\dpdp-update-request-${'a'.repeat(32)}.json`;
  const st = req.replace('request', 'status');
  assert.throws(
    () =>
      core.buildApplierCommand({
        applierPath: 'C:\\x\\evil.ps1',
        requestPath: req,
        statusPath: st,
      }),
    { code: 'APPLIER_PATH_INVALID' },
  );
  assert.throws(
    () =>
      core.buildApplierCommand({
        applierPath: 'C:\\P\\dpdp-update.ps1',
        requestPath: 'C:\\t\\other.json',
        statusPath: st,
      }),
    { code: 'REQUEST_PATH_INVALID' },
  );
  const cmd = core.buildApplierCommand({
    applierPath: 'C:\\Program Files\\DPDP Platform\\client-updates\\dpdp-update.ps1',
    requestPath: req,
    statusPath: st,
    relaunch: {
      exe: 'C:\\Program Files\\DPDP Platform\\electron\\electron.exe',
      appDir: 'C:\\Program Files\\DPDP Platform\\app',
      callerPid: 42,
    },
  });
  assert.match(cmd, /-Verb RunAs/);
  assert.match(cmd, /"C:\\Program Files\\DPDP Platform\\client-updates\\dpdp-update.ps1"/);
  assert.match(cmd, /Get-Process -Id 42/);
});

// --- controller end to end (fake release server, simulated applier) ------------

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
  callerComponent = 'desktop',
  overrides,
}) {
  const { server, hits, base } = await startServer(releaseRoutes(p, envelope, overrides));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dpdp-upd-'));
  const userData = path.join(dir, 'userdata');
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp);
  const events = [];
  const spawned = [];
  let quit = 0;
  const make = (extra = {}) =>
    createUpdateController({
      trust: core.loadTrust(trustDir()),
      env: { DPDP_UPDATE_TEST_BASE_URL: base },
      now: () => NOW,
      fetchImpl: fetch,
      userDataDir: userData,
      tmpDir: tmp,
      callerComponent,
      applierPath: 'C:\\Program Files\\DPDP Platform\\client-updates\\dpdp-update.ps1',
      relaunch: {
        exe: 'C:\\Program Files\\DPDP Platform\\electron\\electron.exe',
        appDir: 'C:\\Program Files\\DPDP Platform\\app',
      },
      quitApp: () => {
        quit += 1;
      },
      send: (e) => events.push(e),
      readInstalled: () => installed,
      probeGateway: async () => ({
        running: true,
        version: installed.gateway,
        enrolled: true,
        connection: 'connected',
      }),
      spawnWrapper: (command) => spawned.push(command),
      pollMs: 20,
      ...extra,
    });
  return { server, hits, tmp, userData, events, spawned, make, quits: () => quit };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('controller: Update All downloads only what changed, hands off to the applier, closes for its own update and reports the result after restart', async () => {
  const p = payload({
    sequence: 3,
    components: {
      gateway: { version: '0.1.0', bytes: GW },
      desktop: { version: '1.2.0', bytes: DT },
    },
  });
  const f = await controllerFixture({
    envelope: sign(p),
    p,
    installed: { desktop: '1.1.0', gateway: '0.1.0' },
  });
  try {
    const c = f.make();
    const snap = await c.check();
    assert.equal(snap.updatesAvailable, true);
    assert.equal(snap.gateway.connection, 'connected');
    const r = await c.install('all');
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(
      r.steps.map((s) => s.component),
      ['desktop'],
    );
    // Only the desktop package was downloaded.
    assert.deepEqual(
      f.hits.filter((h) => h.includes('/packages/')),
      ['/r/packages/desktop/1.2.0/DPDP-Platform-Update-1.2.0.exe'],
    );
    assert.equal(f.spawned.length, 1);
    const reqFile = fs.readdirSync(f.tmp).find((n) => core.REQUEST_FILE_RE.test(n));
    const request = JSON.parse(fs.readFileSync(path.join(f.tmp, reqFile), 'utf8'));
    assert.deepEqual(request.components, ['desktop']);
    assert.equal(request.callerComponent, 'desktop');
    assert.equal(
      core.verifyEnvelope(request.envelope, core.loadTrust(trustDir()), { now: NOW }).sequence,
      3,
    );
    const statusPath = path.join(f.tmp, reqFile.replace('request', 'status'));
    // Simulated applier: asks the app to close, then finishes.
    fs.writeFileSync(statusPath, JSON.stringify({ state: 'waiting-for-app' }));
    await wait(120);
    assert.equal(f.quits(), 1);
    fs.writeFileSync(
      statusPath,
      JSON.stringify({
        state: 'done',
        message: 'The update was installed.',
        results: [{ component: 'desktop', from: '1.1.0', to: '1.2.0', outcome: 'updated' }],
      }),
    );
    // "Restarted" app picks up the outcome.
    const after = f.make();
    after.resumeAfterRestart();
    const s2 = await after.snapshot();
    assert.equal(s2.lastResult.state, 'done');
    assert.equal(s2.lastResult.results[0].to, '1.2.0');
    assert.equal(fs.existsSync(statusPath), false);
  } finally {
    f.server.close();
  }
});

test('controller: a Gateway-only update does not close the Platform app', async () => {
  const p = payload({ components: { gateway: { version: '0.2.0', bytes: GW } } });
  const f = await controllerFixture({
    envelope: sign(p),
    p,
    installed: { desktop: '1.2.0', gateway: '0.1.0' },
  });
  try {
    const c = f.make();
    await c.check();
    const r = await c.install(['gateway']);
    assert.equal(r.ok, true, r.error);
    assert.doesNotMatch(f.spawned[0], /Get-Process -Id/); // no relaunch needed
    const reqFile = fs.readdirSync(f.tmp).find((n) => core.REQUEST_FILE_RE.test(n));
    const statusPath = path.join(f.tmp, reqFile.replace('request', 'status'));
    fs.writeFileSync(statusPath, JSON.stringify({ state: 'waiting-for-app' }));
    await wait(100);
    assert.equal(f.quits(), 0);
    fs.writeFileSync(
      statusPath,
      JSON.stringify({
        state: 'done',
        results: [{ component: 'gateway', outcome: 'updated', reconnected: true }],
      }),
    );
    await wait(100);
    assert.equal(f.events.at(-1).type, 'result');
    assert.equal(f.events.at(-1).result.results[0].reconnected, true);
  } finally {
    f.server.close();
  }
});

test('controller: a tampered package is rejected, deleted, and nothing is handed to the applier', async () => {
  const p = payload({ components: { gateway: { version: '0.2.0', bytes: GW } } });
  const f = await controllerFixture({
    envelope: sign(p),
    p,
    installed: { desktop: '1.2.0', gateway: '0.1.0' },
    overrides: { gateway: Buffer.from('gateway installer 0.2.X') },
  });
  try {
    const c = f.make();
    await c.check();
    const r = await c.install('all');
    assert.equal(r.ok, false);
    assert.equal(r.code, 'PACKAGE_HASH_MISMATCH');
    assert.equal(f.spawned.length, 0);
    assert.deepEqual(fs.readdirSync(f.tmp), []);
  } finally {
    f.server.close();
  }
});

test('controller: after accepting sequence 5, a replayed sequence 4 is ignored', async () => {
  const p5 = payload({ sequence: 5, components: { gateway: { version: '0.2.0', bytes: GW } } });
  const f = await controllerFixture({
    envelope: sign(p5),
    p: p5,
    installed: { desktop: null, gateway: '0.1.0' },
  });
  f.server.close();
  try {
    const c = f.make();
    // Serve 5, then 4 from a new server on the same state.
    const s5 = await startServer(releaseRoutes(p5, sign(p5)));
    const ctl5 = createUpdateController({ ...baseOpts(f, s5.base) });
    assert.equal((await ctl5.check()).lastError, null);
    s5.server.close();
    const p4 = payload({ sequence: 4, components: { gateway: { version: '0.1.5', bytes: GW } } });
    const s4 = await startServer(releaseRoutes(p4, sign(p4)));
    const ctl4 = createUpdateController({ ...baseOpts(f, s4.base) });
    const snap = await ctl4.check();
    assert.equal(snap.lastError, 'MANIFEST_REPLAYED');
    assert.equal(snap.updatesAvailable, false);
    s4.server.close();
    void c;
  } finally {
    f.server.close();
  }
});

function baseOpts(f, base) {
  return {
    trust: core.loadTrust(trustDir()),
    env: { DPDP_UPDATE_TEST_BASE_URL: base },
    now: () => NOW,
    fetchImpl: fetch,
    userDataDir: f.userData,
    tmpDir: f.tmp,
    callerComponent: 'gateway',
    applierPath: null,
    quitApp: () => {},
    send: () => {},
    readInstalled: () => ({ desktop: null, gateway: '0.1.0' }),
    probeGateway: async () => ({ running: false }),
  };
}

test('controller: a development copy (no installed applier) never starts an install', async () => {
  const p = payload({ components: { gateway: { version: '0.2.0', bytes: GW } } });
  const f = await controllerFixture({
    envelope: sign(p),
    p,
    installed: { desktop: null, gateway: '0.1.0' },
  });
  try {
    const c = createUpdateController({
      ...baseOpts(f, `http://127.0.0.1:${f.server.address().port}/r/`),
    });
    const r = await c.install('all');
    assert.equal(r.ok, false);
    assert.match(r.error, /installed copy/);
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

// --- starting the elevated applier (the "Waiting for Windows permission" bug) ---

test('the wrapper is started through cmd.exe, detached, with the command intact', () => {
  const cmd = 'Write-Output \'a "b" & c\'';
  const l = core.wrapperLaunch(cmd, 'C:\\Windows');
  assert.equal(l.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(l.options.detached, true);
  assert.equal(l.options.windowsVerbatimArguments, true);
  const m = /-WindowStyle Hidden .*-EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(l.args[2]);
  assert.ok(m, l.args[2]);
  assert.equal(Buffer.from(m[1], 'base64').toString('utf16le'), cmd);
});

test('the wrapper reports that it started, and a stop without a final status', () => {
  const cmd = core.buildApplierCommand({
    applierPath: 'C:\\Program Files\\DPDP Platform\\client-updates\\dpdp-update.ps1',
    requestPath: 'C:\\t\\dpdp-update-request-0123456789abcdef0123456789abcdef.json',
    statusPath: 'C:\\t\\dpdp-update-status-0123456789abcdef0123456789abcdef.json',
    relaunch: null,
  });
  assert.match(cmd, /^\[IO\.File\]::WriteAllText\([^)]*"state":"permission"/);
  assert.ok(cmd.indexOf('"permission"') < cmd.indexOf('-Verb RunAs'));
  assert.match(cmd, /The update stopped before it finished/);
});

test(
  'on Windows the launched wrapper really runs (a detached powershell.exe does not)',
  { skip: process.platform !== 'win32' },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dpdp-wrap-'));
    const marker = path.join(dir, 'ran.txt');
    const l = core.wrapperLaunch(`[IO.File]::WriteAllText('${marker.replace(/'/g, "''")}', 'ok')`);
    const child = require('node:child_process').spawn(l.file, l.args, l.options);
    child.unref();
    for (let i = 0; i < 100 && !fs.existsSync(marker); i += 1) await wait(100);
    assert.equal(fs.existsSync(marker), true, 'the wrapper never ran');
    fs.rmSync(dir, { recursive: true, force: true });
  },
);

async function startedFixture() {
  const p = payload({ sequence: 5, components: { desktop: { version: '1.2.0', bytes: DT } } });
  return controllerFixture({
    envelope: sign(p),
    p,
    installed: { desktop: '1.1.0', gateway: '0.1.0' },
  });
}
const requestFiles = (f) => fs.readdirSync(f.tmp).filter((n) => core.REQUEST_FILE_RE.test(n));

test('controller: a wrapper that never starts is reported (not an endless wait) and can be retried', async () => {
  const f = await startedFixture();
  try {
    const c = f.make({ startTimeoutMs: 150 });
    await c.check();
    assert.equal((await c.install('all')).ok, true);
    assert.equal((await c.snapshot()).busy.phase, 'starting');
    await wait(400);
    const s = await c.snapshot();
    assert.equal(s.busy, null);
    assert.equal(s.lastResult.state, 'failed');
    assert.match(s.lastResult.message, /could not be started/);
    assert.equal(requestFiles(f).length, 0, 'request withdrawn');
    // Retry: Update works again.
    assert.equal((await c.install('all')).ok, true);
    assert.equal(f.spawned.length, 2);
  } finally {
    f.server.close();
  }
});

test('controller: an unanswered Windows prompt times out and withdraws the request', async () => {
  const f = await startedFixture();
  try {
    const c = f.make({ startTimeoutMs: 150, permissionTimeoutMs: 200 });
    await c.check();
    await c.install('all');
    const req = requestFiles(f)[0];
    fs.writeFileSync(
      path.join(f.tmp, req.replace('request', 'status')),
      JSON.stringify({ state: 'permission' }),
    );
    await wait(100);
    assert.equal((await c.snapshot()).busy.phase, 'permission');
    await wait(400);
    const s = await c.snapshot();
    assert.equal(s.busy, null);
    assert.match(s.lastResult.message, /not given in time/);
    assert.equal(requestFiles(f).length, 0);
  } finally {
    f.server.close();
  }
});

test('controller: a refused Windows prompt is reported as cancelled', async () => {
  const f = await startedFixture();
  try {
    const c = f.make();
    await c.check();
    await c.install('all');
    const req = requestFiles(f)[0];
    fs.writeFileSync(
      path.join(f.tmp, req.replace('request', 'status')),
      JSON.stringify({
        state: 'cancelled',
        message: 'Windows permission was not granted. Nothing was changed.',
      }),
    );
    await wait(120);
    const s = await c.snapshot();
    assert.equal(s.busy, null);
    assert.equal(s.lastResult.state, 'cancelled');
  } finally {
    f.server.close();
  }
});

test('controller: a wrapper that cannot be spawned fails at once', async () => {
  const f = await startedFixture();
  try {
    const { EventEmitter } = require('node:events');
    let child;
    const c = f.make({ spawnWrapper: () => (child = new EventEmitter()) });
    await c.check();
    await c.install('all');
    child.emit('error', new Error('ENOENT'));
    const s = await c.snapshot();
    assert.equal(s.busy, null);
    assert.match(s.lastResult.message, /could not be started/);
  } finally {
    f.server.close();
  }
});
