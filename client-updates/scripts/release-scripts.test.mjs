// node --test client-updates/scripts/release-scripts.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { classify } from './classify-changes.mjs';
import { verifyPublished } from './verify-published.mjs';

test('cloud-only changes never produce a client update', () => {
  const r = classify([
    'backend/src/modules/consent/consent.service.ts',
    'frontend/src/app/(app)/settings/page.tsx',
    'deploy/single-server/Caddyfile',
    'docker-compose.prod.yml',
  ]);
  assert.deepEqual(r.components, { desktop: false, gateway: false });
  assert.equal(r.cloud, true);
});

test('agent, Setup app and installer changes are Gateway changes; desktop shell changes are Platform changes', () => {
  assert.deepEqual(classify(['agent/src/vault/vault-store.ts']).components, {
    desktop: false,
    gateway: true,
  });
  assert.deepEqual(classify(['gateway-app/src/renderer.js']).components, {
    desktop: false,
    gateway: true,
  });
  assert.deepEqual(classify(['gateway-installer/service/install-service.ps1']).components, {
    desktop: false,
    gateway: true,
  });
  assert.deepEqual(classify(['desktop/src/main.js']).components, { desktop: true, gateway: false });
  assert.deepEqual(classify(['installer/DPDP-Setup.iss']).components, {
    desktop: true,
    gateway: false,
  });
});

test('shared dependencies and the update manager affect the right components', () => {
  const shared = classify(['shared/src/vault.ts']);
  assert.deepEqual(shared.components, { desktop: false, gateway: true });
  assert.equal(shared.cloud, true);
  assert.deepEqual(classify(['client-updates/update-core.js']).components, {
    desktop: true,
    gateway: true,
  });
});

test('tests, docs and workflows alone change nothing shipped', () => {
  const r = classify([
    'agent/src/vault/vault.spec.ts',
    'client-updates/README.md',
    'docs/x.md',
    '.github/workflows/ci.yml',
    'gateway-installer/tests/validate-vault-acl.ps1',
  ]);
  assert.deepEqual(r.components, { desktop: false, gateway: false });
  assert.equal(r.cloud, false);
});

function serve(routes) {
  const server = http.createServer((req, res) => {
    const b = routes[req.url];
    if (b === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200);
    res.end(b);
  });
  return new Promise((r) =>
    server.listen(0, '127.0.0.1', () =>
      r({ server, base: `http://127.0.0.1:${server.address().port}/client-releases/` }),
    ),
  );
}

const bytes = Buffer.from('gateway setup bytes');
const payload = {
  components: {
    gateway: {
      package: {
        file: 'packages/gateway/0.2.0/DPDPGatewaySetup-0.2.0.exe',
        size: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      },
    },
  },
};

test('the manifest gate passes only when every artifact is downloadable and matches', async () => {
  const ok = await serve({
    '/client-releases/packages/gateway/0.2.0/DPDPGatewaySetup-0.2.0.exe': bytes,
  });
  try {
    assert.deepEqual(await verifyPublished(payload, ok.base), []);
  } finally {
    ok.server.close();
  }
  const missing = await serve({});
  try {
    assert.match((await verifyPublished(payload, missing.base))[0], /HTTP 404/);
  } finally {
    missing.server.close();
  }
  const wrong = await serve({
    '/client-releases/packages/gateway/0.2.0/DPDPGatewaySetup-0.2.0.exe':
      Buffer.from('gateway setup bytez'),
  });
  try {
    assert.match((await verifyPublished(payload, wrong.base))[0], /sha256 mismatch/);
  } finally {
    wrong.server.close();
  }
});

import { planRelease } from './plan-release.mjs';

test('release plan: only raised versions are built; unchanged components are carried over', () => {
  const previous = { components: { gateway: { version: '0.2.0' }, desktop: { version: '1.2.0' } } };
  const r = planRelease({
    previous,
    versions: { gateway: '0.3.0', desktop: '1.2.0' },
    changed: { gateway: true, desktop: false },
  });
  assert.deepEqual(r, { plan: { gateway: 'build', desktop: 'carry' }, errors: [], warnings: [] });
});

test('release plan: components release independently; a lower version or nothing new is refused', () => {
  const previous = { components: { gateway: { version: '0.2.0' }, desktop: { version: '1.2.0' } } };
  // Gateway-only release while shared code also touched the desktop: the
  // desktop is carried (warning), not forced to release.
  const gwOnly = planRelease({
    previous,
    versions: { gateway: '0.2.1', desktop: '1.2.0' },
    changed: { gateway: true, desktop: true },
  });
  assert.deepEqual(gwOnly.errors, []);
  assert.deepEqual(gwOnly.plan, { gateway: 'build', desktop: 'carry' });
  assert.match(gwOnly.warnings[0], /desktop code changed/);
  assert.match(
    planRelease({ previous, versions: { gateway: '0.1.9', desktop: '1.3.0' }, changed: {} })
      .errors[0],
    /lower than/,
  );
  assert.match(
    planRelease({ previous, versions: { gateway: '0.2.0', desktop: '1.2.0' }, changed: {} })
      .errors[0],
    /Nothing to release/,
  );
  assert.deepEqual(
    planRelease({ previous: null, versions: { gateway: '0.2.0', desktop: '1.2.0' }, changed: null })
      .plan,
    { gateway: 'build', desktop: 'build' },
  );
});
