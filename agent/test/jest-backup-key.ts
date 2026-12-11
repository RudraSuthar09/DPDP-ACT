// Jest only: every test process gets a random vault backup key in memory
// (the Gateway loads its real one from the state folder at startup).
import { randomBytes } from 'node:crypto';
import { backupKeyFrom, setBackupKey } from '../src/vault/backup-crypto';

setBackupKey(backupKeyFrom(randomBytes(32)));
