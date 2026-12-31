import { describe, it, expect, vi } from 'vite-plus/test';
import {
  attemptGuard,
  currentAttemptGuard,
  isAttemptHold,
  withAttemptGuard,
  setScopedAttemptGuard,
  type AdmitTarget,
  type AttemptGuard,
} from '../../../src/deployment/rollback-executor/attempt-guard.js';
import { replayOrphanRetain } from '../../../src/deployment/rollback-executor/replay-orphan-delete.js';
import { replayFailedCreateRetain } from '../../../src/deployment/rollback-executor/replay-failed-create-retain.js';
import { restoreHeldInlinePolicies } from '../../../src/deployment/rollback-executor/replay-inline-policy-restore.js';
import { unprovenMarker } from '../../../src/deployment/rollback-executor/segment-attempt-guard.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource/read-state.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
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

const UNSETTLED_V = { unsettledProperties: ['V'] } as Partial<ResourceState>;

function setup(
  opts: {
    entries?: LeftAttempt[];
    records?: Record<string, ResourceState>;
    live?: unknown;
    read?: () => Promise<unknown>;
    pending?: string[];
    persist?: (entries: LeftAttempt[]) => Promise<void>;
    nestedChild?: boolean;
    unorphanable?: ReadonlySet<string>;
    provider?: Record<string, unknown>;
    /** Route the copy through Cloud Control, whose model names every key AWS holds. */
    cc?: boolean;
  } = {}
) {
  const reads: string[] = [];
  const order: string[] = [];
  const provider = Object.assign(opts.cc === true ? Object.create(CloudControlProvider.prototype) : {}, {
    readCurrentState: vi.fn(async (physicalId: string) => {
      reads.push(physicalId);
      order.push('read');
      return opts.read !== undefined ? opts.read() : (opts.live ?? { V: 'old', K: 'k' });
    }),
    ...opts.provider,
  });
  const route = opts.cc === true ? 'cc-api' : 'sdk';
  const records = Object.fromEntries(
    Object.entries(opts.records ?? { Q: record() }).map(([id, r]) => [id, { ...r, provisionedBy: route }])
  ) as Record<string, ResourceState>;
  const persisted: LeftAttempt[][] = [];
  const guard = attemptGuard({
    entries: opts.entries ?? [entry()],
    records,
    registry: { getProviderFor: () => ({ provider, provisionedBy: route }) } as never,
    pending: new Set(opts.pending ?? []),
    persist:
      opts.persist ??
      (async (left) => {
        order.push('persist');
        persisted.push(left);
      }),
    stackName: 'S',
    nestedChild: opts.nestedChild ?? false,
    ...(opts.unorphanable !== undefined && { unorphanable: opts.unorphanable }),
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
    await expect(guard.admit({ logicalId: 'Other', physicalId: 'o-1', resourceType: TYPE, kind: 'update' })).resolves.toBe('none');
    expect(reads).toEqual([]);
    expect(guard.remaining()).toHaveLength(1);
  });

  it.each([
    ['its own copy', { logicalId: 'Q', physicalId: 'q-1', resourceType: TYPE, kind: 'update' as const }],
    ['what its attempt read', { logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'delete' as const }],
    ['a create of what it read', { logicalId: 'R', physicalId: undefined, resourceType: TYPE, kind: 'create' as const }],
    ['a move off its own copy', { logicalId: 'Q', physicalId: 'q-1', resourceType: TYPE, kind: 'move' as const }],
    ['its own record under another id spelling', { logicalId: 'Q', physicalId: 'q|composite', resourceType: TYPE, kind: 'update' as const }],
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

  it('a copy is its type and id: another type under the same id or logical id is not it', async () => {
    const { guard, reads } = setup({ entries: [entry({ reads: [] })] });
    for (const target of [
      { logicalId: 'Other', physicalId: 'q-1', resourceType: 'AWS::SNS::Topic', kind: 'update' as const },
      { logicalId: 'Q', physicalId: 'q-9', resourceType: 'AWS::SNS::Topic', kind: 'delete' as const },
    ]) {
      await expect(guard.admit(target)).resolves.toBe('none');
    }
    expect(reads).toEqual([]);
  });

  const ROLE = 'AWS::IAM::Role';
  const USER = 'AWS::IAM::User';
  const GROUP = 'AWS::IAM::Group';
  const SG = 'AWS::EC2::SecurityGroup';
  it.each<[string, string, 'update' | 'delete', (Record<string, unknown> | undefined)[], string]>([
    ['AWS::IAM::Policy', ROLE, 'delete', [{ Roles: ['my-role'] }], 'my-role'],
    ['AWS::IAM::Policy', USER, 'delete', [{ Users: ['my-user'] }], 'my-user'],
    ['AWS::IAM::Policy', GROUP, 'delete', [{ Groups: ['my-group'] }], 'my-group'],
    ['AWS::IAM::ManagedPolicy', ROLE, 'update', [{ Roles: ['my-role'] }], 'my-role'],
    ['AWS::IAM::ManagedPolicy', ROLE, 'delete', [{}], 'my-role'],
    ['AWS::IAM::RolePolicy', ROLE, 'delete', [{ RoleName: 'my-role' }], 'my-role'],
    ['AWS::IAM::UserPolicy', USER, 'delete', [{ UserName: 'my-user' }], 'my-user'],
    ['AWS::IAM::GroupPolicy', GROUP, 'delete', [{ GroupName: 'my-group' }], 'my-group'],
    ['AWS::IAM::UserToGroupAddition', USER, 'update', [{ GroupName: 'g', Users: ['my-user'] }], 'my-user'],
    ['AWS::EC2::SecurityGroupIngress', SG, 'delete', [{ GroupId: 'sg-1' }], 'sg-1'],
    ['AWS::IAM::Policy', ROLE, 'update', [{ Roles: ['other'] }, { Roles: ['my-role'] }], 'my-role'],
    ['AWS::IAM::Policy', ROLE, 'delete', [{ Roles: ['MY-ROLE'] }], 'my-role'],
    ['AWS::IAM::Policy', ROLE, 'delete', [{ Roles: [SECRET_MASK] }], 'my-role'],
    ['AWS::IAM::RolePolicy', ROLE, 'delete', [{ RoleName: { Ref: 'RoleRef' } }], 'my-role'],
  ])("matches a write to %s by the %s it writes to, reading that copy", async (type, principal, kind, properties, id) => {
    const { guard, reads } = setup({
      entries: [entry({ logicalId: 'P', physicalId: id, resourceType: principal, reads: [] })],
      records: { P: record({ physicalId: id, resourceType: principal }) },
    });
    await expect(
      guard.admit({ logicalId: 'Pol', physicalId: undefined, resourceType: type, kind, properties })
    ).resolves.toBe('admitted');
    expect(reads).toEqual([id]);
  });

  it('does not match a policy write that names another principal', async () => {
    const { guard, reads } = setup({
      entries: [entry({ logicalId: 'P', physicalId: 'my-role', resourceType: ROLE, reads: [] })],
      records: { P: record({ physicalId: 'my-role', resourceType: ROLE }) },
    });
    await expect(
      guard.admit({ logicalId: 'Pol', physicalId: undefined, resourceType: 'AWS::IAM::Policy', kind: 'delete', properties: [{ Roles: ['other'], Users: ['my-role'] }] })
    ).resolves.toBe('none');
    expect(reads).toEqual([]);
  });

  it("matches a write to what the record's dependencies name", async () => {
    const { guard, reads } = setup({
      entries: [entry({ reads: [] })],
      records: { Q: record({ dependencies: ['D'] }) },
    });
    await expect(guard.admit({ logicalId: 'D', physicalId: 'd-1', resourceType: TYPE, kind: 'update' })).resolves.toBe('admitted');
    expect(reads).toEqual(['q-1']);
  });

  it('matches every write when the attempt read anything', async () => {
    const { guard } = setup({ entries: [entry({ reads: '*' })], live: { V: 'new', K: 'k' } });
    await held(guard.admit({ logicalId: 'Any', physicalId: 'a-1', resourceType: TYPE, kind: 'update' }));
  });

  it("a move of a reader's dependency keeps its copy live: no match", async () => {
    const { guard, reads } = setup();
    await expect(guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'move' })).resolves.toBe('none');
    expect(reads).toEqual([]);
  });

  it('drops without a read an entry whose record no longer names its copy', async () => {
    for (const records of [{}, { Q: record({ physicalId: 'q-2' }) }, { Q: record({ resourceType: 'AWS::SNS::Topic' }) }] as Record<string, ResourceState>[]) {
      const { guard, reads, persisted } = setup({ records });
      expect(guard.remaining()).toEqual([]);
      await expect(guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' })).resolves.toBe('admitted');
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
    await expect(guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' })).resolves.toBe('admitted');
  });

  it('retires an entry on an unsettled key when a read shows AWS holds the record', async () => {
    const asked: string[][] = [];
    const { guard, reads } = setup({
      records: { Q: record(UNSETTLED_V) },
      provider: { unsettledInTransition: async (_id: string, _l: string, _t: string, names: ReadonlySet<string>) => (asked.push([...names]), new Set()) },
    });
    await expect(guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' })).resolves.toBe('admitted');
    expect(asked).toEqual([['V']]);
    expect(reads).toEqual(['q-1']);
    expect(guard.remaining()).toEqual([]);
  });

  it('retires an entry on a key the record lacks when a Cloud Control model shows none', async () => {
    const { guard, reads } = setup({ entries: [entry({ keys: ['Z'] })], cc: true });
    await expect(guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' })).resolves.toBe('admitted');
    expect(reads).toEqual(['q-1']);
    expect(guard.remaining()).toEqual([]);
  });

  it('holds an entry on a key the record lacks when only an SDK read, which may leave it out, shows none', async () => {
    const { guard, reads } = setup({ entries: [entry({ keys: ['Z'] })], provider: { readUnsettled: async () => ({ V: 'old', K: 'k' }) } });
    const error = await held(guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' }));
    expect(error.message).toContain('no read of AWS can compare');
    expect(reads).toEqual([]);
    expect(guard.remaining()).toHaveLength(1);
  });

  it.each<[string, unknown, string | undefined, unknown, 'admitted' | 'held']>([
    ['the attempt added a tag AWS does not hold', [{ Key: 'a', Value: '1' }], 'b', [{ Key: 'a', Value: '1' }], 'admitted'],
    ['the attempt added a tag AWS holds', [{ Key: 'a', Value: '1' }], 'b', [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '2' }], 'held'],
    ['the record names no tags and AWS holds only its own', undefined, 'b', [{ Key: 'aws:cloudformation:stack-name', Value: 'S' }], 'admitted'],
    ['the record names no tags and AWS holds the added one', undefined, 'b', [{ Key: 'b', Value: '2' }], 'held'],
  ])('on Tags when %s', async (_what, recordedTags, added, liveTags, verdict) => {
    const { guard } = setup({
      entries: [entry({ keys: ['Tags'] })],
      records: {
        Q: record({
          properties: { V: 'old', K: 'k', ...(recordedTags !== undefined && { Tags: recordedTags }) },
          unsettledProperties: ['Tags'],
          ...(added !== undefined && { unsettledItems: { Tags: [added] } }),
        } as Partial<ResourceState>),
      },
      live: { V: 'old', K: 'k', Tags: liveTags },
      cc: true,
    });
    const admit = guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' });
    if (verdict === 'admitted') await expect(admit).resolves.toBe('admitted');
    else expect((await held(admit)).message).toContain('holds something other than its record names');
  });

  it('says AWS is still changing it', async () => {
    const { guard } = setup({ records: { Q: record(UNSETTLED_V) }, provider: { unsettledInTransition: async () => new Set(['V']) } });
    const error = await held(guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' }));
    expect(error.message).toContain('AWS is still changing it');
  });

  it('retires an entry whose copy AWS says is gone', async () => {
    const { guard } = setup({ live: RESOURCE_NOT_FOUND });
    await expect(guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' })).resolves.toBe('admitted');
    expect(guard.remaining()).toEqual([]);
  });

  it.each<[string, Parameters<typeof setup>[0]]>([
    ['AWS holds another value on a key the attempt sent', { live: { V: 'new', K: 'k' } }],
    ['AWS omits a key the attempt sent', { live: { K: 'k' } }],
    ['the read is refused', { read: () => Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })) }],
    ['the read throws a not-found error rather than answering the typed not-found', { read: () => Promise.reject(Object.assign(new Error('gone?'), { name: 'ResourceNotFoundException' })) }],
    ['the read answers nothing', { live: 'not an object' }],
    ['the record masks the key', { records: { Q: record({ properties: { V: SECRET_MASK } }) }, live: { V: SECRET_MASK } }],
    ['AWS is still changing an unsettled key', { records: { Q: record(UNSETTLED_V) }, provider: { unsettledInTransition: async () => new Set(['V']) } }],
    ['cdkd cannot ask whether an unsettled key is still changing', { records: { Q: record(UNSETTLED_V) }, provider: { unsettledInTransition: () => Promise.reject(new Error('denied')) } }],
    ["the provider's read hides what a failed update sent to an unsettled key", { records: { Q: record(UNSETTLED_V) }, provider: { unsettledReadHides: () => true } }],
    ['the record names items a failed update sent to an unsettled key', { records: { Q: record({ ...UNSETTLED_V, unsettledItems: { 'V.items': ['a'] } } as Partial<ResourceState>) } }],
    ['the record names an unsettled key as replaced', { records: { Q: record({ ...UNSETTLED_V, unsettledReplacedKeys: ['V'] } as Partial<ResourceState>) } }],
    ['AWS holds a key the record lacks', { entries: [entry({ keys: ['Z'] })], live: { V: 'old', K: 'k', Z: 'added' }, cc: true }],
    ['a read never shows the key the record lacks', { entries: [entry({ keys: ['Z'] })], cc: true, provider: { getDriftUnknownPaths: () => ['Z.Inner'] } }],
    ['the attempt sent keys no one knows', { entries: [entry({ keys: '*' })] }],
    ['the record names a dynamic reference', { records: { Q: record({ properties: { V: '{{resolve:ssm:/p}}', K: 'k' } }) }, live: { V: 'plain', K: 'k' } }],
    ['AWS holds a tag the record lacks', { entries: [entry({ keys: ['Tags'] })], records: { Q: record({ properties: { Tags: [{ Key: 'a', Value: '1' }] } }) }, live: { Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '2' }] } }],
    ['a Cloud Control request may still create it', { pending: ['Q'] }],
    ['the retirement cannot be saved', { persist: () => Promise.reject(new Error('S3 down')) }],
  ])('holds the write when %s', async (_what, opts) => {
    const { guard } = setup(opts);
    const error = await held(guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' }));
    expect(error.message).toContain('`cdkd deploy S`');
    expect(error.message).toContain('`cdkd rollback S --orphan R`');
    expect(guard.remaining()).toHaveLength(1);
  });

  it('says a value no read can compare clears only by a deploy that writes it or leaving the write out', async () => {
    const { guard } = setup({ entries: [entry({ keys: '*' })] });
    const error = await held(guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' }));
    expect(error.message).toContain('no read of AWS can compare');
    expect(error.message).toContain('`cdkd deploy S`');
    expect(error.message).toContain('while the rollback journal names it, `cdkd rollback S --orphan R`');
  });

  it('names only the deploy where --orphan does not leave the write out', async () => {
    const { guard } = setup({ entries: [entry({ keys: '*' })], unorphanable: new Set(['R']) });
    const error = await held(guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' }));
    expect(error.message).toContain('`cdkd deploy S`');
    expect(error.message).not.toContain('--orphan');
  });

  it('names the top-level stack as the way out in a nested child', async () => {
    const { guard } = setup({ live: { V: 'new' }, nestedChild: true });
    const error = await held(guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' }));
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
    const first = guard.admit({ logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' });
    const second = guard.admit({ logicalId: 'Q', physicalId: 'q-1', resourceType: TYPE, kind: 'update' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(order).toEqual(['persist-start']);
    release();
    await expect(first).resolves.toBe('admitted');
    await expect(second).resolves.toBe('none');
    expect(reads).toEqual(['q-1']);
  });
});

describe('a Retain rollback that drops a record asks the guard first', () => {
  const holding = (seen: AdmitTarget[]): AttemptGuard => ({
    admit: async (target) => {
      seen.push(target);
      throw Object.assign(new Error('held'), { held: true });
    },
    remaining: () => [],
  });

  it.each([
    ['a completed CREATE', (stateResources: Record<string, ResourceState>) =>
      replayOrphanRetain({ op: { logicalId: 'Q', resourceType: TYPE, changeType: 'CREATE', physicalId: 'q-1' }, stateResources } as never)],
    ['a failed CREATE', (stateResources: Record<string, ResourceState>) =>
      replayFailedCreateRetain({ op: { logicalId: 'Q', resourceType: TYPE, changeType: 'CREATE', physicalId: 'q-1' }, stateResources } as never)],
  ])('%s keeps its record when the guard holds', async (_what, run) => {
    const stateResources = { Q: record() };
    const seen: AdmitTarget[] = [];
    await expect(withAttemptGuard(holding(seen), () => run(stateResources))).rejects.toThrow('held');
    expect(seen).toEqual([{ logicalId: 'Q', physicalId: 'q-1', resourceType: TYPE, kind: 'move' }]);
    expect(stateResources.Q).toBeDefined();
  });
});

describe('the inline-policy put-back asks the guard by the principal it writes to', () => {
  it('sends nothing on a hold and counts a failure, so the segment stays journaled', async () => {
    const create = vi.fn();
    const ROLE = 'AWS::IAM::Role';
    const { guard: real } = setup({
      entries: [entry({ logicalId: 'Role', physicalId: 'my-role', resourceType: ROLE, keys: '*', reads: [] })],
      records: { Role: record({ physicalId: 'my-role', resourceType: ROLE }) },
    });
    const seen: AdmitTarget[] = [];
    const guard: AttemptGuard = {
      admit: (target) => (seen.push(target), real.admit(target)),
      remaining: () => real.remaining(),
    };
    const result = { warnings: 0, failures: 0 };
    const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    await withAttemptGuard(guard, () =>
      restoreHeldInlinePolicies(
        {
          takeHeldRemovals: () => [
            {
              kind: 'role',
              holders: [{ logicalId: 'Pol', principal: 'my-role', policyName: 'p', document: { Statement: [] } }],
              unreadable: [],
              unsettled: [],
            },
          ],
        } as never,
        {},
        'S',
        { logger, providerRegistry: { getProviderFor: () => ({ provider: { create }, provisionedBy: 'sdk' }) } } as never,
        result
      )
    );
    expect(seen).toEqual([
      expect.objectContaining({ logicalId: 'Pol', resourceType: 'AWS::IAM::Policy', properties: [expect.objectContaining({ Roles: ['my-role'] })] }),
    ]);
    expect(create).not.toHaveBeenCalled();
    expect(result).toEqual({ warnings: 0, failures: 1 });
  });
});

describe('the mark of a revert not landed whole', () => {
  const op = { logicalId: 'Q', physicalId: 'q-1', resourceType: TYPE } as never;
  const backend = { addRollbackJournalEvidence: vi.fn(async () => true) };

  it('lets an op that leaves no attempt go without a write', async () => {
    const created = { ...(op as object), changeType: 'CREATE' } as never;
    const below = { timestamp: 1 } as never;
    const above = { timestamp: 2, failedOperations: [created] } as never;
    await expect(unprovenMarker(backend, { journal: { segments: [below, above] }, stackName: 'S', region: 'r' }, above)([created])).resolves.toBe(true);
    expect(backend.addRollbackJournalEvidence).not.toHaveBeenCalled();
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
