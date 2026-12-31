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
  sent: [{ V: 'new' }],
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
    persist?: (entries: LeftAttempt[]) => Promise<void>;
    nestedChild?: boolean;
    unorphanable?: ReadonlySet<string>;
    provider?: Record<string, unknown>;
    /** Route the copy through Cloud Control, whose model names every key AWS holds. */
    cc?: boolean;
    warn?: (message: string) => void;
    pending?: string[];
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
    persist:
      opts.persist ??
      (async (left) => {
        order.push('persist');
        persisted.push(left);
      }),
    stackName: 'S',
    nestedChild: opts.nestedChild ?? false,
    ...(opts.unorphanable !== undefined && { unorphanable: opts.unorphanable }),
    ...(opts.warn !== undefined && { warn: opts.warn }),
    ...(opts.pending !== undefined && { pending: new Set(opts.pending) }),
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
      entries: [entry({ keys: ['Tags'], sent: [{ Tags: [...tags, { Key: 'b', Value: '2' }] }] })],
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

  const ANY = { logicalId: 'R', physicalId: 'r-1', resourceType: TYPE, kind: 'update' as const };

  it.each<[string, Parameters<typeof setup>[0]]>([
    ['AWS holds the sent value on a key the record names', { live: { V: 'new', K: 'k' } }],
    ['AWS holds a tag the attempt added', {
      entries: [entry({ keys: ['Tags'], sent: [{ Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '2' }] }] })],
      records: { Q: record({ properties: { Tags: [{ Key: 'a', Value: '1' }] } }) },
      live: { Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '2' }] },
      cc: true,
    }],
    ['one of two attempts landed', { entries: [entry({ sent: [{ V: 'first' }, { V: 'second' }] })], live: { V: 'second', K: 'k' } }],
  ])('holds the write when %s', async (_what, opts) => {
    const { guard, persisted } = setup(opts);
    const error = await held(guard.admit(ANY));
    expect(error.message).toContain("a read of AWS shows it holds what the newer deploy's failed update sent there");
    expect(error.message).toContain('`cdkd deploy S`');
    expect(error.message).toContain('`cdkd rollback S --orphan R`');
    expect(guard.remaining()).toHaveLength(1);
    expect(persisted).toEqual([]);
  });

  it.each<[string, Parameters<typeof setup>[0]]>([
    ['a key the record lacks, which a Cloud Control model shows absent', { entries: [entry({ keys: ['Z'], sent: [{ Z: 'added' }] })], cc: true }],
    ['a tag the attempt added, which AWS does not hold', {
      entries: [entry({ keys: ['Tags'], sent: [{ Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '2' }] }] })],
      records: { Q: record({ properties: { Tags: [{ Key: 'a', Value: '1' }] } }) },
      live: { Tags: [{ Key: 'a', Value: '1' }, { Key: 'aws:cloudformation:stack-name', Value: 'S' }] },
      cc: true,
    }],
    ['a member the attempt removed, which AWS still holds as the record names', {
      entries: [entry({ keys: ['Env'], sent: [{ Env: { Vars: { A: '1' } } }] })],
      records: { Q: record({ properties: { Env: { Vars: { A: '1', B: '2' } } } }) },
      live: { Env: { Vars: { A: '1', B: '2' } } },
      cc: true,
    }],
  ])('retires the entry on %s', async (_what, opts) => {
    const { guard, persisted } = setup(opts);
    await expect(guard.admit(ANY)).resolves.toBe('admitted');
    expect(persisted).toEqual([[]]);
    expect(guard.remaining()).toEqual([]);
  });

  // Nothing a read shows proves the attempt landed: the write goes out as without the guard, the
  // entry stays for the next one, and the user is told once which copy could not be checked.
  it.each<[string, Parameters<typeof setup>[0], RegExp]>([
    ['the journal names no values (an older cdkd wrote it)', { entries: [entry({ sent: undefined })] }, /does not know what the newer attempt sent/],
    ['the attempt sent keys no one knows', { entries: [entry({ keys: '*' })] }, /does not know what the newer attempt sent/],
    ['the record masks the key', { records: { Q: record({ properties: { V: SECRET_MASK } }) }, live: { V: 'new' } }, /names a secret or nothing a read can show/],
    ['the attempt sent a masked value', { entries: [entry({ sent: [{ V: SECRET_MASK }] })], live: { V: 'other' } }, /names a secret or nothing a read can show/],
    ['the record names a dynamic reference', { records: { Q: record({ properties: { V: '{{resolve:ssm:/p}}', K: 'k' } }) }, live: { V: 'new', K: 'k' } }, /names a secret or nothing a read can show/],
    ['the read is refused', { read: () => Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })) }, /could not read it/],
    ['the read throws a not-found error rather than answering the typed not-found', { read: () => Promise.reject(Object.assign(new Error('gone?'), { name: 'ResourceNotFoundException' })) }, /could not read it/],
    ['the read answers nothing', { live: 'not an object' }, /could not read it/],
    ['AWS is still changing the key', { provider: { unsettledInTransition: async () => new Set(['V']) } }, /AWS is still changing it/],
    ['cdkd cannot ask whether the key is still changing', { provider: { unsettledInTransition: () => Promise.reject(new Error('denied')) } }, /could not read it/],
    ['AWS omits a key the attempt sent', { live: { K: 'k' } }, /cannot show what the newer attempt sent/],
    ['AWS holds neither value', { live: { V: 'third', K: 'k' } }, /cannot show what the newer attempt sent/],
    ['a read never shows the key', { provider: { getDriftUnknownPaths: () => ['V'] }, live: { V: 'new', K: 'k' } }, /cannot show what the newer attempt sent/],
    ["the provider's read hides what the attempt sent", { provider: { unsettledReadHides: () => true, readCurrentState: async () => ({ K: 'k' }) } }, /cannot show what the newer attempt sent/],
    ['an SDK read, which shows only the keys its record names, leaves out a key the record lacks', {
      entries: [entry({ keys: ['Z'], sent: [{ Z: 'added' }] })],
      provider: {
        readCurrentState: async (_id: string, _l: string, _t: string, asked: Record<string, unknown>) =>
          Object.fromEntries(Object.entries({ V: 'old', K: 'k', Z: 'added' }).filter(([key]) => Object.hasOwn(asked, key))),
      },
    }, /cannot show what the newer attempt sent/],
    ['an SDK read shows none of a key the record lacks', { entries: [entry({ keys: ['Z'], sent: [{ Z: 'added' }] })] }, /cannot show what the newer attempt sent/],
    ['AWS holds the sent value on a key the record lacks, which may be its default', { entries: [entry({ keys: ['Z'], sent: [{ Z: 'added' }] })], live: { V: 'old', K: 'k', Z: 'added' }, cc: true }, /cannot show what the newer attempt sent/],
    ['an SDK read shows the sent value on a key the record lacks', { entries: [entry({ keys: ['Z'], sent: [{ Z: 'added' }] })], live: { V: 'old', K: 'k', Z: 'added' } }, /cannot show what the newer attempt sent/],
    ['a Cloud Control request of the newer deploy may still apply', { pending: ['Q'], live: { V: 'old', K: 'k' } }, /Cloud Control request of the newer deploy may still apply/],
    ['AWS holds a nested member the attempt added, which may be its default', {
      entries: [entry({ keys: ['Env'], sent: [{ Env: { Vars: { A: '1', B: '2' } } }] })],
      records: { Q: record({ properties: { Env: { Vars: { A: '1' } } } }) },
      live: { Env: { Vars: { A: '1', B: '2' } } },
      cc: true,
    }, /cannot show what the newer attempt sent/],
    ['the attempt removed a tag and AWS holds another value there', {
      entries: [entry({ keys: ['Tags'], sent: [{ Tags: [{ Key: 'a', Value: '1' }] }] })],
      records: { Q: record({ properties: { Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '2' }] } }) },
      live: { Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '3' }] },
      cc: true,
    }, /cannot show what the newer attempt sent/],
    ['AWS holds part of the members the attempt added', {
      entries: [entry({ keys: ['Env'], sent: [{ Env: { Vars: { A: '1', B: '2', C: '3' } } }] })],
      records: { Q: record({ properties: { Env: { Vars: { A: '1' } } } }) },
      live: { Env: { Vars: { A: '1', B: '2' } } },
      cc: true,
    }, /cannot show what the newer attempt sent/],
    ['an SDK read shaped by the record shows only the members the record names', {
      entries: [entry({ keys: ['Indexes'], sent: [{ Indexes: [{ IndexName: 'A' }, { IndexName: 'B' }] }] })],
      records: { Q: record({ properties: { Indexes: [{ IndexName: 'A' }] } }) },
      live: { Indexes: [{ IndexName: 'A' }] },
    }, /cannot show what the newer attempt sent/],
    ['one attempt sent a dynamic reference and AWS holds neither value', {
      entries: [entry({ sent: [{ V: 'new' }, { V: '{{resolve:ssm:/p}}' }] })],
      live: { V: 'other', K: 'k' },
    }, /cannot show what the newer attempt sent/],
  ])('sends as without the guard, and warns, when %s', async (_what, opts, why) => {
    const warn = vi.fn();
    const { guard, persisted } = setup({ ...opts, warn });
    await expect(guard.admit(ANY)).resolves.toBe('admitted');
    await expect(guard.admit({ ...ANY, logicalId: 'Q', physicalId: 'q-1' })).resolves.toBe('admitted');
    expect(persisted).toEqual([]);
    expect(guard.remaining()).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]![0]);
    expect(message).toContain('Q (AWS::SQS::Queue) may still hold part of a newer deploy');
    expect(message).toMatch(why);
    expect(message).not.toMatch(/\b(new|added|other|third)\b/);
  });

  it('keeps the entry and sends when the retirement cannot be saved', async () => {
    const { guard } = setup({ persist: () => Promise.reject(new Error('S3 down')) });
    await expect(guard.admit(ANY)).resolves.toBe('admitted');
    expect(guard.remaining()).toHaveLength(1);
  });

  it('names only the deploy where --orphan does not leave the write out', async () => {
    const { guard } = setup({ live: { V: 'new', K: 'k' }, unorphanable: new Set(['R']) });
    const error = await held(guard.admit(ANY));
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
      entries: [entry({ logicalId: 'Role', physicalId: 'my-role', resourceType: ROLE, reads: [] })],
      records: { Role: record({ physicalId: 'my-role', resourceType: ROLE }) },
      live: { V: 'new', K: 'k' },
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
