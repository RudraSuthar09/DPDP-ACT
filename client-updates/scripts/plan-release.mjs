#!/usr/bin/env node
// Decides what a client release builds (used by client-release.yml).
//
//   node plan-release.mjs --previous <published manifest.json | none> [--github-output <file>]
//
// For each client component: build it when its version (package.json) is
// HIGHER than the published one, otherwise carry the published entry over
// unchanged. Components are released independently: a Gateway release never
// forces a desktop release. If a carried component's code changed since the
// published release, that is reported as a WARNING (its users keep the
// published version until its own version is raised). A version that went
// backwards fails; nothing to build fails.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify } from './classify-changes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function cmp(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

export function planRelease({ previous, versions, changed }) {
  const plan = {};
  const errors = [];
  const warnings = [];
  for (const c of ['gateway', 'desktop']) {
    const published = previous && previous.components[c] ? previous.components[c].version : null;
    const v = versions[c];
    if (!published || cmp(v, published) > 0) plan[c] = 'build';
    else if (cmp(v, published) === 0) {
      if (changed && changed[c])
        warnings.push(
          `${c} code changed since the last release but its version is still ${v}: the published ${v} is kept. Raise its version to release the change.`,
        );
      plan[c] = 'carry';
    } else {
      errors.push(`${c} version ${v} is lower than the published ${published}.`);
    }
  }
  if (!errors.length && !Object.values(plan).includes('build'))
    errors.push('Nothing to release: no component version was raised.');
  return { plan, errors, warnings };
}

function readVersions() {
  const j = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')).version;
  return { gateway: j('agent/package.json'), desktop: j('desktop/package.json') };
}

function main() {
  const a = {};
  for (let i = 2; i < process.argv.length; i += 2)
    a[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
  let previous = null;
  if (a.previous && a.previous !== 'none' && fs.existsSync(a.previous)) {
    const env = JSON.parse(fs.readFileSync(a.previous, 'utf8'));
    previous = JSON.parse(Buffer.from(env.payload, 'base64').toString('utf8'));
  }
  let changed = null;
  if (previous && previous.sourceCommit) {
    const files = execFileSync('git', ['diff', '--name-only', `${previous.sourceCommit}...HEAD`], {
      cwd: ROOT,
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean);
    changed = classify(files).components;
  }
  const versions = readVersions();
  const { plan, errors, warnings } = planRelease({ previous, versions, changed });
  console.log(
    JSON.stringify(
      {
        versions,
        previous: previous && { sequence: previous.sequence, release: previous.release },
        changed,
        plan,
      },
      null,
      2,
    ),
  );
  for (const w of warnings) console.log(`::warning::${w}`);
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exit(1);
  }
  if (a['github-output']) {
    fs.appendFileSync(
      a['github-output'],
      `gateway=${plan.gateway}\ndesktop=${plan.desktop}\ngateway_version=${versions.gateway}\ndesktop_version=${versions.desktop}\n`,
    );
  }
}

if (process.argv[1] && process.argv[1].endsWith('plan-release.mjs')) main();
