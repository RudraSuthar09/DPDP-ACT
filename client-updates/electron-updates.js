// Electron wiring of the shared update manager, used by BOTH apps' main
// processes (desktop/src/main.js and gateway-app/src/main.js). The renderer
// reaches it only through these IPC channels, each refused unless the app's
// own sender check passes (the DPDP Platform answers only the top frame of
// its trusted origin; Gateway Setup only its own local page). There is no
// local HTTP endpoint: nothing else on the machine can ask for a download.
//
//   updates:get-state       versions, connection, last check, progress
//   updates:check           fetch + verify the signed release information
//   updates:download        download + verify THIS app's installer (Downloads)
//   updates:install-latest  the same, then open it: the normal Setup wizard
//   updates:show-download   show the downloaded installer in Explorer
//
// Each app handles only its OWN component: Gateway Setup the Gateway, the
// DPDP Platform app the Platform app.
'use strict';

const os = require('node:os');
const path = require('node:path');
const { createUpdateController } = require('./update-controller');

const AUTO_CHECK_FIRST_MS = 45 * 1000;
const AUTO_CHECK_EVERY_MS = 6 * 3600 * 1000;

/** Where this copy is installed, or { installed:false } for a dev checkout. */
function resolveUpdateLayout(execPath = process.execPath, env = process.env) {
  const win = path.win32;
  const exeDir = win.dirname(execPath);
  if (win.basename(exeDir).toLowerCase() !== 'electron') return { installed: false };
  const productDir = win.dirname(exeDir);
  const programFiles = (env.ProgramFiles || 'C:\\Program Files').replace(/[\\/]+$/, '');
  if (!productDir.toLowerCase().startsWith(`${programFiles.toLowerCase()}\\`))
    return { installed: false };
  return { installed: true };
}

/**
 * @param {object} o
 *   callerComponent  'desktop' | 'gateway'
 *   isTrustedSender  (event) => boolean
 *   probeGateway     optional
 */
function registerUpdates(o) {
  const { app, ipcMain, net, shell } = require('electron');
  const layout = resolveUpdateLayout();
  const controller = createUpdateController({
    fetchImpl: (url, init) => net.fetch(url, init),
    userDataDir: app.getPath('userData'),
    tmpDir: os.tmpdir(),
    downloadsDir: app.getPath('downloads'),
    callerComponent: o.callerComponent,
    canInstall: layout.installed,
    // ShellExecute: the installer's own manifest/elevation logic asks Windows
    // for permission (UAC) exactly as when the user double-clicks it.
    openInstaller: (file) => shell.openPath(file),
    showInFolder: (file) => shell.showItemInFolder(file),
    appVersion: app.getVersion(),
    quitApp: () => app.quit(),
    probeGateway: o.probeGateway,
    // No push channel: both UIs poll updates:get-state.
    send: () => {},
  });
  controller.start();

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
    'updates:download',
    guarded(() => controller.download(o.callerComponent)),
  );
  ipcMain.handle(
    'updates:install-latest',
    guarded(() => controller.download(o.callerComponent, { launch: true })),
  );
  ipcMain.handle(
    'updates:show-download',
    guarded(() => controller.showDownloaded()),
  );

  // Background checks keep the state fresh for the update notice; nothing is
  // downloaded or started without the user's click.
  const first = setTimeout(() => void controller.check(), AUTO_CHECK_FIRST_MS);
  const every = setInterval(() => void controller.check(), AUTO_CHECK_EVERY_MS);
  first.unref?.();
  every.unref?.();
  return controller;
}

module.exports = { registerUpdates, resolveUpdateLayout };
