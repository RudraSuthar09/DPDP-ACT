#!/usr/bin/env node
// Gate before the manifest is published: every package the payload lists must
// already be downloadable from the PUBLIC release location with exactly the
// size and SHA-256 the manifest will promise. Exit 1 otherwise, and the
// workflow does not upload the manifest.
//
//   node verify-published.mjs --payload <payload.json> --base-url <https://.../client-releases/>

import crypto from 'node:crypto';
import fs from 'node:fs';

export async function verifyPublished(payload, baseUrl, fetchImpl = fetch) {
  const problems = [];
  for (const [name, c] of Object.entries(payload.components)) {
    const url = new URL(c.package.file, baseUrl).href;
    if (!url.startsWith(`${baseUrl}packages/`)) {
      problems.push(`${name}: package path escapes packages/`);
      continue;
    }
    try {
      const res = await fetchImpl(url, { redirect: 'error', cache: 'no-store' });
      if (!res.ok) {
        problems.push(`${name}: ${url} -> HTTP ${res.status}`);
        continue;
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      const sha = crypto.createHash('sha256').update(bytes).digest('hex');
      if (bytes.length !== c.package.size)
        problems.push(`${name}: size ${bytes.length} != ${c.package.size}`);
      else if (sha !== c.package.sha256) problems.push(`${name}: sha256 mismatch`);
    } catch (err) {
      problems.push(`${name}: ${url} -> ${err.message}`);
    }
  }
  return problems;
}

async function main() {
  const a = {};
  for (let i = 2; i < process.argv.length; i += 2)
    a[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
  const payload = JSON.parse(fs.readFileSync(a.payload, 'utf8'));
  const problems = await verifyPublished(payload, a['base-url']);
  if (problems.length) {
    console.error(
      `NOT publishing the manifest; artifacts unavailable or wrong:\n  ${problems.join('\n  ')}`,
    );
    process.exit(1);
  }
  console.log(`All ${Object.keys(payload.components).length} packages are available and match.`);
}

if (process.argv[1] && process.argv[1].endsWith('verify-published.mjs')) await main();
