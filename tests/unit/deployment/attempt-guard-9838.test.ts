import { describe, it, expect, vi } from 'vite-plus/test';
import {
  attemptGuard,
  currentAttemptGuard,
  isAttemptHold,
  withAttemptGuard,
  setScopedAttemptGuard,
  type AttemptGuard,
} from '../../../src/deployment/rollback-executor/attempt-guard.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource/read-state.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction/pairs.js';
import type { LeftAttempt } from '../../../src/types/rollback-journal-left-attempts.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::SQS::Queue';
const entry = (over: Partial<LeftAttempt> = {}): LeftAttempt => ({
  logicalId: 'Q',
  physicalId: 'q-1',
  resourceType: TYPE,
  keys: ['V'],
  reads: ['R'],
  ...over,
});
const record = (over: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 'q-1',
  resourceType: TYPE,
  properties: { V: 'old', K: 'k' },
  attributes: {},
  dependencies: [],
  ...over,
});

function setup(
  opts: {
    entries?: LeftAttempt[];
    records?: Record<string, ResourceState>;
    live?: unknown;
    read?: () => Promise<unknown>;
    pending?: string[];
    persist?: (entries: LeftAttempt[]) => Promise<void>;
    nestedChild?: boolean;
  } = {}
) {
  const reads: string[] = [];
  const order: string[] = [];
  const provider = {
    readCurrentState: vi.fn(async (physicalId: string) => {
      reads.push(physicalId);
      order.push('read');
      return opts.read !== undefined ? opts.read() : (opts.live ?? { V: 'old', K: 'k' });
    }),
  };
  const persisted: LeftAttempt[][] = [];
  const guard = attemptGuard({
    entries: opts.entries ?? [entry()],
    records: opts.records ?? { Q: record() },
    registry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) } as never,
    pending: new Set(opts.pending ?? []),
    persist:
      opts.persist ??
      (async (left) => {
        order.push('persist');
        persisted.push(left);
      }),
    stackName: 'S',
    nestedChild: opts.nestedChild ?? false,
  });
  return { guard: guard!, reads, order, persisted };
}

const held = async (p: Promise<unknown>): Promise<Error> => {
  const error = await p.then(
    () => undefined,
    (e: unknown) => e
  );
  expect(isAttemptHold(error)).toBe(true);
  expect(isMarkedNonRetryable(error)).toBe(true);
  return error as Error;
};

describe('attemptGuard (#9838)', () => {
  it('is undefined with no entry, so the replay reads and decides nothing more', () => {
    for (const entries of [undefined, []]) {
      expect(
        attemptGuard({
          entries,
          records: {},
          registry: { getProviderFor: () => expect.unreachable() } as never,
          pending: new Set(),
          persist: async () => expect.unreachable(),
          stackName: 'S',
          nestedChild: false,
        })
      ).toBeUndefined();
    }
  });

  it('reads nothing for a write no entry names', async () => {
    const { guard, reads } = setup();
    await expect(guard.admit({ logicalId: 'Other', physicalId: 'o-1', kind: 'update' })).resolves.toBe('none');
    expect(reads).toEqual([]);
    expect(guard.remaining()).toHaveLength(1);
  });

  it.each([
    ['its own copy', { logicalId: 'Q', physicalId: 'q-1', kind: 'update' as const }],
    ['what its attempt read', { logicalId: 'R', physicalId: 'r-1', kind: 'delete' as const }],
    ['a create of what it read', { logicalId: 'R', physicalId: undefined, kind: 'create' as const }],
    ['a move off its own copy', { logicalId: 'Q', physicalId: 'q-1', kind: 'move' as const }],
    ['its own record under another id spelling', { logicalId: 'Q', physicalId: 'q|composite', kind: 'update' as const }],
  ])('reads AWS once for a write to %s, saves the retirement, then lets it go', async (_what, target) => {
    const { guard, reads, order, persisted } = setup();
    await expect(guard.admit(target)).resolves.toBe('admitted');
    expect(reads).toEqual(['q-1']);
    expect(order).toEqual(['read', 'persist']);
    expect(persisted).toEqual([[]]);
    expect(guard.remaining()).toEqual([]);
    // Retired: the next write reads nothing.
    await expect(guard.admit(target)).resolves.toBe('none');
    expect(reads).toEqual(['q-1']);
  });

  it("matches a write to what the record's dependencies name", async () => {
    const { guard, reads } = setup({
      entries: [entry({ reads: [] })],
      records: { Q: record({ dependencies: ['D'] }) },
    });
    await expect(guard.admit({ logicalId: 'D', physicalId: 'd-1', kind: 'update' })).resolves.toBe('admitted');
    expect(reads).toEqual(['q-1']);
  });

  it('matches every write when the attempt read anything', async () => {
    const { guard } = setup({ entries: [entry({ reads: '*' })], live: { V: 'new', K: 'k' } });
    await held(guard.admit({ logicalId: 'Any', physicalId: 'a-1', kind: 'update' }));
  });

  it("a move of a reader's dependency keeps its copy live: no match", async () => {
    const { guard, reads } = setup();
    await expect(guard.admit({ logicalId: 'R', physicalId: 'r-1', kind: 'move' })).resolves.toBe('none');
    expect(reads).toEqual([]);
  });

  it('drops without a read an entry whose record no longer names its copy', async () => {
    for (const records of [{}, { Q: record({ physicalId: 'q-2' }) }, { Q: record({ resourceType: 'AWS::SNS::Topic' }) }] as Record<string, ResourceState>[]) {
      const { guard, reads, persisted } = setup({ records });
      expect(guard.remaining()).toEqual([]);
      await expect(guard.admit({ logicalId: 'R', physicalId: 'r-1', kind: 'update' })).resolves.toBe('admitted');
      expect(reads).toEqual([]);
      expect(persisted).toEqual([]);
    }
  });

  it("retires on the record's tags with AWS's own aws: tags beside them", async () => {
    const tags = [{ Key: 'a', Value: '1' }];
    const { guard } = setup({
      entries: [entry({ keys: ['Tags'] })],
      records: { Q: record({ properties: { Tags: tags } }) },
      live: { Tags: [...tags, { Key: 'aws:cloudformation:stack-name', Value: 'S' }] },
    });
    await expect(guard.admit({ logicalId: 'R', physicalId: 'r-1', kind: 'update' })).resolves.toBe('admitted');
  });

  it('retires an entry whose copy AWS says is gone', async () => {
    const { guard } = setup({ live: RESOURCE_NOT_FOUND });
    await expect(guard.admit({ logicalId: 'R', physicalId: 'r-1', kind: 'update' })).resolves.toBe('admitted');
    expect(guard.remaining()).toEqual([]);
  });

  it.each<[string, Parameters<typeof setup>[0]]>([
    ['AWS holds another value on a key the attempt sent', { live: { V: 'new', K: 'k' } }],
    ['AWS omits a key the attempt sent', { live: { K: 'k' } }],
    ['the read is refused', { read: () => Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })) }],
    ['the read answers nothing', { live: 'not an object' }],
    ['the record masks the key', { records: { Q: record({ properties: { V: SECRET_MASK } }) }, live: { V: SECRET_MASK } }],
    ['the key is unsettled', { records: { Q: record({ unsettledProperties: ['V'] } as Partial<ResourceState>) } }],
    ['the record holds no such key', { entries: [entry({ keys: ['Z'] })] }],
    ['the attempt sent keys no one knows', { entries: [entry({ keys: '*' })] }],
    ['the record names a dynamic reference', { records: { Q: record({ properties: { V: '{{resolve:ssm:/p}}', K: 'k' } }) }, live: { V: 'plain', K: 'k' } }],
    ['AWS holds a tag the record lacks', { entries: [entry({ keys: ['Tags'] })], records: { Q: record({ properties: { Tags: [{ Key: 'a', Value: '1' }] } }) }, live: { Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '2' }] } }],
    ['a Cloud Control request may still create it', { pending: ['Q'] }],
    ['the retirement cannot be saved', { persist: () => Promise.reject(new Error('S3 down')) }],
  ])('holds the write when %s', async (_what, opts) => {
    const { guard } = setup(opts);
    const error = await held(guard.admit({ logicalId: 'R', physicalId: 'r-1', kind: 'update' }));
    expect(error.message).toContain('`cdkd deploy S`');
    expect(error.message).toContain('`cdkd rollback S --orphan R`');
    expect(guard.remaining()).toHaveLength(1);
  });

  it('names the top-level stack as the way out in a nested child', async () => {
    const { guard } = setup({ live: { V: 'new' }, nestedChild: true });
    const error = await held(guard.admit({ logicalId: 'R', physicalId: 'r-1', kind: 'update' }));
    expect(error.message).toContain('Re-deploy the top-level stack');
    expect(error.message).not.toContain('--orphan');
  });

  it('decides one write at a time, each after the last retirement is saved', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const order: string[] = [];
    const { guard, reads } = setup({
      persist: async () => {
        order.push('persist-start');
        await gate;
        order.push('persist-end');
      },
    });
    const first = guard.admit({ logicalId: 'R', physicalId: 'r-1', kind: 'update' });
    const second = guard.admit({ logicalId: 'Q', physicalId: 'q-1', kind: 'update' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(order).toEqual(['persist-start']);
    release();
    await expect(first).resolves.toBe('admitted');
    await expect(second).resolves.toBe('none');
    expect(reads).toEqual(['q-1']);
  });
});

describe('the guard scope', () => {
  const fake = { admit: async () => 'none', remaining: () => [] } as AttemptGuard;

  it('is what the innermost scope set, a nested undefined included', async () => {
    expect(currentAttemptGuard()).toBeUndefined();
    await withAttemptGuard(fake, async () => {
      expect(currentAttemptGuard()).toBe(fake);
      await withAttemptGuard(undefined, async () => expect(currentAttemptGuard()).toBeUndefined());
      expect(currentAttemptGuard()).toBe(fake);
    });
  });

  it('takes a replacement for the scope it was opened with', async () => {
    await withAttemptGuard(undefined, async () => {
      setScopedAttemptGuard(fake);
      expect(currentAttemptGuard()).toBe(fake);
      setScopedAttemptGuard(undefined);
      expect(currentAttemptGuard()).toBeUndefined();
    });
  });
});
