#!/usr/bin/env node
// Which locally installed components a set of changed files affects.
//
//   node classify-changes.mjs --base <git ref> [--head <git ref>]
//   -> prints JSON { components: { desktop: bool, gateway: bool }, cloud: bool, files: {...} }
//
// Cloud-only paths (backend/, frontend/, deploy/, docker files) are delivered
// by the existing AWS deployment on every push to main and never produce a
// client update. The client-release workflow uses this to build only the
// components that changed, and to refuse a release where a component's code
// changed but its version was not raised.

import { execFileSync } from 'node:child_process';

/** Ordered rules: first match wins. */
export const RULES = [
  { re: /^client-updates\//, affects: ['desktop', 'gateway'] }, // the shared update manager ships in both
  { re: /^desktop\//, affects: ['desktop'] },
  { re: /^installer\/(DPDP-Setup\.iss|verify-gateway-service\.ps1)$/, affects: ['desktop'] },
  { re: /^agent\//, affects: ['gateway'] },
  { re: /^gateway-app\//, affects: ['gateway'] },
  { re: /^gateway-installer\/(service|scripts)\//, affects: ['gateway'] },
  { re: /^gateway-installer\/setup\.iss$/, affects: ['gateway'] },
  // The agent bundles @dpdp/shared (vault/gateway contracts); the cloud uses it too.
  { re: /^shared\//, affects: ['gateway'], cloud: true },
  { re: /^pnpm-lock\.yaml$/, affects: ['desktop', 'gateway'], cloud: true },
  { re: /^(backend|frontend|deploy|sdk)\//, affects: [], cloud: true },
  {
    re: /^(docker-compose[^/]*\.yml|\.dockerignore|\.env\.production\.example)$/,
    affects: [],
    cloud: true,
  },
];

/** Paths that never ship anywhere (tests, docs) still count for nothing. */
const IGNORED = [
  /\.(spec|test)\.[cm]?[jt]sx?$/,
  /(^|\/)__fixtures__\//,
  /(^|\/)tests?\//,
  /\.md$/,
  /^docs\//,
  /^\.github\//,
];

export function classify(files) {
  const out = {
    components: { desktop: false, gateway: false },
    cloud: false,
    files: { desktop: [], gateway: [], cloud: [], other: [] },
  };
  for (const f of files) {
    if (IGNORED.some((re) => re.test(f))) continue;
    const rule = RULES.find((r) => r.re.test(f));
    if (!rule) {
      out.files.other.push(f);
      continue;
    }
    for (const c of rule.affects) {
      out.components[c] = true;
      out.files[c].push(f);
    }
    if (rule.cloud) {
      out.cloud = true;
      out.files.cloud.push(f);
    }
  }
  return out;
}

function main() {
  const args = Object.fromEntries(
    process.argv
      .slice(2)
      .reduce(
        (acc, v, i, all) => (i % 2 === 0 ? [...acc, [v.replace(/^--/, ''), all[i + 1]]] : acc),
        [],
      ),
  );
  if (!args.base) {
    console.error('usage: classify-changes.mjs --base <ref> [--head <ref>]');
    process.exit(2);
  }
  const files = execFileSync(
    'git',
    ['diff', '--name-only', `${args.base}...${args.head || 'HEAD'}`],
    { encoding: 'utf8' },
  )
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  process.stdout.write(`${JSON.stringify(classify(files), null, 2)}\n`);
}

if (process.argv[1] && process.argv[1].endsWith('classify-changes.mjs')) main();
