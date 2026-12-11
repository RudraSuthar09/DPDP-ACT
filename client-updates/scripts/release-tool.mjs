#!/usr/bin/env node
// DPDP client release tool (Node 22, no dependencies). Used by the release
// workflow (.github/workflows/client-release.yml) and for local test releases.
//
//   keygen   --private-out <file> --public-out <file> --purpose test|production [--key-id <id>]
//            Creates an RSA-3072 signing key pair. The PRIVATE key is written
//            with owner-only permissions where the OS supports it, and must be
//            stored only as the GitHub environment secret
//            CLIENT_RELEASE_SIGNING_KEY. Never commit it.
//   describe --component gateway|desktop --file <exe> --version <v> --min <v>
//            [--notes-file <f>] [--rollback safe|unsafe] [--requires dep=ver,...]
//            Prints one component entry (size + SHA-256 computed from the file).
//   manifest --previous <signed manifest or "none"> --components <dir of *.json entries>
//            --release <v> --notes-file <f> --source-commit <sha> --channel <c>
//            [--valid-days 365] --out <payload.json>
//            Builds the payload: sequence = previous + 1; components not given
//            are carried over from the previous manifest unchanged.
//   sign     --key <private pem> --key-id <id> --payload <payload.json> --out <manifest.json>
//   verify   --public <release-public-key.json> --manifest <manifest.json>
'use strict';

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function args() {
  const out = { _: process.argv[2] };
  for (let i = 3; i < process.argv.length; i += 2) {
    const k = process.argv[i];
    if (!k.startsWith('--')) throw new Error(`Unexpected argument ${k}`);
    out[k.slice(2)] = process.argv[i + 1];
  }
  return out;
}

function need(a, k) {
  if (a[k] === undefined || a[k] === '') throw new Error(`--${k} is required`);
  return a[k];
}

const VERSION_RE = /^\d+\.\d+\.\d+$/;

function cmpVersion(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

function keygen(a) {
  const purpose = need(a, 'purpose');
  if (purpose !== 'test' && purpose !== 'production')
    throw new Error('--purpose must be test or production');
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  const jwk = publicKey.export({ format: 'jwk' });
  const keyId =
    a['key-id'] ||
    `dpdp-${purpose}-${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(3).toString('hex')}`;
  const pub = { kty: 'RSA', n: jwk.n, e: jwk.e, keyId, purpose, algorithm: 'RS256' };
  fs.writeFileSync(need(a, 'private-out'), privateKey.export({ format: 'pem', type: 'pkcs8' }), {
    mode: 0o600,
    flag: 'wx',
  });
  fs.writeFileSync(need(a, 'public-out'), `${JSON.stringify(pub, null, 2)}\n`);
  console.log(`keyId: ${keyId} (${purpose})`);
}

function describe(a) {
  const component = need(a, 'component');
  const version = need(a, 'version');
  const min = need(a, 'min');
  if (!VERSION_RE.test(version) || !VERSION_RE.test(min)) throw new Error('bad version');
  const file = need(a, 'file');
  const bytes = fs.readFileSync(file);
  const entry = {
    version,
    minimumVersion: min,
    releasedAt: new Date().toISOString(),
    notes: a['notes-file'] ? fs.readFileSync(a['notes-file'], 'utf8').trim() : '',
    rollback: a.rollback || 'safe',
    package: {
      file: `packages/${component}/${version}/${path.basename(file)}`,
      size: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    },
  };
  if (a.requires) {
    entry.requires = Object.fromEntries(a.requires.split(',').map((p) => p.split('=')));
  }
  process.stdout.write(`${JSON.stringify({ component, entry }, null, 2)}\n`);
}

function decodeEnvelope(text) {
  const env = JSON.parse(text);
  return JSON.parse(Buffer.from(env.payload, 'base64').toString('utf8'));
}

function manifest(a) {
  const prevArg = need(a, 'previous');
  const prev = prevArg === 'none' ? null : decodeEnvelope(fs.readFileSync(prevArg, 'utf8'));
  const components = prev ? { ...prev.components } : {};
  const dir = need(a, 'components');
  for (const f of fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .sort()) {
    const { component, entry } = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const old = components[component];
    // Never re-publish a version, never go backwards.
    if (old && cmpVersion(entry.version, old.version) <= 0) {
      throw new Error(
        `${component} ${entry.version} is not newer than the published ${old.version}`,
      );
    }
    components[component] = entry;
  }
  const release = need(a, 'release');
  if (!VERSION_RE.test(release)) throw new Error('bad --release');
  if (prev && cmpVersion(release, prev.release) <= 0)
    throw new Error(`release ${release} is not newer than ${prev.release}`);
  const publishedAt = new Date();
  const days = Number(a['valid-days'] || 365);
  const payload = {
    schema: 1,
    product: 'dpdp-client',
    channel: need(a, 'channel'),
    sequence: (prev ? prev.sequence : 0) + 1,
    release,
    publishedAt: publishedAt.toISOString(),
    expiresAt: new Date(publishedAt.getTime() + days * 86400000).toISOString(),
    sourceCommit: need(a, 'source-commit'),
    notes: fs.readFileSync(need(a, 'notes-file'), 'utf8').trim(),
    components,
  };
  fs.writeFileSync(need(a, 'out'), `${JSON.stringify(payload, null, 2)}\n`);
  console.log(
    `manifest sequence ${payload.sequence}, release ${release}: ${Object.entries(components)
      .map(([k, v]) => `${k} ${v.version}`)
      .join(', ')}`,
  );
}

function sign(a) {
  const payload = fs.readFileSync(need(a, 'payload'));
  JSON.parse(payload.toString('utf8'));
  const key = crypto.createPrivateKey(fs.readFileSync(need(a, 'key')));
  const signature = crypto.sign('sha256', payload, {
    key,
    padding: crypto.constants.RSA_PKCS1_PADDING,
  });
  const envelope = {
    format: 'dpdp-signed-manifest-1',
    algorithm: 'RS256',
    keyId: need(a, 'key-id'),
    payload: payload.toString('base64'),
    signature: signature.toString('base64'),
  };
  fs.writeFileSync(need(a, 'out'), `${JSON.stringify(envelope)}\n`);
}

function verify(a) {
  const pub = JSON.parse(fs.readFileSync(need(a, 'public'), 'utf8'));
  const env = JSON.parse(fs.readFileSync(need(a, 'manifest'), 'utf8'));
  const key = crypto.createPublicKey({ key: { kty: 'RSA', n: pub.n, e: pub.e }, format: 'jwk' });
  const ok =
    env.keyId === pub.keyId &&
    crypto.verify(
      'sha256',
      Buffer.from(env.payload, 'base64'),
      { key, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(env.signature, 'base64'),
    );
  if (!ok) {
    console.error('SIGNATURE INVALID');
    process.exit(1);
  }
  console.log('signature ok');
}

const a = args();
const commands = { keygen, describe, manifest, sign, verify };
if (!commands[a._]) {
  console.error('usage: release-tool.mjs keygen|describe|manifest|sign|verify ...');
  process.exit(2);
}
commands[a._](a);
