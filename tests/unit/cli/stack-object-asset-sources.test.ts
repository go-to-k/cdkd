import { describe, it, expect } from 'vite-plus/test';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { STACK_OBJECT_ASSET_SOURCES } from '../../../src/cli/commands/state-file-keys.js';

// Key builders whose objects live outside a stack's own prefix.
const NOT_STACK_SCOPED = new Set(['refactorMarkerKey', 'registryMarkerKey']);

describe('every object the state backend keeps under a stack is classified for gc', () => {
  const backend = new S3StateBackend({} as never, { bucket: 'b', prefix: 'cdkd' } as never);
  const builders = Object.getOwnPropertyNames(S3StateBackend.prototype).filter((n) =>
    /Key$/.test(n)
  );

  it('enumerates the key builders', () => {
    expect(builders.length).toBeGreaterThanOrEqual(9);
  });

  it.each(builders.filter((n) => !NOT_STACK_SCOPED.has(n)))('%s', (name) => {
    const key = (backend as unknown as Record<string, (s: string, r: string) => string>)[name]!(
      'Stk',
      'us-east-1'
    );
    const file = key.replace(/^cdkd\/Stk\/(us-east-1\/)?/, '');
    expect(file).not.toBe(key);
    expect(Object.keys(STACK_OBJECT_ASSET_SOURCES)).toContain(file);
  });

  it('reads the rollback journal, which a later cdkd rollback replays', () => {
    expect(STACK_OBJECT_ASSET_SOURCES['rollback-journal.json']).toBe(true);
    expect(STACK_OBJECT_ASSET_SOURCES['state.json']).toBe(true);
  });
});
