import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';

const root = new URL('../', import.meta.url).pathname;
const manifest = JSON.parse(readFileSync(join(root, 'docs/research/26.3-evidence-manifest.json'), 'utf8'));
const recheck = JSON.parse(readFileSync(join(root, 'docs/research/26.3-evidence-recheck-2026-11-24.json'), 'utf8'));
const byPath = new Map(manifest.samples.map(entry => [entry.path, entry]));
for (const result of recheck.results ?? []) {
  if (byPath.has(result.path) || !result.expected) continue;
  if (typeof result.commit !== 'string' || typeof result.source !== 'string' || typeof result.source_version !== 'string') throw new Error(`incomplete-recheck-provenance:${result.path}`);
  byPath.set(result.path, { source: result.source, source_version: result.source_version, branch_kind: result.branch_kind ?? 'unknown', commit: result.commit, path: result.path, sha256: result.expected, immutable_url: result.immutable_url });
}
const entries = [...byPath.values()];
const outRoot = join(root, 'docs/knowledge/mcmeta-26.3-subset');
const commits = new Set(['538b2b167248c648b2198f2c0d56eced10dfc0cf', 'd96c75fec200c4580dd75e033a76341521165461', '2240df2376509bfaf12becbb36e156e29f8ecb4d']);
mkdirSync(outRoot, { recursive: true });
for (const entry of entries) {
  if (!commits.has(entry.commit) || entry.source !== 'misode/mcmeta') throw new Error(`unexpected-entry:${entry.path}`);
  const url = `https://raw.githubusercontent.com/misode/mcmeta/${entry.commit}/${entry.path}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`fetch:${entry.path}:${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (sha !== entry.sha256) throw new Error(`sha256:${entry.path}:expected=${entry.sha256}:actual=${sha}`);
  const destination = join(outRoot, entry.path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, bytes);
}
writeFileSync(join(outRoot, 'FETCH-MANIFEST.json'), JSON.stringify({ source: 'misode/mcmeta', sourceVersion: '26.3', commits: [...commits], entries: entries.map(({ path, sha256, immutable_url, commit, branch_kind }) => ({ path, sha256, immutable_url, commit, branch_kind })) }, null, 2) + '\n');
console.log(JSON.stringify({ status: 'fetched-and-verified', files: entries.length, commits: [...commits], root: outRoot }));
