import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { LockManager } from '../../../src/state/lock-manager.js';
import {
  deploymentEventsIndexKey,
  deploymentEventsKey,
} from '../../../src/state/deployment-events-store.js';
import { STACK_OBJECT_ASSET_SOURCES } from '../../../src/cli/commands/state-file-keys.js';
import { STACK_INSTANCE_SIBLING_FILE } from '../../../src/state/stack-instance-id.js';

// Key builders whose objects live outside a stack's own prefix.
const NOT_STACK_SCOPED = new Set(['refactorMarkerKey', 'registryMarkerKey']);

type KeyBuilder = (stack: string, region: string) => string;

function keyBuildersOf(proto: object, instance: object): [string, KeyBuilder][] {
  return Object.getOwnPropertyNames(proto)
    .filter((n) => /Key$/.test(n) && !NOT_STACK_SCOPED.has(n))
    .map((n) => [n, (s, r) => (instance as Record<string, KeyBuilder>)[n]!(s, r)]);
}

const config = { bucket: 'b', prefix: 'cdkd' } as never;
const builders: [string, KeyBuilder][] = [
  ...keyBuildersOf(S3StateBackend.prototype, new S3StateBackend({} as never, config)),
  ...keyBuildersOf(LockManager.prototype, new LockManager({} as never, config)),
  ['deploymentEventsKey', (s, r) => deploymentEventsKey('cdkd', s, r, 'run')],
  ['deploymentEventsIndexKey', (s, r) => deploymentEventsIndexKey('cdkd', s, r)],
];

function classifiedAs(key: string): string | undefined {
  const file = key.replace(/^cdkd\/Stk\/(us-east-1\/)?/, '');
  if (file === key) return undefined;
  return Object.keys(STACK_OBJECT_ASSET_SOURCES).find((name) =>
    name.endsWith('/') ? file.startsWith(name) : file === name
  );
}

function srcFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? srcFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []
  );
}

// A key built under a stack's prefix by any function, named or not: `${stackName}/[${region}/]<file>`.
const STACK_PATH_RE = /\$\{stackName\}\/(?:\$\{region\}\/)?(\$\{STACK_INSTANCE_SIBLING_FILE\}|[a-z][a-z0-9-]*(?:\.jsonl?|\/))/g;

function stackObjectNamesInSource(): Set<string> {
  const names = new Set<string>();
  for (const file of srcFiles(join(__dirname, '../../../src'))) {
    for (const m of readFileSync(file, 'utf8').matchAll(STACK_PATH_RE)) {
      names.add(m[1] === '${STACK_INSTANCE_SIBLING_FILE}' ? STACK_INSTANCE_SIBLING_FILE : m[1]!);
    }
  }
  return names;
}

describe('every object cdkd keeps under a stack is classified for gc', () => {
  const inSource = [...stackObjectNamesInSource()];

  it('finds the per-stack objects src builds', () => {
    expect(inSource.length).toBeGreaterThanOrEqual(7);
    expect(inSource).toContain('rollback-journal.json');
  });

  it.each(inSource)('src builds %s', (name) => {
    expect(classifiedAs(`cdkd/Stk/us-east-1/${name}`)).toBeDefined();
  });

  it('enumerates the key builders', () => {
    expect(builders.length).toBeGreaterThanOrEqual(10);
  });

  it.each(builders)('%s', (_name, build) => {
    expect(classifiedAs(build('Stk', 'us-east-1'))).toBeDefined();
  });

  it('reads the rollback journal, which a later cdkd rollback replays', () => {
    expect(STACK_OBJECT_ASSET_SOURCES['rollback-journal.json']).toBe(true);
    expect(STACK_OBJECT_ASSET_SOURCES['state.json']).toBe(true);
  });
});
