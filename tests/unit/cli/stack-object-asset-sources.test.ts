import { describe, it, expect } from 'vite-plus/test';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { LockManager } from '../../../src/state/lock-manager.js';
import {
  deploymentEventsIndexKey,
  deploymentEventsKey,
} from '../../../src/state/deployment-events-store.js';
import { STACK_OBJECT_ASSET_SOURCES } from '../../../src/cli/commands/state-file-keys.js';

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

describe('every object cdkd keeps under a stack is classified for gc', () => {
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
