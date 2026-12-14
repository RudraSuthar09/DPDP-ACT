# DPDP client software updates

One update manager for the DPDP software installed on customers' computers:

| Component                 | What it is                                                                        | Installed by                                               | Update package                                              |
| ------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------- |
| `desktop` — DPDP Platform | thin Electron window on `https://app.hhgoa.work` (`desktop/`)                     | `installer/DPDP-Setup.iss` → `DPDP-Setup.exe`              | `DPDP-Platform-Update-<v>.exe` (same AppId, no Gateway)     |
| `gateway` — DPDP Gateway  | Windows service (`agent/`) + Gateway Setup app (`gateway-app/`) + service scripts | `gateway-installer/setup.iss` → `DPDPGatewaySetup-<v>.exe` | `DPDPGatewaySetup-<v>.exe` (the normal installer, in place) |

Everything else — frontend, API, worker, PostgreSQL — runs on AWS and is
deployed by `.github/workflows/ci.yml` on every push to `main`. That pipeline
is unchanged and never produces a client update.

## How an update works

1. The app (Settings → Software updates in DPDP Platform, or Gateway Setup →
   Software updates) downloads `client-releases/stable/manifest.json`: a
   signed envelope (RSA-3072, PKCS#1 v1.5, SHA-256). It is verified against
   `release-public-key.json`, which ships inside the app. Manifests with a lower
   `sequence` than one already accepted (replay) or past `expiresAt` are
   refused.
2. It compares each component's `version` with the version Windows has
   registered for that product (the Inno Setup uninstall entry). Only installed
   components whose version is higher are offered: no downgrades, and nothing
   new is installed (a SaaS-only machine never receives the Gateway). Each app
   updates **only itself**: Gateway Setup offers the Gateway, DPDP Platform
   offers the Platform app. The two are released and installed independently.
3. **Download installer** (fallback) or **Install latest version**:
   - A fresh check runs first, then the component's installer is downloaded
     over HTTPS to the user's **Downloads** folder (`<name>-<version>.exe`).
     Size and SHA-256 are checked as it streams into a `.partial` file, which
     is renamed only once it matches the signed manifest. A matching file
     already in Downloads is reused; anything else is never opened.
   - A download that stalls for 60 s is aborted and reported.
   - **Install latest version** then opens that verified installer exactly as
     a double-click would (`shell.openPath`): Windows shows its normal
     permission prompt and the normal setup wizard. The app closes itself so
     the installer can replace its files.
4. The installer does the rest, as on a first install: it stops the Gateway
   service, upgrades the program folder in place, and restarts the service. If
   setup is cancelled or fails, its own `DeinitializeSetup` restores the
   service's automatic start and starts it again.

There is no silent install, no custom elevated script and no local HTTP
endpoint. The renderer reaches the update manager only through IPC calls
restricted to the app's own trusted page. Versions up to Gateway 0.2.7 /
Platform 1.2.5 shipped a silent applier (`dpdp-update.ps1`); upgrading removes
it (`[InstallDelete]` in both `.iss` files).

Ordinary frontend and backend changes never need a client update: the
Platform app is a window on `https://app.hhgoa.work`, so a push to `main`
reaches every customer through `ci.yml`.

**What is never touched** by an update is everything outside the program
folders:

- the Gateway's `%ProgramData%\DPDP Gateway` (device credential, DPAPI
  secrets, vault backup key, `config.json` with the vault location, pending
  enrollments, folder approvals and erasures)
- the vault itself (workbooks, documents, backups, permissions)
- the desktop app's profile `%APPDATA%\@dpdp\desktop` (sign-in token, local
  settings)

Sessions, MFA, licence activation and pairing live on the server or in those
places, so nobody signs in, re-enrols or pairs again because of an update.
Undelivered submissions wait in the central encrypted queue, which only
deletes a value after the Gateway confirms it was written. Before stopping,
the Gateway service lets an in-flight vault write finish.

## One-time keys and AWS setup (before the first release)

1. **Signing key** (once; on a trusted machine, not in the repository):
   ```powershell
   node client-updates\scripts\release-tool.mjs keygen --purpose production --private-out <safe place>\dpdp-release-signing.pem --public-out client-updates\release-public-key.json
   ```
   Commit `release-public-key.json`. Store the PEM as the secret
   `CLIENT_RELEASE_SIGNING_KEY` in a GitHub **environment** named
   `client-release` that has **required reviewers**. Keep an offline backup:
   losing the key means shipping new installers by hand once.
2. **Bucket**:
   - Set `enable_client_releases = true` in
     `deploy/single-server/terraform/terraform.tfvars`, then `terraform plan`
     and `terraform apply` (creates one S3 bucket; see `releases.tf`). The
     Terraform user needs `deploy/single-server/iam/client-releases-bucket-terraform-policy.json`.
   - The bucket name must equal `release-config.json`'s `baseUrl` and
     `client-release.yml`'s `RELEASE_BUCKET`.
3. **Publisher credentials**:
   - Attach `deploy/single-server/iam/client-release-publisher-policy.json`
     to the IAM user behind the existing `AWS_ACCESS_KEY_ID` secret, **or**
     create a separate user.
   - For a separate user, store its keys as `CLIENT_RELEASE_AWS_ACCESS_KEY_ID`
     / `CLIENT_RELEASE_AWS_SECRET_ACCESS_KEY` in the `client-release`
     environment.
4. **Code signing** (production prerequisite): buy a Windows code-signing
   certificate and store it as `WINDOWS_CODESIGN_PFX_BASE64` /
   `WINDOWS_CODESIGN_PFX_PASSWORD`. Without it, updates are still
   authenticated by the signed manifest and SHA-256. However, Windows
   SmartScreen and antivirus treat unsigned installers as untrusted, and the
   installers are not Authenticode-verified.

## Publishing a release

Frontend/backend only: just push to `main`. No client release is needed.

1. Raise the version of the component whose code changed (usually only the
   Gateway; release the Platform app only when `desktop/` itself changed):
   - Gateway: `agent/package.json`, `agent/src/version.ts` and
     `gateway-app/package.json` (all the same).
   - Platform app: `desktop/package.json` and the default `MyAppVersion` in
     `installer/DPDP-Setup.iss`.

   `packaging.test.js` checks that these versions agree.

2. Merge to `main` as usual. The cloud deploys as it does today; clients
   are not affected.
3. Run **Actions → Client release → Run workflow**. Enter the release
   version and notes, and keep `dry_run` ticked. A reviewer approves the
   `client-release` environment.
4. Download the `client-release-<v>` artifact, install it on a test PC, and
   check it.
5. Run the workflow again with `dry_run` unticked. It uploads the packages
   (published versions are immutable), verifies them from the public URL,
   and publishes the manifest **last**.

The workflow:

- builds and uploads only the components whose version went up, and carries
  the others over unchanged from the published manifest (a Gateway-only
  release does not build, upload or offer the Platform app);
- warns when a component's code changed but its version did not, and carries
  that component (`scripts/plan-release.mjs` and
  `scripts/classify-changes.mjs`).

## Testing locally (no installation is touched)

```powershell
node --test client-updates\update-core.test.js client-updates\packaging.test.js client-updates\scripts\release-scripts.test.mjs
```

A build made with a **test** key (`"purpose": "test"`) warns while it is
staged. It accepts only test-signed manifests. The variable
`DPDP_UPDATE_TEST_BASE_URL` (http://127.0.0.1 allowed) points it at a local
release server; production builds ignore that variable.
