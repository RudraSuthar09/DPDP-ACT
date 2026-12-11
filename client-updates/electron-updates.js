// Electron wiring of the shared update manager, used by BOTH apps' main
// processes (desktop/src/main.js and gateway-app/src/main.js). The renderer
// reaches it only through three IPC channels, each refused unless the app's
// own sender check passes (the DPDP Platform answers only the top frame of
// its trusted origin; Gateway Setup only its own local page). There is no
// local HTTP endpoint: nothing else on the machine can ask for an update.
//
// Installed layouts (paths derived from THIS process, never from the caller):
//   DPDP Platform:  {app}\electron\electron.exe, {app}\app, {app}\client-updates
//   Gateway Setup:  {app}\gateway-app\electron\electron.exe, ...\app, ...\client-updates
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUpdateController } = require('./update-controller');
const core = require('./update-core');

const AUTO_CHECK_FIRST_MS = 45 * 1000;
const AUTO_CHECK_EVERY_MS = 6 * 3600 * 1000;

/** Where this copy is installed, or { installed:false } for a dev checkout. */
function resolveUpdateLayout(
  execPath = process.execPath,
  env = process.env,
  exists = fs.existsSync,
) {
  const win = path.win32;
  const exeDir = win.dirname(execPath);
  if (win.basename(exeDir).toLowerCase() !== 'electron') return { installed: false };
  const productDir = win.dirname(exeDir);
  const applierPath = win.join(productDir, 'client-updates', 'dpdp-update.ps1');
  const programFiles = (env.ProgramFiles || 'C:\\Program Files').replace(/[\\/]+$/, '');
  // The applier runs elevated: only ever a copy under Program Files (admin-only).
  if (!productDir.toLowerCase().startsWith(`${programFiles.toLowerCase()}\\`))
    return { installed: false };
  if (!exists(applierPath)) return { installed: false };
  return {
    installed: true,
    applierPath,
    relaunch: { exe: execPath, appDir: win.join(productDir, 'app') },
  };
}

function validateRequested(input) {
  if (input === 'all') return 'all';
  if (
    Array.isArray(input) &&
    input.length > 0 &&
    input.length <= core.COMPONENTS.length &&
    input.every((c) => core.COMPONENTS.includes(c))
  ) {
    return [...new Set(input)];
  }
  return null;
}

/**
 * @param {object} o
 *   callerComponent  'desktop' | 'gateway'
 *   isTrustedSender  (event) => boolean
 *   probeGateway     optional
 */
function registerUpdates(o) {
  const { app, ipcMain, net } = require('electron');
  const layout = resolveUpdateLayout();
  const controller = createUpdateController({
    fetchImpl: (url, init) => net.fetch(url, init),
    userDataDir: app.getPath('userData'),
    tmpDir: os.tmpdir(),
    callerComponent: o.callerComponent,
    applierPath: layout.installed ? layout.applierPath : null,
    relaunch: layout.installed ? layout.relaunch : null,
    appVersion: app.getVersion(),
    quitApp: () => app.quit(),
    probeGateway: o.probeGateway,
    // No push channel: both UIs poll updates:get-state while an update runs
    // (the preloads expose no ipcRenderer.on).
    send: () => {},
  });
  controller.resumeAfterRestart();

  const guarded =
    (fn) =>
    (event, ...args) => {
      if (!o.isTrustedSender(event)) return { ok: false, error: 'UNTRUSTED_ORIGIN' };
      return fn(...args);
    };
  ipcMain.handle(
    'updates:get-state',
    guarded(() => controller.snapshot()),
  );
  ipcMain.handle(
    'updates:check',
    guarded(() => controller.check()),
  );
  ipcMain.handle(
    'updates:install',
    guarded((input) => {
      const requested = validateRequested(input);
      if (!requested) return { ok: false, error: 'Choose what to update.' };
      return controller.install(requested);
    }),
  );

  // Background checks keep the state fresh for the UI's update notice;
  // nothing is downloaded or installed without the user's click.
  const first = setTimeout(() => void controller.check(), AUTO_CHECK_FIRST_MS);
  const every = setInterval(() => void controller.check(), AUTO_CHECK_EVERY_MS);
  first.unref?.();
  every.unref?.();
  return controller;
}

module.exports = { registerUpdates, resolveUpdateLayout, validateRequested };
