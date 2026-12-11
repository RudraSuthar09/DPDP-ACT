// Static guarantees the in-place update relies on (node --test).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveUpdateLayout, validateRequested } = require('./electron-updates');
const CATALOG = require('./components.json');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const json = (rel) => JSON.parse(read(rel));

test('the desktop app keeps its name, so its profile (sign-in token, settings) is the same folder after an update', () => {
  const pkg = json('desktop/package.json');
  // Electron derives userData (%APPDATA%\@dpdp\desktop) from these.
  assert.equal(pkg.name, '@dpdp/desktop');
  assert.equal(pkg.productName, undefined);
  assert.doesNotMatch(read('desktop/src/main.js'), /setPath\(\s*'userData'/);
  assert.equal(json('gateway-app/package.json').name, '@dpdp/gateway-app');
});

test('installer AppIds are unchanged and match the update catalog (an update is an in-place upgrade)', () => {
  const desk = read('installer/DPDP-Setup.iss');
  const gw = read('gateway-installer/setup.iss');
  assert.match(desk, /AppId=\{\{5D2C7A41-9E3B-4F6D-8A1C-2B7E9F04D6A3\}/);
  assert.match(gw, /AppId=\{\{A3E1C9F4-2D6B-4A8E-9C3F-7B1D4E6A9C21\}/);
  assert.equal(CATALOG.desktop.appId, '{5D2C7A41-9E3B-4F6D-8A1C-2B7E9F04D6A3}');
  assert.equal(CATALOG.gateway.appId, '{A3E1C9F4-2D6B-4A8E-9C3F-7B1D4E6A9C21}');
});

test('installers write program files only: no per-user data, Gateway state, vault or keys are deleted or overwritten', () => {
  for (const rel of ['installer/DPDP-Setup.iss', 'gateway-installer/setup.iss']) {
    const iss = read(rel)
      .split('\n')
      .filter((l) => !l.trimStart().startsWith(';'))
      .join('\n');
    assert.doesNotMatch(iss, /\[InstallDelete\]/, rel);
    const destDirs = [...iss.matchAll(/DestDir:\s*"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(destDirs.length > 0);
    for (const d of destDirs) assert.match(d, /^\{app\}/, `${rel}: ${d}`);
    assert.doesNotMatch(iss, /\{(userappdata|localappdata|commonappdata)\}/, rel);
  }
  // The Gateway's service script keeps an existing registration (identity +
  // DPAPI-protected credentials) rather than reinstalling it.
  assert.match(
    read('gateway-installer/service/install-service.ps1'),
    /existing registration is KEPT on upgrade/,
  );
});

test('versions agree everywhere they are declared', () => {
  const desktop = json('desktop/package.json').version;
  assert.match(
    read('installer/DPDP-Setup.iss'),
    new RegExp(`#define MyAppVersion "${desktop.replace(/\./g, '\\.')}"`),
  );
  const agent = json('agent/package.json').version;
  assert.equal(json('gateway-app/package.json').version, agent);
  assert.match(
    read('agent/src/version.ts'),
    new RegExp(`AGENT_VERSION = '${agent.replace(/\./g, '\\.')}'`),
  );
});

test('package names produced by the builds match the catalog patterns', () => {
  assert.match(
    read('gateway-installer/setup.iss'),
    /OutputBaseFilename=DPDPGatewaySetup-\{#MyAppVersion\}/,
  );
  assert.match(
    read('installer/DPDP-Setup.iss'),
    /OutputBaseFilename=DPDP-Platform-Update-\{#MyAppVersion\}/,
  );
  assert.match('DPDPGatewaySetup-0.2.0.exe', new RegExp(CATALOG.gateway.packagePattern));
  assert.match('DPDP-Platform-Update-1.2.0.exe', new RegExp(CATALOG.desktop.packagePattern));
});

test('both installers ship the update manager into the app folder', () => {
  assert.match(
    read('installer/DPDP-Setup.iss'),
    /desktop\\dist\\client-updates\\\*"; DestDir: "\{app\}\\client-updates"/,
  );
  assert.match(
    read('gateway-installer/setup.iss'),
    /gateway-app\\client-updates\\\*"; DestDir: "\{app\}\\gateway-app\\client-updates"/,
  );
});

test('the applier is only ever used from an installed copy under Program Files', () => {
  const env = { ProgramFiles: 'C:\\Program Files' };
  const yes = () => true;
  const desk = resolveUpdateLayout(
    'C:\\Program Files\\DPDP Platform\\electron\\electron.exe',
    env,
    yes,
  );
  assert.equal(
    desk.applierPath,
    'C:\\Program Files\\DPDP Platform\\client-updates\\dpdp-update.ps1',
  );
  assert.equal(desk.relaunch.appDir, 'C:\\Program Files\\DPDP Platform\\app');
  const gw = resolveUpdateLayout(
    'C:\\Program Files\\DPDP Gateway\\gateway-app\\electron\\electron.exe',
    env,
    yes,
  );
  assert.equal(
    gw.applierPath,
    'C:\\Program Files\\DPDP Gateway\\gateway-app\\client-updates\\dpdp-update.ps1',
  );
  assert.equal(
    resolveUpdateLayout('C:\\Users\\a\\dev\\node_modules\\electron\\dist\\electron.exe', env, yes)
      .installed,
    false,
  );
  assert.equal(
    resolveUpdateLayout('C:\\Program Files Evil\\x\\electron\\electron.exe', env, yes).installed,
    false,
  );
  assert.equal(
    resolveUpdateLayout(
      'C:\\Program Files\\DPDP Platform\\electron\\electron.exe',
      env,
      () => false,
    ).installed,
    false,
  );
});

test('install requests accept only known components', () => {
  assert.equal(validateRequested('all'), 'all');
  assert.deepEqual(validateRequested(['gateway', 'gateway']), ['gateway']);
  assert.equal(validateRequested(['gateway', 'backend']), null);
  assert.equal(validateRequested([]), null);
  assert.equal(validateRequested('C:\\x.exe'), null);
});
