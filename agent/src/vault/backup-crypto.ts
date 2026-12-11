/**
 * Encryption at rest for everything in <vault>\03_Backups (rolling workbook
 * backups, damaged-workbook copies, pre-migration rollback archives).
 *
 * AES-256-GCM, one random 256-bit key per Gateway. The key is NEVER stored in
 * the vault: it lives in the Gateway's state folder (%ProgramData%\DPDP
 * Gateway\state — SYSTEM, Administrators and the Gateway service only; the
 * installer sets that ACL), and on Windows it is additionally wrapped with
 * DPAPI in LocalMachine scope, so a copy of the state folder is useless on any
 * other computer. LocalMachine (not the service-only CurrentUser scope the
 * device credential uses) is deliberate: the elevated `vault-cli migrate`
 * (an administrator) must be able to encrypt/decrypt the rollback archive; the
 * folder ACL is what keeps ordinary Windows users out.
 *
 * File format:  "DPDPBAK1" | keyId (8 bytes) | iv (12) | tag (16) | ciphertext
 * The header is the GCM additional data, so a tampered header fails to decrypt.
 * Losing the key makes old backups unreadable (they are then skipped); the
 * live workbook is unaffected and the next save writes a backup under the new
 * key.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runPowerShellReal, type PowerShellRunner } from '../dpapi';

const MAGIC = Buffer.from('DPDPBAK1', 'ascii');
const HEADER = MAGIC.length + 8;
export const ENCRYPTED_SUFFIX = '.enc';
export const BACKUP_KEY_FILE = 'vault-backup-key.json';

export interface BackupKey {
  id: Buffer; // 8 bytes, derived from the key (not secret)
  key: Buffer; // 32 bytes
}

let active: BackupKey | null = null;

function keyIdOf(key: Buffer): Buffer {
  return createHash('sha256').update('dpdp-backup-key-id').update(key).digest().subarray(0, 8);
}

export function backupKeyFrom(key: Buffer): BackupKey {
  if (key.length !== 32) throw new Error('VAULT_BACKUP_KEY_INVALID');
  return { id: keyIdOf(key), key };
}

/** Sets the process-wide backup key (the agent at startup; vault-cli; tests). */
export function setBackupKey(key: BackupKey | null): void {
  active = key;
}

export function backupKeyAvailable(): boolean {
  return active !== null;
}

function requireKey(): BackupKey {
  if (!active) throw new Error('VAULT_BACKUP_KEY_UNAVAILABLE');
  return active;
}

export function encryptBackup(plain: Buffer): Buffer {
  const k = requireKey();
  const header = Buffer.concat([MAGIC, k.id]);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', k.key, iv);
  cipher.setAAD(header);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([header, iv, cipher.getAuthTag(), body]);
}

export function isEncryptedBackup(bytes: Buffer): boolean {
  return bytes.length >= HEADER + 28 && bytes.subarray(0, MAGIC.length).equals(MAGIC);
}

/** Throws VAULT_BACKUP_KEY_MISMATCH (made under another key) or
 *  VAULT_BACKUP_CORRUPT (tampered / truncated). */
export function decryptBackup(bytes: Buffer): Buffer {
  const k = requireKey();
  if (!isEncryptedBackup(bytes)) throw new Error('VAULT_BACKUP_CORRUPT');
  const header = bytes.subarray(0, HEADER);
  if (!header.subarray(MAGIC.length).equals(k.id)) throw new Error('VAULT_BACKUP_KEY_MISMATCH');
  const iv = bytes.subarray(HEADER, HEADER + 12);
  const tag = bytes.subarray(HEADER + 12, HEADER + 28);
  try {
    const decipher = createDecipheriv('aes-256-gcm', k.key, iv);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(bytes.subarray(HEADER + 28)), decipher.final()]);
  } catch {
    throw new Error('VAULT_BACKUP_CORRUPT');
  }
}

// --- key storage (state folder, never the vault) ------------------------------------

const PROTECT_MACHINE = `# dpapi:protect-machine
Add-Type -AssemblyName System.Security
$b = [System.Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$p = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine)
[System.Convert]::ToBase64String($p)
`;

const UNPROTECT_MACHINE = `# dpapi:unprotect-machine
Add-Type -AssemblyName System.Security
$b = [System.Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine)
[System.Convert]::ToBase64String($p)
`;

interface KeyFile {
  format: 'dpdp-vault-backup-key';
  version: 1;
  keyId: string;
  protection: 'dpapi-local-machine' | 'none';
  data: string; // base64 (DPAPI blob, or the raw key off Windows)
  createdAt: string;
}

const B64 = /^[A-Za-z0-9+/]+=*$/;

/**
 * Loads the backup key from `stateDir`, creating it on first use (unless
 * `create: false`). Throws
 * VAULT_BACKUP_KEY_UNAVAILABLE when an existing key cannot be read (it is
 * never silently replaced: that would orphan every existing backup).
 */
export function loadOrCreateBackupKey(
  stateDir: string,
  options: {
    platform?: NodeJS.Platform;
    run?: PowerShellRunner;
    now?: Date;
    create?: boolean;
  } = {},
): BackupKey {
  const platform = options.platform ?? process.platform;
  const run = options.run ?? runPowerShellReal;
  const file = path.join(stateDir, BACKUP_KEY_FILE);
  if (existsSync(file)) {
    try {
      const k = JSON.parse(readFileSync(file, 'utf8')) as KeyFile;
      if (k.format !== 'dpdp-vault-backup-key' || !B64.test(k.data)) throw new Error('bad');
      let raw: Buffer;
      if (k.protection === 'dpapi-local-machine') {
        const r = run(UNPROTECT_MACHINE, k.data);
        if (!r.ok || !B64.test(r.stdout.trim())) throw new Error('dpapi');
        raw = Buffer.from(r.stdout.trim(), 'base64');
      } else {
        raw = Buffer.from(k.data, 'base64');
      }
      const key = backupKeyFrom(raw);
      if (key.id.toString('hex') !== k.keyId) throw new Error('id');
      return key;
    } catch {
      throw new Error('VAULT_BACKUP_KEY_UNAVAILABLE');
    }
  }
  if (options.create === false) throw new Error('VAULT_BACKUP_KEY_UNAVAILABLE');
  const raw = randomBytes(32);
  let protection: KeyFile['protection'] = 'none';
  let data = raw.toString('base64');
  if (platform === 'win32') {
    const r = run(PROTECT_MACHINE, data);
    if (!r.ok || !B64.test(r.stdout.trim())) throw new Error('VAULT_BACKUP_KEY_UNAVAILABLE');
    protection = 'dpapi-local-machine';
    data = r.stdout.trim();
  }
  const key = backupKeyFrom(raw);
  const body: KeyFile = {
    format: 'dpdp-vault-backup-key',
    version: 1,
    keyId: key.id.toString('hex'),
    protection,
    data,
    createdAt: (options.now ?? new Date()).toISOString(),
  };
  mkdirSync(stateDir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(body, null, 2), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
  if (platform !== 'win32') chmodSync(file, 0o600);
  return key;
}
