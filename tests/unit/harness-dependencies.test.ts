import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const HARNESS_ENTRIES = ['src/cli/agent.ts', 'src/server/agent.ts', 'src/harness/composition.ts', 'src/harness/core/tool-registry.ts'];

/** Resolve the TS import graph from the independent harness entries. */
function importGraph(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = entries.map(entry => resolve(root, entry));
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    const specifiers = [...source.matchAll(/(?:from\s+|import\s*\(\s*|require\(\s*)['"]([^'"]+)['"]/g)].map(match => match[1]!);
    for (const specifier of specifiers) {
      if (!specifier.startsWith('.')) continue;
      const base = resolve(dirname(file), specifier).replace(/\.js$/, '');
      for (const candidate of [`${base}.ts`, join(base, 'index.ts')]) if (existsSync(candidate)) queue.push(candidate);
    }
  }
  return seen;
}

describe('independent harness import boundary', () => {
  const graph = importGraph(HARNESS_ENTRIES);

  it('resolves a non-trivial import graph containing the registry and provider adapter', () => {
    const relativeGraph = new Set([...graph].map(file => relative(root, file)));
    expect(relativeGraph.has(join('src', 'harness', 'core', 'tool-registry.ts'))).toBe(true);
    expect(relativeGraph.has(join('src', 'providers', 'canonical.ts'))).toBe(true);
    expect(relativeGraph.has(join('src', 'harness', 'providers', 'compatible.ts'))).toBe(true);
  });

  it('imports no Minecraft, game runtime, bridge, executor or OS-control module', () => {
    const forbidden = [
      /^src\/bridge\//, /^src\/execution\//, /^src\/motor\//, /^src\/skills\//, /^src\/agent\//,
      /^src\/autonomous\//, /^src\/persistence\//, /^src\/cli\/(?!agent\.ts)[^/]+\.ts$/, /^src\/server\/(?!agent\.ts)[^/]+\.ts$/,
      /^src\/contracts\//, /^src\/control\//, /^src\/config\//, /^src\/fixtures\//,
    ];
    const offenders = [...graph].map(file => relative(root, file)).filter(path => forbidden.some(pattern => pattern.test(path)));
    expect(offenders).toEqual([]);
  });

  it('imports no shell, OS input, child-process or raw network module from core/registry/server code', () => {
    const disallowed = new Set(['node:child_process', 'node:worker_threads', 'node:net', 'node:http', 'node:https', 'node:dgram', 'node:tls', 'node:os']);
    const offenders: string[] = [];
    for (const file of graph) {
      const path = relative(root, file);
      // The control server intentionally owns its loopback HTTP listener; nothing else may.
      if (path === join('src', 'server', 'agent.ts')) continue;
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/from\s+['"]([^'"]+)['"]/g)) if (disallowed.has(match[1]!)) offenders.push(`${path} -> ${match[1]}`);
    }
    expect(offenders).toEqual([]);
  });

  it('loads the built entry with a module-load sentinel and records no game module', () => {
    const buildRequired = existsSync(join(root, 'dist', 'cli', 'agent.js'));
    expect(buildRequired, 'npm run build must run before this test').toBe(true);
    const script = `
      import { registerHooks } from 'node:module';
      const loaded = [];
      registerHooks({
        resolve(specifier, context, nextResolve) {
          const resolved = nextResolve(specifier, context);
          loaded.push(resolved.url);
          return resolved;
        },
      });
      await import(${JSON.stringify(join(root, 'dist', 'harness', 'composition.js'))});
      await import(${JSON.stringify(join(root, 'dist', 'server', 'agent.js'))});
      await import(${JSON.stringify(join(root, 'dist', 'harness', 'providers', 'compatible.js'))});
      await import(${JSON.stringify(join(root, 'dist', 'harness', 'core', 'tool-registry.js'))});
      process.stdout.write(JSON.stringify(loaded.filter(url => url.startsWith('file:'))));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const files = (JSON.parse(result.stdout) as string[]).map(url => relative(root, new URL(url).pathname));
    expect(files.length).toBeGreaterThan(3);
    const gameModules = files.filter(path => /(bridge|execution|motor|skills|persistence|agent\/|contracts|control|autonomous)\//.test(path));
    expect(gameModules).toEqual([]);
  });
});
