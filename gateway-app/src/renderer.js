// Renderer -- runs under contextIsolation:true, sandbox:true. Only
// `window.gateway.*` (preload.js's narrow bridge) and plain DOM APIs are
// available; there is no Node `require` here at all.
'use strict';

const screens = [
  'welcome',
  'connect',
  'pair',
  'verify',
  'complete',
  'status',
  'sources',
  'vault',
  'updates',
];
function showScreen(name) {
  for (const s of screens) {
    document.getElementById(`screen-${s}`).classList.toggle('active', s === name);
  }
}

function setError(elId, message) {
  const el = document.getElementById(elId);
  if (!message) {
    el.classList.remove('show');
    el.textContent = '';
  } else {
    el.textContent = message;
    el.classList.add('show');
  }
}

/** Same mechanics as setError, for a success/progress line. */
function setNotice(elId, message) {
  setError(elId, message);
}

function setBusy(buttonEl, busy, busyLabel, idleLabel) {
  buttonEl.disabled = busy;
  buttonEl.innerHTML = busy ? `<span class="spinner"></span>${busyLabel}` : idleLabel;
}

// In-memory only -- never written to disk/localStorage by this app. The
// enrolment code itself is handed straight to the elevated helper and
// never stored here beyond the lifetime of this one pairing attempt.
let workspaceUrl = null;

// --- Screen A: Welcome ------------------------------------------------------

document.getElementById('btn-welcome-start').addEventListener('click', () => showScreen('connect'));

// --- Screen B: Connect workspace --------------------------------------------

document.getElementById('btn-connect-back').addEventListener('click', () => showScreen('welcome'));

document.getElementById('btn-connect-continue').addEventListener('click', async () => {
  const input = document.getElementById('connect-url');
  const btn = document.getElementById('btn-connect-continue');
  setError('connect-error', null);
  setBusy(btn, true, 'Checking...', 'Continue');
  try {
    const result = await window.gateway.validateWorkspaceUrl(input.value);
    if (!result.ok) {
      setError('connect-error', result.reason);
      return;
    }
    workspaceUrl = result.url;
    showScreen('pair');
  } finally {
    setBusy(btn, false, '', 'Continue');
  }
});

// --- Screen C: Pair device --------------------------------------------------

document.getElementById('btn-pair-back').addEventListener('click', () => showScreen('connect'));

document.getElementById('btn-pair-submit').addEventListener('click', async () => {
  const code = document.getElementById('pair-code').value.trim();
  const name = document.getElementById('pair-name').value.trim();
  const btn = document.getElementById('btn-pair-submit');
  setError('pair-error', null);

  if (!code) {
    setError('pair-error', 'Enter the enrolment code from your DPDP dashboard.');
    return;
  }
  if (!workspaceUrl) {
    // Defensive -- Screen B always runs first in the normal flow.
    setError('pair-error', 'The DPDP server address is missing. Go back and re-enter it.');
    return;
  }

  setBusy(btn, true, 'Requesting permission...', 'Pair device');
  try {
    const result = await window.gateway.pair(code, workspaceUrl, name || undefined);
    if (!result.ok) {
      setError(
        'pair-error',
        result.cancelled
          ? 'Windows permission was not granted. Pairing requires a one-time confirmation to configure the Gateway service.'
          : result.error || 'Could not pair this device. Check the code and try again.',
      );
      return;
    }
    showScreen('verify');
    startVerification();
  } finally {
    setBusy(btn, false, '', 'Pair device');
  }
});

// --- Screen D: Verify connection ---------------------------------------------

// Stable codes from the service's local status (agent/src/startup-tasks.ts,
// sources-file.ts). Never contains backend text or secrets.
const ENROLLMENT_ERROR_TEXT = {
  CODE_REJECTED:
    'DPDP rejected the enrolment code. It may be mistyped, expired (codes last about 15 minutes), already used, or your workspace may already have an active Gateway (revoke it in the dashboard first). Generate a new code and try again.',
  BACKEND_UNREACHABLE:
    "The Gateway could not reach DPDP at the server address you entered. Check the address, this computer's internet connection and any proxy, then click Try again.",
  WRONG_SERVER:
    "The address you entered answered, but it is not the DPDP server (it may be the dashboard's web address). Go Back and enter the server address shown in your DPDP dashboard next to the enrolment code.",
  CREDENTIAL_UNREADABLE:
    'The saved Gateway credential cannot be read on this computer. Use Remove Gateway, then pair again with a new code.',
  CREDENTIAL_REVOKED:
    'This Gateway was revoked or its credential expired in DPDP. Use Remove Gateway, then pair again with a new code.',
  PROXY_AUTH_FAILED:
    "Your network's proxy server rejected the Gateway's proxy credentials. An administrator needs to check proxy-credentials.json (see the DPDP Gateway README) and restart the service.",
  PROXY_UNREACHABLE:
    'The proxy server configured for the Gateway could not be reached or refused the connection. The Gateway never bypasses a configured proxy; an administrator needs to check the proxy settings.',
  TLS_CERTIFICATE_REJECTED:
    "The DPDP workspace's security certificate was not trusted. If your network inspects HTTPS traffic, an administrator must add your organisation's CA certificate to the Gateway configuration (see the DPDP Gateway README).",
  PROTECTION_UNAVAILABLE:
    'Windows credential protection (DPAPI) is not working for the Gateway service account, so credentials cannot be stored. Reinstall DPDP Gateway; if it persists, contact support.',
};
// Heartbeat failure codes (agent transport.ts) that need an administrator.
// Transient ones (timeouts, DNS, HTTP 5xx) are deliberately not shown.
const NETWORK_ERROR_TO_TEXT_KEY = {
  PROXY_AUTH_FAILED: 'PROXY_AUTH_FAILED',
  PROXY_REFUSED: 'PROXY_UNREACHABLE',
  PROXY_UNREACHABLE: 'PROXY_UNREACHABLE',
  TLS_UNTRUSTED: 'TLS_CERTIFICATE_REJECTED',
  TLS_HOSTNAME_MISMATCH: 'TLS_CERTIFICATE_REJECTED',
  TLS_FAILED: 'TLS_CERTIFICATE_REJECTED',
};
const SOURCES_ERROR_TEXT = {
  UNDECRYPTABLE:
    'Saved source credentials cannot be decrypted (the service account changed). Re-add the affected sources.',
  CORRUPT: 'The sources file is damaged. It was left unchanged; contact support.',
  UNSUPPORTED_VERSION:
    'The sources file was written by a newer Gateway version. Upgrade instead of downgrading.',
  PROTECTION_UNAVAILABLE:
    'Source credentials are encrypted but Windows credential protection is unavailable.',
  TLS_CA_INVALID:
    'A database source\'s CA certificate file could not be used, so that source is disabled. An administrator needs to fix its "sslCaFile" (see the DPDP Gateway README) and restart the service.',
};

let verifyTimer = null;
let verifyAttempts = 0;
let lastVerifyFailure = null;
// ~150 s at 1.5 s intervals: covers the service restart plus the agent's own
// bounded enrolment retries (about 30 s when DPDP refuses connections, up to
// ~80 s when connections time out), so the agent's real reason is shown
// instead of a generic timeout.
const VERIFY_MAX_ATTEMPTS = 100;
const VERIFY_INTERVAL_MS = 1500;
// Failures that retrying with the same address and code cannot fix.
const VERIFY_NO_RETRY = new Set([
  'CODE_REJECTED',
  'WRONG_SERVER',
  'CREDENTIAL_UNREADABLE',
  'PROTECTION_UNAVAILABLE',
]);

function setCheck(id, done) {
  const el = document.getElementById(id);
  el.classList.toggle('done', done);
  el.querySelector('.icon').innerHTML = done ? '&#10003;' : '&#9675;';
}

function stopVerification() {
  if (verifyTimer) clearTimeout(verifyTimer);
  verifyTimer = null;
}

async function verifyTick() {
  verifyAttempts += 1;
  const result = await window.gateway.getStatus();

  const reachable = result.reachable === true;
  setCheck('check-service', reachable);

  const gw = reachable && result.health ? result.health.gateway : null;
  const enrolled = !!(gw && gw.enrolled);
  setCheck('check-enrolled', enrolled);

  setCheck('check-heartbeat', enrolled && gw.heartbeat === 'connected');

  if (reachable && enrolled && gw.heartbeat === 'connected') {
    stopVerification();
    setTimeout(() => showScreen('complete'), 600);
    return;
  }

  // Not this computer's Gateway service at all (another program owns the port,
  // or the service is not installed): waiting cannot help.
  if (result.problem === 'PORT_IN_USE' || result.problem === 'SERVICE_MISSING') {
    stopVerification();
    lastVerifyFailure = result.problem;
    setError('verify-error', result.error);
    document.getElementById('btn-verify-retry').style.display =
      result.problem === 'PORT_IN_USE' ? '' : 'none';
    return;
  }

  // The service reports WHY pairing failed (after its own bounded retries);
  // stop waiting and say so.
  const failure =
    gw &&
    (gw.enrollmentError ||
      (gw.credentialProtection === 'unavailable' ? 'PROTECTION_UNAVAILABLE' : null));
  if (failure) {
    stopVerification();
    lastVerifyFailure = failure;
    setError(
      'verify-error',
      ENROLLMENT_ERROR_TEXT[failure] || 'Pairing failed. Check the Gateway logs.',
    );
    document.getElementById('btn-verify-retry').style.display = VERIFY_NO_RETRY.has(failure)
      ? 'none'
      : '';
    return;
  }

  if (verifyAttempts >= VERIFY_MAX_ATTEMPTS) {
    stopVerification();
    lastVerifyFailure = 'TIMEOUT';
    setError(
      'verify-error',
      reachable
        ? 'The Gateway has not finished connecting to DPDP yet. Click Try again to restart the connection attempt, or go Back to check the server address and code.'
        : result.error ||
            'The Gateway service is not responding on this computer. Click Try again to restart it; if this keeps happening, reinstall DPDP Gateway.',
    );
    document.getElementById('btn-verify-retry').style.display = '';
    return;
  }

  verifyTimer = setTimeout(verifyTick, VERIFY_INTERVAL_MS);
}

function startVerification() {
  verifyAttempts = 0;
  lastVerifyFailure = null;
  setError('verify-error', null);
  document.getElementById('btn-verify-retry').style.display = 'none';
  for (const id of ['check-service', 'check-enrolled', 'check-heartbeat']) setCheck(id, false);
  verifyTick();
}

document.getElementById('btn-verify-cancel').addEventListener('click', () => {
  stopVerification();
  // A wrong server address is fixed on the address screen, everything else on the code screen.
  showScreen(lastVerifyFailure === 'WRONG_SERVER' ? 'connect' : 'pair');
});

// "Try again" must make the SERVICE try again: after its bounded retries the
// agent waits for a restart, and simply re-reading its status would never
// change anything. A restart re-attempts the still-pending enrolment code.
document.getElementById('btn-verify-retry').addEventListener('click', async () => {
  const btn = document.getElementById('btn-verify-retry');
  setBusy(btn, true, 'Requesting permission...', 'Try again');
  setError('verify-error', null);
  try {
    const result = await window.gateway.reconnect();
    if (!result.ok) {
      setError(
        'verify-error',
        result.cancelled
          ? 'Windows permission was not granted. Trying again needs a one-time confirmation to restart the Gateway service.'
          : result.error || 'Could not restart the Gateway service.',
      );
      return;
    }
    startVerification();
  } finally {
    setBusy(btn, false, '', 'Try again');
  }
});

// --- Screen E: Complete ------------------------------------------------------

document.getElementById('btn-complete-status').addEventListener('click', () => {
  showScreen('status');
  startStatusPolling();
});

document.getElementById('btn-complete-vault').addEventListener('click', async () => {
  startStatusPolling();
  await openVaultScreen();
});

// --- Status screen -----------------------------------------------------------

const HEARTBEAT_LABEL = {
  connecting: { text: 'Connecting...', cls: 'degraded' },
  connected: { text: 'Connected', cls: 'connected' },
  degraded: { text: 'Reconnecting...', cls: 'degraded' },
  auth_failed: { text: 'Revoked -- action needed', cls: 'error' },
  stopped: { text: 'Stopped', cls: 'unknown' },
  disabled: { text: 'Not configured', cls: 'unknown' },
};

function renderBadge(elId, heartbeat, reachable) {
  const el = document.getElementById(elId);
  if (!reachable) {
    el.innerHTML = '<span class="badge error"><span class="dot"></span>Service unreachable</span>';
    return;
  }
  const label = HEARTBEAT_LABEL[heartbeat] || { text: 'Unknown', cls: 'unknown' };
  el.innerHTML = `<span class="badge ${label.cls}"><span class="dot"></span>${label.text}</span>`;
}

function formatRelativeTime(iso) {
  if (!iso) return 'Never';
  const diffMs = Date.now() - new Date(iso).getTime();
  const sec = Math.round(diffMs / 1000);
  if (sec < 5) return 'Just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  return `${hr}h ago`;
}

let statusTimer = null;
let lastKnownSourceKinds = {};
let lastKnownWriteLocations = 0;
/** Whether the last status read came from THIS computer's Gateway service.
 *  Removal behaves differently when it did not — see the Remove handler. */
let lastKnownReachable = false;
/** Folders approved here that have not reached DPDP yet (the service reports
 *  this; it is >0 only while DPDP is unreachable or the service is restarting). */
let lastKnownPendingAuthorizations = 0;

async function refreshStatus() {
  const [status, config] = await Promise.all([
    window.gateway.getStatus(),
    window.gateway.getConfig(),
  ]);
  const gw = status.reachable && status.health ? status.health.gateway : null;

  renderBadge('status-badge', gw ? gw.heartbeat : null, status.reachable);
  document.getElementById('status-workspace').textContent =
    config.controlPlaneUrl || 'Not configured';
  // Only the running service knows whether this computer is enrolled: while
  // it cannot be reached the answer is UNKNOWN (a crash-looping service once
  // made an enrolled Gateway read "Not enrolled" here).
  document.getElementById('status-device').textContent = !status.reachable
    ? 'Unknown (the Gateway service is not running)'
    : (gw && gw.enrolled && gw.deviceId) || 'Not enrolled';
  document.getElementById('status-heartbeat').textContent = gw
    ? formatRelativeTime(gw.lastHeartbeatAt)
    : '-';
  document.getElementById('status-version').textContent =
    (status.health && status.health.agentVersion) || '-';
  document.getElementById('status-sources').textContent = gw ? String(gw.sourcesConfigured) : '-';

  const problems = [];
  if (!status.reachable) problems.push(status.error);
  if (gw && gw.credentialProtection === 'unavailable')
    problems.push(ENROLLMENT_ERROR_TEXT.PROTECTION_UNAVAILABLE);
  if (gw && gw.enrollmentError && ENROLLMENT_ERROR_TEXT[gw.enrollmentError])
    problems.push(ENROLLMENT_ERROR_TEXT[gw.enrollmentError]);
  const net = gw && gw.network;
  if (net && net.proxyCredentialsError) {
    problems.push(
      "The Gateway's proxy credentials file could not be used. An administrator needs to write it again in plain form and restart the service (see the DPDP Gateway README).",
    );
  }
  const heartbeatProblem = net && NETWORK_ERROR_TO_TEXT_KEY[net.lastErrorCode];
  if (heartbeatProblem && heartbeatProblem !== gw.enrollmentError)
    problems.push(ENROLLMENT_ERROR_TEXT[heartbeatProblem]);
  if (gw && gw.sourcesError)
    problems.push(SOURCES_ERROR_TEXT[gw.sourcesError] || 'Data sources could not be loaded.');
  setError('status-error', problems.length ? problems.join(' ') : null);

  workspaceUrl = config.controlPlaneUrl || workspaceUrl;
  lastKnownSourceKinds = (gw && gw.sourceKinds) || {};
  lastKnownWriteLocations = (gw && Number(gw.storageRootsConfigured)) || 0;
  lastKnownReachable = status.reachable === true;
  lastKnownPendingAuthorizations = (gw && Number(gw.pendingFolderAuthorizations)) || 0;
}

function startStatusPolling() {
  refreshStatus();
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = setInterval(refreshStatus, 5000);
}

document.getElementById('btn-status-reconnect').addEventListener('click', async () => {
  const btn = document.getElementById('btn-status-reconnect');
  setBusy(btn, true, 'Reconnecting...', 'Reconnect');
  setError('status-error', null);
  try {
    const result = await window.gateway.reconnect();
    if (!result.ok) {
      setError(
        'status-error',
        result.cancelled ? 'Permission was not granted.' : result.error || 'Could not reconnect.',
      );
    } else {
      setTimeout(refreshStatus, 2000);
    }
  } finally {
    setBusy(btn, false, '', 'Reconnect');
  }
});

document.getElementById('btn-status-remove').addEventListener('click', async () => {
  // Removal is performed BY THE SERVICE, under its own identity, using the
  // authenticated de-enrolment call — this app only queues the request. So
  // when the service cannot currently run, say so plainly instead of
  // implying the workspace has already been told.
  const confirmed = window.confirm(
    lastKnownReachable
      ? 'Remove this Gateway? It will be de-enrolled from your DPDP workspace, and you will need a new enrolment code to reconnect.'
      : 'Remove this Gateway?\n\nThe Gateway service is not answering right now, so removal is QUEUED: it completes the next time the service runs, which also clears the saved credential. Fix the problem shown above first (for example stop whatever else is using port 7071). You will need a new enrolment code to reconnect.',
  );
  if (!confirmed) return;

  const btn = document.getElementById('btn-status-remove');
  setBusy(btn, true, 'Removing...', 'Remove Gateway');
  setError('status-error', null);
  try {
    const result = await window.gateway.remove();
    if (!result.ok) {
      setError(
        'status-error',
        result.cancelled
          ? 'Permission was not granted.'
          : result.error || 'Could not remove the Gateway.',
      );
      return;
    }
    if (statusTimer) clearInterval(statusTimer);
    workspaceUrl = null;
    showScreen('welcome');
  } finally {
    setBusy(btn, false, '', 'Remove Gateway');
  }
});

// --- Source configuration ---------------------------------------------------

const DB_KINDS = new Set(['postgresql', 'mysql', 'sqlserver']);
const KIND_LABEL = {
  postgresql: 'PostgreSQL',
  mysql: 'MySQL',
  sqlserver: 'SQL Server',
  filesystem: 'Folder (any files)',
  csv: 'Folder (CSV)',
  excel: 'Folder (Excel)',
};

function renderSourcesList() {
  // DOM nodes + textContent only: nothing from the service is ever parsed as HTML.
  const list = document.getElementById('sources-list');
  list.replaceChildren();
  const entries = Object.entries(lastKnownSourceKinds);
  if (lastKnownWriteLocations > 0) entries.push(['__write__', lastKnownWriteLocations]);
  if (entries.length === 0) {
    const li = document.createElement('li');
    li.textContent = 'No sources configured yet';
    list.appendChild(li);
    return;
  }
  for (const [kind, count] of entries) {
    const li = document.createElement('li');
    li.className = 'done';
    li.textContent =
      kind === '__write__'
        ? `Folders DPDP may write to × ${Number(count)}`
        : `${KIND_LABEL[kind] || kind} × ${Number(count)}`;
    list.appendChild(li);
  }
}

/** ADVANCED pane only: a database needs connection fields, a folder needs a
 *  path. The customer pane above has no type to choose. */
function updateSourceFieldVisibility() {
  const isDb = DB_KINDS.has(document.getElementById('source-kind').value);
  document.getElementById('source-fields-db').style.display = isDb ? '' : 'none';
  document.getElementById('source-fields-file').style.display = isDb ? 'none' : '';
}

function clearSourceForm() {
  for (const id of [
    'source-id',
    'source-host',
    'source-port',
    'source-user',
    'source-password',
    'source-database',
    'source-root-advanced',
  ]) {
    document.getElementById(id).value = '';
  }
  updateSourceFieldVisibility();
}

function clearFolderForm() {
  document.getElementById('source-root').value = '';
  document.getElementById('source-access').value = 'read';
}

document.getElementById('btn-status-sources').addEventListener('click', () => {
  renderSourcesList();
  updateSourceFieldVisibility();
  setError('sources-error', null);
  showScreen('sources');
});

document.getElementById('source-kind').addEventListener('change', updateSourceFieldVisibility);

// Native folder picker: nobody types a path. The chosen folder still goes
// through the same validated route, which re-checks it.
document.getElementById('btn-pick-folder').addEventListener('click', async () => {
  setError('sources-error', null);
  const result = await window.gateway.pickFolder();
  if (result && result.ok && !result.canceled && result.path) {
    document.getElementById('source-root').value = result.path;
  }
});

// THE customer action: approve a folder. No ids are entered anywhere — the
// service asks DPDP for them and reports back through the status screen.
document.getElementById('btn-sources-approve').addEventListener('click', async () => {
  const root = document.getElementById('source-root').value;
  const access = document.getElementById('source-access').value;
  const btn = document.getElementById('btn-sources-approve');
  setError('sources-error', null);
  setNotice('sources-notice', null);
  setBusy(btn, true, 'Allowing...', 'Allow this folder');
  try {
    const result = await window.gateway.authorizeFolder(root, access);
    if (!result.ok) {
      setError(
        'sources-error',
        result.cancelled
          ? 'Permission was not granted.'
          : result.error || 'Could not allow this folder.',
      );
      return;
    }
    clearFolderForm();
    await refreshStatus();
    renderSourcesList();
    // The approval is DURABLY QUEUED at this point, and the service registers
    // it with DPDP on the restart this action just triggered. Say exactly
    // that — claiming it is already in DPDP would be a guess, and the status
    // line below reports it for real once the service confirms.
    setNotice(
      'sources-notice',
      lastKnownPendingAuthorizations > 0
        ? 'Folder allowed and saved. It is waiting to reach DPDP — this page updates by itself when it does.'
        : 'Folder allowed. It appears in DPDP under Sources & Storage within a few seconds.',
    );
  } finally {
    setBusy(btn, false, '', 'Allow this folder');
  }
});

document.getElementById('btn-sources-back').addEventListener('click', () => {
  document.getElementById('source-password').value = '';
  showScreen('status');
});

document.getElementById('btn-sources-add').addEventListener('click', async () => {
  const kind = document.getElementById('source-kind').value;
  const input = { sourceId: document.getElementById('source-id').value.trim(), kind };
  if (DB_KINDS.has(kind)) {
    input.connection = {
      host: document.getElementById('source-host').value,
      port: document.getElementById('source-port').value,
      user: document.getElementById('source-user').value,
      password: document.getElementById('source-password').value,
      database: document.getElementById('source-database').value,
    };
  } else {
    input.root = document.getElementById('source-root-advanced').value;
  }

  const btn = document.getElementById('btn-sources-add');
  setError('sources-error', null);
  setBusy(btn, true, 'Adding source...', 'Add source');
  try {
    // Validated (again) in the main process, then in the agent itself.
    const result = await window.gateway.addSource(input);
    if (!result.ok) {
      setError(
        'sources-error',
        result.cancelled
          ? 'Permission was not granted.'
          : result.error || 'Could not add this source.',
      );
      return;
    }
    clearSourceForm();
    await refreshStatus();
    renderSourcesList();
  } finally {
    setBusy(btn, false, '', 'Add source');
  }
});

// --- Initial load: if already enrolled, skip straight to status ------------

(async () => {
  const status = await window.gateway.getStatus();
  const enrolled = !!(
    status.reachable &&
    status.health &&
    status.health.gateway &&
    status.health.gateway.enrolled
  );
  // The status screen is the ONLY place with Reconnect and Remove Gateway, so
  // anything other than a fresh, healthy, unpaired install belongs there:
  //
  //   - already paired            -> status (as before);
  //   - service installed but not
  //     answering (another program
  //     on port 7071, or a service
  //     that keeps stopping)      -> status, DEGRADED: the real problem is
  //                                  shown and the lifecycle actions are
  //                                  reachable.
  //
  // Before this, such a machine was stranded on the pairing screen: pairing
  // refuses while a local credential exists, and Remove Gateway was out of
  // reach — an unrecoverable dead end. A fresh install (reachable, not yet
  // paired) still starts on the welcome/pairing flow, and a machine with no
  // service at all still gets the installer guidance.
  const serviceInstalled = status.problem !== 'SERVICE_MISSING';
  if (enrolled || (!status.reachable && serviceInstalled)) {
    showScreen('status');
    startStatusPolling();
  }
})();

// --- Vault & exports ------------------------------------------------------------

async function refreshVault() {
  const v = await window.gateway.getVault();
  document.getElementById('vault-root').textContent = v.vaultRoot || 'Not set yet';
  document.getElementById('vault-state').textContent = v.state || '-';
  document.getElementById('vault-count').textContent =
    v.vaultRoot && typeof v.submissions === 'number' ? String(v.submissions) : '-';
  const input = document.getElementById('vault-path');
  if (!input.value) input.value = v.vaultRoot || v.defaultRoot;
}

async function openVaultScreen() {
  setError('vault-error', null);
  setNotice('vault-notice', null);
  showScreen('vault');
  await refreshVault();
}

document.getElementById('btn-status-vault').addEventListener('click', openVaultScreen);

document.getElementById('btn-vault-back').addEventListener('click', () => showScreen('status'));

document.getElementById('btn-vault-pick').addEventListener('click', async () => {
  const result = await window.gateway.pickFolder();
  if (result && result.ok && !result.canceled && result.path) {
    document.getElementById('vault-path').value = result.path;
  }
});

document.getElementById('btn-vault-save').addEventListener('click', async () => {
  const btn = document.getElementById('btn-vault-save');
  setError('vault-error', null);
  setNotice('vault-notice', null);
  setBusy(btn, true, 'Setting up...', 'Use this folder');
  try {
    const result = await window.gateway.setVault(document.getElementById('vault-path').value);
    if (!result.ok) {
      setError(
        'vault-error',
        result.cancelled
          ? 'Permission was not granted.'
          : result.error || 'Could not set the vault folder.',
      );
      return;
    }
    // The helper only reports success after the restarted service wrote to the
    // folder and loaded its backup key, so "ready" here is verified.
    setNotice(
      'vault-notice',
      'Vault folder ready and verified. New consent records will be saved here.',
    );
    await refreshVault();
  } finally {
    setBusy(btn, false, '', 'Use this folder');
  }
});

async function runExport(request, btn, idleLabel) {
  setError('vault-error', null);
  setNotice('vault-notice', null);
  setBusy(btn, true, 'Exporting...', idleLabel);
  try {
    const result = await window.gateway.exportVault(request);
    if (!result.ok) {
      setError('vault-error', result.error || 'The export failed.');
      return;
    }
    setNotice('vault-notice', `Saved: ${result.path || result.folder}`);
  } finally {
    setBusy(btn, false, '', idleLabel);
  }
}

for (const btn of document.querySelectorAll('[data-export-format]')) {
  const label = btn.textContent;
  btn.addEventListener('click', () =>
    runExport({ kind: 'register', format: btn.getAttribute('data-export-format') }, btn, label),
  );
}

document.getElementById('btn-vault-person').addEventListener('click', () => {
  const btn = document.getElementById('btn-vault-person');
  runExport(
    {
      kind: 'person',
      by: document.getElementById('vault-person-by').value,
      value: document.getElementById('vault-person-value').value,
    },
    btn,
    'Export',
  );
});

document.getElementById('btn-vault-open').addEventListener('click', async () => {
  const result = await window.gateway.openExports();
  if (!result.ok) setError('vault-error', result.error || 'Could not open the exports folder.');
});

// --- Software updates ---------------------------------------------------------
// Everything shown here comes from the shared update manager in the main
// process (signed release information + this computer's installed versions).
const UPDATE_PHASES = {
  downloading: 'Downloading',
  starting: 'Starting the update...',
  permission:
    'Waiting for Windows permission... (look for the Windows prompt; it may be behind this window or flashing in the taskbar)',
  verifying: 'Checking the update...',
  'waiting-for-app': 'Closing Gateway Setup to update it. It reopens by itself.',
  installing: 'Installing',
  checking: 'Checking that everything works...',
  'rolling-back': 'Something went wrong; restoring the previous version...',
};
const CONNECTION_TEXT = {
  connected: 'Connected',
  connecting: 'Connecting...',
  degraded: 'Connection problems',
  auth_failed: 'Not paired (sign-in rejected)',
  stopped: 'Stopped',
  disabled: 'Not paired',
};
let updatesPoll = null;

function versionText(c) {
  if (!c || !c.installed) return 'Not installed';
  if (c.updateAvailable)
    return `${c.installed} -> ${c.latest} available${c.required ? ' (required)' : ''}`;
  return c.latest ? `${c.installed} (up to date)` : c.installed;
}

function renderUpdates(state) {
  if (!state || state.error === 'UNTRUSTED_ORIGIN') return;
  const byName = Object.fromEntries((state.components || []).map((c) => [c.component, c]));
  document.getElementById('updates-gateway').textContent = versionText(byName.gateway);
  const desk = byName.desktop;
  document.getElementById('updates-desktop-row').style.display =
    desk && desk.installed ? '' : 'none';
  document.getElementById('updates-desktop').textContent = versionText(desk);
  const conn = state.gateway;
  document.getElementById('updates-connection').textContent = !conn
    ? '-'
    : !conn.running
      ? 'Service not running'
      : CONNECTION_TEXT[conn.connection] || (conn.enrolled ? 'Paired' : 'Not paired');
  document.getElementById('updates-checked').textContent = state.lastCheckedAt
    ? new Date(state.lastCheckedAt).toLocaleString()
    : 'Not yet';

  const notes = (state.components || [])
    .filter((c) => c.updateAvailable && c.notes)
    .map((c) => `${c.displayName} ${c.latest}: ${c.notes}`);
  const notesBox = document.getElementById('updates-notes');
  notesBox.textContent = notes.join('\n\n');
  notesBox.classList.toggle('show', !!notes.length);

  const progress = document.getElementById('updates-progress');
  const b = state.busy;
  let text = '';
  if (b) {
    text = UPDATE_PHASES[b.phase] || b.message || 'Working...';
    if (b.phase === 'downloading' && b.total)
      text += ` ${b.component === 'desktop' ? 'DPDP Platform' : 'DPDP Gateway'}: ${Math.floor((100 * (b.received || 0)) / b.total)}%`;
    if (b.phase === 'installing' && b.message) text = b.message;
  } else if (state.lastCheckOk && !state.updatesAvailable && !state.lastResult) {
    // Only after a signed release manifest was fetched AND verified.
    text = 'You are up to date.';
  } else if (state.lastResult) {
    const r = state.lastResult;
    const lines = (r.results || []).map(
      (x) =>
        `${x.component === 'desktop' ? 'DPDP Platform' : 'DPDP Gateway'} ${x.from || ''} -> ${x.to || ''}: ${x.outcome === 'updated' ? 'updated' : x.rolledBack ? 'failed, previous version restored' : 'failed'}${x.reconnected === true ? ', reconnected' : x.reconnected === false ? ', reconnecting' : ''}`,
    );
    text = [r.message || '', ...lines].filter(Boolean).join('\n');
  }
  progress.textContent = text;
  progress.classList.toggle('show', !!text);

  const err = document.getElementById('updates-error');
  const trustNote =
    state.releaseTrust === 'test'
      ? ' This is a test build: it accepts only test-signed releases, not production updates.'
      : '';
  err.textContent = state.lastError
    ? (state.lastErrorText || 'Could not check for updates. Try again later.') + trustNote
    : '';
  err.classList.toggle('show', !!state.lastError);

  const install = document.getElementById('btn-updates-install');
  install.disabled = !!b || !state.updatesAvailable || !state.canInstall;
  install.textContent =
    (state.components || []).filter((c) => c.updateAvailable).length > 1
      ? 'Update all'
      : 'Update now';
  document.getElementById('btn-updates-check').disabled = !!b;

  const notice = document.getElementById('status-update-notice');
  notice.textContent = state.updatesAvailable
    ? 'A software update is available. Open Software updates to install it.'
    : '';
  notice.classList.toggle('show', !!state.updatesAvailable);

  if (b && !updatesPoll) {
    updatesPoll = setInterval(async () => renderUpdates(await window.gateway.getUpdates()), 1000);
  } else if (!b && updatesPoll) {
    clearInterval(updatesPoll);
    updatesPoll = null;
  }
}

async function openUpdatesScreen() {
  showScreen('updates');
  renderUpdates(await window.gateway.getUpdates());
  renderUpdates(await window.gateway.checkUpdates());
}

document.getElementById('btn-status-updates').addEventListener('click', openUpdatesScreen);
document.getElementById('btn-updates-back').addEventListener('click', () => showScreen('status'));
document.getElementById('btn-updates-check').addEventListener('click', async () => {
  renderUpdates(await window.gateway.checkUpdates());
});
document.getElementById('btn-updates-install').addEventListener('click', async () => {
  const err = document.getElementById('updates-error');
  err.classList.remove('show');
  const res = await window.gateway.installUpdates('all');
  if (!res || !res.ok) {
    err.textContent = (res && res.error) || 'The update could not be started.';
    err.classList.add('show');
  }
  renderUpdates(await window.gateway.getUpdates());
});
// Show the update notice (and the outcome of an update that restarted this
// app) without the user having to look for it.
window.gateway
  .getUpdates()
  .then(renderUpdates)
  .catch(() => {});
