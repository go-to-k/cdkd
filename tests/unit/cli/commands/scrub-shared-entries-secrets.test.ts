import { describe, it, expect, vi } from 'vite-plus/test';

// Mocked so that importing `scrub.ts` builds no real clients.
vi.mock('../../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn() };
  return { getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(),
  synthesisStatusMessage: () => 'synthesizing',
}));
vi.mock('../../../../src/cli/config-loader.js', () => ({
  resolveApp: () => 'node app.js',
  resolveStateBucketWithDefault: () => Promise.resolve('cdkd-state-bucket'),
}));
vi.mock('../../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(),
  setAwsClients: vi.fn(),
}));
vi.mock('../../../../src/utils/role-arn.js', () => ({ applyRoleArnIfSet: vi.fn() }));
vi.mock('../../../../src/state/s3-state-backend.js', () => ({ S3StateBackend: vi.fn() }));
vi.mock('../../../../src/state/lock-manager.js', () => ({ LockManager: vi.fn() }));
vi.mock('../../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(),
}));

import { SharedEntriesSecrets } from '../../../../src/cli/commands/scrub.js';

function ownKeys(o: object): Array<string | symbol> {
  return [...Object.getOwnPropertyNames(o), ...Object.getOwnPropertySymbols(o)];
}

describe('SharedEntriesSecrets — the scrub name loop view of the pass map (issue #2531)', () => {
  it('overrides every member of the RUNTIME Map.prototype except the ones that carry no entry', () => {
    const carriesNoEntry = new Set<string | symbol>([Symbol.toStringTag, 'constructor']);
    const inherited = ownKeys(Map.prototype).filter(
      (k) => !carriesNoEntry.has(k) && !Object.prototype.hasOwnProperty.call(SharedEntriesSecrets.prototype, k)
    );
    expect(inherited).toEqual([]);
    for (const k of ['get', 'set', 'has', 'delete', 'clear', 'keys', 'values', 'entries', 'forEach', 'size', Symbol.iterator]) {
      expect(ownKeys(Map.prototype)).toContain(k);
    }
  });

  it('stores nothing of its own: the inherited Map slots stay empty while the target carries every entry', () => {
    const target = new Map<string, string>();
    const view = new SharedEntriesSecrets(target);

    expect(view.set('plaintext-one', '{{resolve:ssm:/p/one}}')).toBe(view);
    view.set('plaintext-two', '{{resolve:ssm:/p/two}}');

    expect(target.get('plaintext-one')).toBe('{{resolve:ssm:/p/one}}');
    expect(target.size).toBe(2);
    expect(view.has('plaintext-one')).toBe(true);
    expect(view.has('plaintext-absent')).toBe(false);
    expect(view.get('plaintext-absent')).toBeUndefined();
    expect(Reflect.get(Map.prototype, 'size', view)).toBe(0);
    expect(Map.prototype.get.call(view, 'plaintext-one')).toBeUndefined();
    expect(Map.prototype.has.call(view, 'plaintext-one')).toBe(false);
    expect([...Map.prototype.keys.call(view)]).toEqual([]);
    expect(view.size).toBe(2);
    expect(view.get('plaintext-two')).toBe('{{resolve:ssm:/p/two}}');
    expect([...view.keys()]).toEqual(['plaintext-one', 'plaintext-two']);
  });

  it('getOrInsert and getOrInsertComputed insert into the target, never the view', () => {
    const target = new Map<string, string>([['plaintext-held', '{{resolve:ssm:/p/held}}']]);
    const view = new SharedEntriesSecrets(target);
    const compute = vi.fn(() => '{{resolve:ssm:/p/computed}}');

    expect(view.getOrInsert('plaintext-new', '{{resolve:ssm:/p/new}}')).toBe('{{resolve:ssm:/p/new}}');
    expect(view.getOrInsert('plaintext-held', '{{resolve:ssm:/p/other}}')).toBe('{{resolve:ssm:/p/held}}');
    expect(view.getOrInsertComputed('plaintext-computed', compute)).toBe('{{resolve:ssm:/p/computed}}');
    expect(view.getOrInsertComputed('plaintext-held', compute)).toBe('{{resolve:ssm:/p/held}}');

    expect(compute).toHaveBeenCalledTimes(1);
    expect(compute).toHaveBeenCalledWith('plaintext-computed');
    expect(Object.fromEntries(target)).toEqual({
      'plaintext-held': '{{resolve:ssm:/p/held}}',
      'plaintext-new': '{{resolve:ssm:/p/new}}',
      'plaintext-computed': '{{resolve:ssm:/p/computed}}',
    });
    expect(Reflect.get(Map.prototype, 'size', view)).toBe(0);
  });

  it('delete and clear reach the target and report the target answer', () => {
    const target = new Map<string, string>([
      ['plaintext-one', '{{resolve:ssm:/p/one}}'],
      ['plaintext-two', '{{resolve:ssm:/p/two}}'],
    ]);
    const view = new SharedEntriesSecrets(target);

    expect(view.delete('plaintext-one')).toBe(true);
    expect(target.has('plaintext-one')).toBe(false);
    expect(view.delete('plaintext-one')).toBe(false);
    expect(target.size).toBe(1);

    view.clear();
    expect(target.size).toBe(0);
    expect(view.size).toBe(0);
  });

  it('forEach hands the callback the VIEW as its map argument and honours thisArg', () => {
    const target = new Map<string, string>([['plaintext-one', '{{resolve:ssm:/p/one}}']]);
    const view = new SharedEntriesSecrets(target);
    const seen: Array<{ value: string; key: string; mapIsView: boolean; self: unknown }> = [];
    const thisArg = { tag: 'this' };

    view.forEach(function (this: unknown, value, key, map) {
      seen.push({ value, key, mapIsView: map === view, self: this });
    }, thisArg);

    expect(seen).toEqual([
      { value: '{{resolve:ssm:/p/one}}', key: 'plaintext-one', mapIsView: true, self: thisArg },
    ]);
  });

  it('iteration in every spelling reads the target', () => {
    const target = new Map<string, string>([['plaintext-one', '{{resolve:ssm:/p/one}}']]);
    const view = new SharedEntriesSecrets(target);

    expect([...view]).toEqual([['plaintext-one', '{{resolve:ssm:/p/one}}']]);
    expect([...view.entries()]).toEqual([['plaintext-one', '{{resolve:ssm:/p/one}}']]);
    expect([...view.values()]).toEqual(['{{resolve:ssm:/p/one}}']);
    expect(Array.from(view.keys())).toEqual(['plaintext-one']);
    expect(new Map(view).get('plaintext-one')).toBe('{{resolve:ssm:/p/one}}');
    expect(Object.fromEntries(view)).toEqual({ 'plaintext-one': '{{resolve:ssm:/p/one}}' });
  });
});
