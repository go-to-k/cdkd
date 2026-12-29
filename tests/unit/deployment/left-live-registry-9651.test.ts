/**
 * go-to-k/cdkd#9651: a copy the rollback leaves live in AWS and records nowhere (not in state, not
 * listed in `supersededResources`) still reads what it read. Every such copy is noted in the run's
 * left-live registry, which the moved-id cleanup and the new-copy delete checks both read.
 *
 * NoDeleteUnderReader / RegistryComplete (CdkdMovedIdCleanup.tla, `K`) -> every row.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  leftLiveCopyReaders,
  segmentCleanupOptions,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import {
  settledReadersWhy,
  type NewCopyReaders,
} from '../../../src/deployment/rollback-executor/replay-scope.js';
import { reversalVerdict } from '../../../src/deployment/rollback-executor/plan/new-copy-readers.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { ResourceUpdateResult } from '../../../src/types/resource.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const CR = 'Custom::Thing';
const S3 = 'AWS::S3::Bucket';
const SSM = 'AWS::SSM::Parameter';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';

const printed = { warn: [] as string[] };
const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn((m: unknown) => printed.warn.push(String(m))),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

function record(
  physicalId: string,
  properties: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): ResourceState {
  return {
    physicalId,
    resourceType: CR,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
    ...extra,
  };
}

/** A custom resource whose failed deploy moved its id from `from` to `to`. */
function moved(
  logicalId: string,
  from: string,
  to: string,
  props: (id: string) => Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): { op: CompletedOperation; current: ResourceState } {
  const current = record(to, props(to), extra);
  return {
    current,
    op: {
      logicalId,
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: to,
      properties: props(to),
      previousState: record(from, props(from), { ...extra, properties: props(from) }),
      previousResourceType: CR,
      oldResourceRetained: false,
      oldDeletedBeforeCreate: false,
      wasReplaced: true,
      oldPhysicalIdLeftForCleanup: true,
    },
  };
}

/** A replacement of `logicalId` from `old` to `fresh` (create-first). */
function replaced(
  logicalId: string,
  type: string,
  old: ResourceState,
  current: ResourceState
): CompletedOperation {
  return {
    logicalId,
    changeType: 'UPDATE',
    resourceType: type,
    provisionedBy: 'sdk',
    physicalId: current.physicalId,
    properties: current.properties,
    previousState: old,
    previousResourceType: type,
    oldResourceRetained: false,
    oldDeletedBeforeCreate: false,
    wasReplaced: true,
  };
}

const res = moved('Res', 'name-1', 'name-2', (id) => ({ ServiceToken: TOKEN, Name: id }));

describe('a copy the rollback leaves live is a reader of what it reads (#9651)', () => {
  let calls: string[];
  let failDelete: Set<string>;
  let recreateFails: Set<string>;
  let reverted: Map<string, string>;
  let ctx: RollbackExecutorContext;

  beforeEach(() => {
    calls = [];
    printed.warn.length = 0;
    failDelete = new Set();
    recreateFails = new Set();
    reverted = new Map([['Res', 'name-1']]);
    const provider = {
      create: vi.fn(async (logicalId: string, resourceType: string) => {
        calls.push(`create ${logicalId}`);
        if (recreateFails.has(logicalId)) {
          throw markCreatedBeforeFailure(
            new Error('ThrottlingException after the create'),
            logicalId,
            resourceType,
            `${logicalId.toLowerCase()}-made`
          );
        }
        return { physicalId: `${logicalId.toLowerCase()}-old`, attributes: {} };
      }),
      update: vi.fn(async (logicalId: string, physicalId: string): Promise<ResourceUpdateResult> => {
        calls.push(`update ${logicalId} ${physicalId}`);
        const back = reverted.get(logicalId);
        if (back === undefined) return { physicalId, wasReplaced: false };
        return { physicalId: back, wasReplaced: true, oldPhysicalIdLeftForCleanup: true };
      }),
      delete: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`delete ${logicalId} ${physicalId}`);
        if (failDelete.has(`${logicalId} ${physicalId}`)) {
          throw Object.assign(new Error('BucketNotEmpty: The bucket you tried to delete is not empty'), {
            name: 'BucketNotEmpty',
          });
        }
        return undefined;
      }),
    };
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  const host = (): Pick<StackState, 'supersededResources'> => ({});
  const keptFor = (id: string, who: string): boolean =>
    printed.warn.some((l) => l.includes(`moved off (${id}) is not sent a Delete`) && l.includes(who));

  /** A bucket replaced in the failed deploy whose new copy logs to Res's forward id. */
  function loggingBucket(): { op: CompletedOperation; current: ResourceState } {
    const old = record('bkt-old', { LoggingConfiguration: { DestinationBucketName: 'name-1' } }, {
      resourceType: S3,
      dependencies: ['Res'],
    });
    const current = record(
      'bkt-new',
      { LoggingConfiguration: { DestinationBucketName: 'name-2' } },
      { resourceType: S3, dependencies: ['Res'] }
    );
    return { op: replaced('Bkt', S3, old, current), current };
  }

  it("a reversal's new bucket whose delete fails, unverifiable and so unlisted, keeps the id it reads", async () => {
    const bkt = loggingBucket();
    failDelete.add('Bkt bkt-new');
    const state = { Res: { ...res.current }, Bkt: { ...bkt.current } };
    await replayRollback([res.op, bkt.op], state, 'S', ctx, segmentCleanupOptions(true, host()));
    expect(state.Res.physicalId).toBe('name-1');
    expect(calls).toContain('delete Bkt bkt-new');
    expect(calls).not.toContain('delete Res name-2');
    expect(keptFor('name-2', 'Bkt')).toBe(true);
  });

  it("a reversal's new bucket kept unlisted for an --orphan reader keeps the id it reads", async () => {
    const bkt = loggingBucket();
    const orphan: CompletedOperation = {
      logicalId: 'O',
      changeType: 'CREATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: '/app/o',
      properties: { Type: 'String', Value: 'bkt-new' },
    };
    const state: Record<string, ResourceState> = {
      Res: { ...res.current },
      Bkt: { ...bkt.current },
      O: record('/app/o', { Type: 'String', Value: 'bkt-new' }, { resourceType: SSM, dependencies: ['Bkt'] }),
    };
    await replayRollback([res.op, bkt.op, orphan], state, 'S', ctx, {
      ...segmentCleanupOptions(true, host()),
      orphanLogicalIds: new Set(['O']),
    });
    expect(calls).not.toContain('delete Bkt bkt-new');
    expect(calls).not.toContain('delete Res name-2');
    expect(keptFor('name-2', 'Bkt')).toBe(true);
  });

  it("a moved-off id whose own delete fails, unlisted, keeps the id it reads", async () => {
    reverted.set('R2', 'r2-1');
    const r2 = moved('R2', 'r2-1', 'r2-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r2-2' ? 'name-2' : 'name-1' }), {
      dependencies: ['Res'],
      noEchoLeaves: [['Secret']],
    });
    failDelete.add('R2 r2-2');
    const state = { Res: { ...res.current }, R2: { ...r2.current } };
    await replayRollback([res.op, r2.op], state, 'S', ctx, segmentCleanupOptions(true, host()));
    expect(calls).toContain('delete R2 r2-2');
    expect(calls).not.toContain('delete Res name-2');
    expect(keptFor('name-2', 'R2')).toBe(true);
  });

  it('a moved-off id kept unlisted for its own reader keeps the id it reads', async () => {
    reverted.set('R2', 'r2-1');
    reverted.set('R3', 'r3-1');
    const r2 = moved('R2', 'r2-1', 'r2-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r2-2' ? 'name-2' : 'name-1' }), {
      dependencies: ['Res'],
      noEchoLeaves: [['Secret']],
    });
    // R3's moved-off copy, Retain-kept, reads R2's.
    const r3 = moved('R3', 'r3-1', 'r3-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r3-2' ? 'r2-2' : 'r2-1' }), {
      dependencies: ['R2'],
      updateReplacePolicy: 'Retain',
    });
    const state = { Res: { ...res.current }, R2: { ...r2.current }, R3: { ...r3.current } };
    await replayRollback([res.op, r2.op, r3.op], state, 'S', ctx, segmentCleanupOptions(true, host()));
    expect(calls).not.toContain('delete R2 r2-2');
    expect(calls).not.toContain('delete Res name-2');
    expect(keptFor('name-2', 'R2')).toBe(true);
  });

  it("a copy Retain keeps holds no replacement's new copy it reads, as in CloudFormation", async () => {
    reverted.set('R2', 'r2-1');
    const x = replaced(
      'X',
      SSM,
      record('x-old', { Type: 'String', Value: 'a' }, { resourceType: SSM }),
      record('x-new', { Type: 'String', Value: 'b' }, { resourceType: SSM })
    );
    const r2 = moved('R2', 'r2-1', 'r2-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r2-2' ? 'x-new' : 'x-old' }), {
      dependencies: ['X'],
      updateReplacePolicy: 'Retain',
    });
    const state: Record<string, ResourceState> = {
      X: record('x-new', { Type: 'String', Value: 'b' }, { resourceType: SSM }),
      R2: { ...r2.current },
    };
    await replayRollback([x, r2.op], state, 'S', ctx, segmentCleanupOptions(true, host()));
    expect(calls).not.toContain('delete R2 r2-2');
    expect(calls).toContain('delete X x-new');
  });

  it("an unlistable new copy is kept, untracked, while an unrecorded left-live copy reads it", async () => {
    const noEcho = { noEchoLeaves: [['Secret']] };
    const x = replaced(
      'X',
      CR,
      record('x-old', { ServiceToken: TOKEN, V: 'a' }, noEcho),
      record('x-new', { ServiceToken: TOKEN, V: 'b' }, noEcho)
    );
    const old = record('bkt-old', { Logging: 'x-old' }, { resourceType: S3, dependencies: ['X'] });
    const cur = record('bkt-new', { Logging: 'x-new' }, { resourceType: S3, dependencies: ['X'] });
    failDelete.add('Bkt bkt-new');
    const state: Record<string, ResourceState> = {
      X: record('x-new', { ServiceToken: TOKEN, V: 'b' }, noEcho),
      Bkt: { ...cur },
    };
    const events: Array<{ eventType: string; logicalId?: string; reason?: string }> = [];
    ctx.recordEvent = (e) => void events.push(e as never);
    await replayRollback([x, replaced('Bkt', S3, old, cur)], state, 'S', ctx, segmentCleanupOptions(true, host()));
    expect(calls).toContain('delete Bkt bkt-new');
    expect(calls).not.toContain('delete X x-new');
    // The kept copy's op ends with its own terminal event, naming the keep.
    expect(
      events.some(
        (e) =>
          e.eventType === 'ROLLBACK_RESOURCE_SUCCEEDED' &&
          e.logicalId === 'X' &&
          e.reason?.includes('was not deleted') === true
      )
    ).toBe(true);
    expect(
      printed.warn.some((l) => l.includes('Bkt, left in AWS by this rollback without a record, still uses it'))
    ).toBe(true);
  });

  for (const kept of [false, true]) {
    it(`an unlistable new copy an unlisted moved-off id reads is ${kept ? 'kept once the cleanup keeps that id' : 'deleted after the cleanup deletes that id'}`, async () => {
      const noEcho = { noEchoLeaves: [['Secret']] };
      reverted.set('R2', 'r2-1');
      reverted.set('R3', 'r3-1');
      const x = replaced(
        'X',
        CR,
        record('x-old', { ServiceToken: TOKEN, V: 'a' }, noEcho),
        record('x-new', { ServiceToken: TOKEN, V: 'b' }, noEcho)
      );
      const r2 = moved('R2', 'r2-1', 'r2-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r2-2' ? 'x-new' : 'x-old' }), {
        dependencies: ['X'],
        ...noEcho,
      });
      // R3's Retain-kept moved-off copy reads R2's, so the cleanup keeps r2-2.
      const r3 = moved('R3', 'r3-1', 'r3-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r3-2' ? 'r2-2' : 'r2-1' }), {
        dependencies: ['R2'],
        updateReplacePolicy: 'Retain',
      });
      const state: Record<string, ResourceState> = {
        X: record('x-new', { ServiceToken: TOKEN, V: 'b' }, noEcho),
        R2: { ...r2.current },
        ...(kept && { R3: { ...r3.current } }),
      };
      await replayRollback([x, r2.op, ...(kept ? [r3.op] : [])], state, 'S', ctx, segmentCleanupOptions(true, host()));
      expect(calls.includes('delete R2 r2-2')).toBe(!kept);
      expect(calls.includes('delete X x-new')).toBe(!kept);
      expect(printed.warn.some((l) => l.includes('left in AWS by this rollback without a record'))).toBe(kept);
    });
  }

  it("a new copy waiting for the cleanup holds the moved-off id it reads (Codex hole 1)", async () => {
    const noEcho = { noEchoLeaves: [['Secret']] };
    reverted.set('R2', 'r2-1');
    reverted.set('R3', 'r3-1');
    reverted.set('Y', 'y-1');
    // X's new copy reads Y's forward id; Y's revert moves Y off it.
    const x = replaced(
      'X',
      CR,
      record('x-old', { ServiceToken: TOKEN, V: 'y-1' }, { ...noEcho, dependencies: ['Y'] }),
      record('x-new', { ServiceToken: TOKEN, V: 'y-2' }, { ...noEcho, dependencies: ['Y'] })
    );
    const y = moved('Y', 'y-1', 'y-2', (id) => ({ ServiceToken: TOKEN, Name: id }));
    const r2 = moved('R2', 'r2-1', 'r2-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r2-2' ? 'x-new' : 'x-old' }), {
      dependencies: ['X'],
      ...noEcho,
    });
    const r3 = moved('R3', 'r3-1', 'r3-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r3-2' ? 'r2-2' : 'r2-1' }), {
      dependencies: ['R2'],
      updateReplacePolicy: 'Retain',
    });
    const state: Record<string, ResourceState> = {
      Y: { ...y.current },
      X: record('x-new', { ServiceToken: TOKEN, V: 'y-2' }, { ...noEcho, dependencies: ['Y'] }),
      R2: { ...r2.current },
      R3: { ...r3.current },
    };
    await replayRollback([y.op, x, r2.op, r3.op], state, 'S', ctx, segmentCleanupOptions(true, host()));
    expect(calls).not.toContain('delete X x-new');
    expect(calls).not.toContain('delete Y y-2');
  });

  for (const sameType of [false, true]) {
    it(`a moved-off id kept because a record of ${sameType ? 'its own' : 'another'} type names it still holds a new copy it reads (Codex hole 3)`, async () => {
      const noEcho = { noEchoLeaves: [['Secret']] };
      reverted.set('R2', 'r2-1');
      const x = replaced(
        'X',
        CR,
        record('x-old', { ServiceToken: TOKEN, V: 'a' }, noEcho),
        record('x-new', { ServiceToken: TOKEN, V: 'b' }, noEcho)
      );
      const r2 = moved('R2', 'r2-1', 'r2-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r2-2' ? 'x-new' : 'x-old' }), {
        dependencies: ['X'],
        ...noEcho,
      });
      const state: Record<string, ResourceState> = {
        X: record('x-new', { ServiceToken: TOKEN, V: 'b' }, noEcho),
        R2: { ...r2.current },
        P: record('r2-2', { Type: 'String', Value: 'v' }, { resourceType: sameType ? CR : SSM }),
      };
      await replayRollback([x, r2.op], state, 'S', ctx, segmentCleanupOptions(true, host()));
      // The other record's properties do not show what R2's handler made under r2-2 reads.
      expect(calls).not.toContain('delete R2 r2-2');
      expect(calls).not.toContain('delete X x-new');
    });
  }

  for (const kept of [false, true]) {
    it(`an unlistable new copy a listed moved-off id reads is ${kept ? 'kept when the cleanup keeps that id' : 'deleted after the cleanup deletes it'} (Codex hole 4)`, async () => {
      const noEcho = { noEchoLeaves: [['Secret']] };
      reverted.set('R2', 'r2-1');
      reverted.set('R3', 'r3-1');
      const x = replaced(
        'X',
        CR,
        record('x-old', { ServiceToken: TOKEN, V: 'a' }, noEcho),
        record('x-new', { ServiceToken: TOKEN, V: 'b' }, noEcho)
      );
      // Listable: R2 has no NoEcho value, so its moved-off id is listed while queued.
      const r2 = moved('R2', 'r2-1', 'r2-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r2-2' ? 'x-new' : 'x-old' }), {
        dependencies: ['X'],
      });
      const r3 = moved('R3', 'r3-1', 'r3-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r3-2' ? 'r2-2' : 'r2-1' }), {
        dependencies: ['R2'],
        updateReplacePolicy: 'Retain',
      });
      const state: Record<string, ResourceState> = {
        X: record('x-new', { ServiceToken: TOKEN, V: 'b' }, noEcho),
        R2: { ...r2.current },
        ...(kept && { R3: { ...r3.current } }),
      };
      await replayRollback([x, r2.op, ...(kept ? [r3.op] : [])], state, 'S', ctx, segmentCleanupOptions(true, host()));
      expect(calls.includes('delete R2 r2-2')).toBe(!kept);
      expect(calls.includes('delete X x-new')).toBe(!kept);
      expect(printed.warn.some((l) => l.includes('R2, a moved-off id this rollback keeps listed'))).toBe(kept);
    });
  }

  it('a re-adopt refused for a copy left live without a record says so, not that it stays on every re-run', async () => {
    const noEcho = { noEchoLeaves: [['Secret']] };
    const old = record('x-old', { ServiceToken: TOKEN, V: 'a' }, noEcho);
    const cur = record('x-new', { ServiceToken: TOKEN, V: 'b' }, noEcho);
    const x: CompletedOperation = { ...replaced('X', CR, old, cur), oldResourceRetained: true };
    const bOld = record('bkt-old', { Logging: 'x-old' }, { resourceType: S3, dependencies: ['X'] });
    const bCur = record('bkt-new', { Logging: 'x-new' }, { resourceType: S3, dependencies: ['X'] });
    failDelete.add('Bkt bkt-new');
    const state: Record<string, ResourceState> = { X: { ...cur }, Bkt: { ...bCur } };
    const errors: string[] = [];
    const logged = logger.warn as unknown as { mock: { calls: unknown[][] } };
    await replayRollback([x, replaced('Bkt', S3, bOld, bCur)], state, 'S', ctx, segmentCleanupOptions(true, host()));
    errors.push(...logged.mock.calls.map((c) => String(c[0])));
    expect(calls).not.toContain('delete X x-new');
    const refusal = errors.find((l) => l.includes('Not re-adopting'));
    expect(refusal).toContain('Bkt, left in AWS by this rollback without a record, still uses it');
    expect(refusal).not.toContain('on every re-run');
  });

  it('a new copy a waiting copy reads waits for it, and both go once nothing holds the waiting one', async () => {
    const noEcho = { noEchoLeaves: [['Secret']] };
    reverted.set('R2', 'r2-1');
    const y = replaced(
      'Y',
      CR,
      record('y-old', { ServiceToken: TOKEN, V: 'a' }, noEcho),
      record('y-new', { ServiceToken: TOKEN, V: 'b' }, noEcho)
    );
    const x = replaced(
      'X',
      CR,
      record('x-old', { ServiceToken: TOKEN, V: 'y-old' }, { ...noEcho, dependencies: ['Y'] }),
      record('x-new', { ServiceToken: TOKEN, V: 'y-new' }, { ...noEcho, dependencies: ['Y'] })
    );
    const r2 = moved('R2', 'r2-1', 'r2-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r2-2' ? 'x-new' : 'x-old' }), {
      dependencies: ['X'],
      ...noEcho,
    });
    const state: Record<string, ResourceState> = {
      Y: record('y-new', { ServiceToken: TOKEN, V: 'b' }, noEcho),
      X: record('x-new', { ServiceToken: TOKEN, V: 'y-new' }, { ...noEcho, dependencies: ['Y'] }),
      R2: { ...r2.current },
    };
    await replayRollback([y, x, r2.op], state, 'S', ctx, segmentCleanupOptions(true, host()));
    expect(calls).toContain('delete R2 r2-2');
    expect(calls).toContain('delete X x-new');
    expect(calls).toContain('delete Y y-new');
    expect(calls.indexOf('delete X x-new')).toBeLessThan(calls.indexOf('delete Y y-new'));
    expect(printed.warn.some((l) => l.includes('left in AWS by this rollback without a record'))).toBe(false);
  });

  // Codex round 3: copies live and recorded nowhere that no leave-live site noted.
  const waitingX = (type: string, extra: Partial<ResourceState>) =>
    replaced(
      'X',
      type,
      record('x-old', { ServiceToken: TOKEN, V: 'y-1' }, { ...extra, resourceType: type, dependencies: ['Y'] }),
      record('x-new', { ServiceToken: TOKEN, V: 'y-2' }, { ...extra, resourceType: type, dependencies: ['Y'] })
    );
  const yMoved = () => moved('Y', 'y-1', 'y-2', (id) => ({ ServiceToken: TOKEN, Name: id }));
  const r2Reading = (extra: Partial<ResourceState>) =>
    moved('R2', 'r2-1', 'r2-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r2-2' ? 'x-new' : 'x-old' }), {
      dependencies: ['X'],
      ...extra,
    });

  it('an unverifiable new copy that could be listed but is not holds what it reads while it waits (Codex round 3, 1)', async () => {
    reverted.set('R2', 'r2-1');
    reverted.set('R3', 'r3-1');
    reverted.set('Y', 'y-1');
    const x = waitingX(S3, {});
    const y = yMoved();
    const r2 = r2Reading({ noEchoLeaves: [['Secret']] });
    const r3 = moved('R3', 'r3-1', 'r3-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r3-2' ? 'r2-2' : 'r2-1' }), {
      dependencies: ['R2'],
      updateReplacePolicy: 'Retain',
    });
    const state: Record<string, ResourceState> = {
      Y: { ...y.current },
      X: { ...x.previousState!, physicalId: 'x-new', properties: { ServiceToken: TOKEN, V: 'y-2' } },
      R2: { ...r2.current },
      R3: { ...r3.current },
    };
    await replayRollback([y.op, x, r2.op, r3.op], state, 'S', ctx, segmentCleanupOptions(true, host()));
    expect(calls).not.toContain('delete X x-new');
    expect(calls).not.toContain('delete Y y-2');
  });

  it('a listed moved-off id a record of the same id holds stays a reader of the copy it reads (Codex round 3, 2)', async () => {
    const noEcho = { noEchoLeaves: [['Secret']] };
    reverted.set('R2', 'r2-1');
    const x = replaced(
      'X',
      CR,
      record('x-old', { ServiceToken: TOKEN, V: 'a' }, noEcho),
      record('x-new', { ServiceToken: TOKEN, V: 'b' }, noEcho)
    );
    const r2 = r2Reading({});
    const state: Record<string, ResourceState> = {
      X: record('x-new', { ServiceToken: TOKEN, V: 'b' }, noEcho),
      R2: { ...r2.current },
      P: record('r2-2', { Type: 'String', Value: 'v' }),
    };
    await replayRollback([x, r2.op], state, 'S', ctx, segmentCleanupOptions(true, host()));
    expect(calls).not.toContain('delete R2 r2-2');
    expect(calls).not.toContain('delete X x-new');
  });

  it('a waiting copy another record now names stays a reader of what it reads (Codex round 3, 3)', async () => {
    const noEcho = { noEchoLeaves: [['Secret']] };
    reverted.set('R2', 'r2-1');
    reverted.set('Y', 'y-1');
    const x = waitingX(CR, noEcho);
    const y = yMoved();
    const r2 = r2Reading(noEcho);
    const state: Record<string, ResourceState> = {
      Y: { ...y.current },
      X: record('x-new', { ServiceToken: TOKEN, V: 'y-2' }, { ...noEcho, dependencies: ['Y'] }),
      R2: { ...r2.current },
    };
    // Another logical id's record of the same type comes to name x-new while X waits.
    const realUpdate = (ctx.providerRegistry.getProviderFor({ resourceType: CR }) as { provider: { update: (...a: unknown[]) => unknown } }).provider;
    const update = realUpdate.update;
    realUpdate.update = vi.fn(async (...args: unknown[]) => {
      if (args[0] === 'R2') state['P'] = record('x-new', { ServiceToken: TOKEN, V: 'other' }, noEcho);
      return update(...args);
    });
    await replayRollback([y.op, x, r2.op], state, 'S', ctx, segmentCleanupOptions(true, host()));
    expect(calls).not.toContain('delete Y y-2');
  });

  it('an interrupt flush keeps an unlistable new copy an unlisted moved-off id still queued reads', async () => {
    const noEcho = { noEchoLeaves: [['Secret']] };
    reverted.set('R2', 'r2-1');
    const x = replaced(
      'X',
      CR,
      record('x-old', { ServiceToken: TOKEN, V: 'a' }, noEcho),
      record('x-new', { ServiceToken: TOKEN, V: 'b' }, noEcho)
    );
    const r2 = moved('R2', 'r2-1', 'r2-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r2-2' ? 'x-new' : 'x-old' }), {
      dependencies: ['X'],
      ...noEcho,
    });
    const state: Record<string, ResourceState> = {
      X: record('x-new', { ServiceToken: TOKEN, V: 'b' }, noEcho),
      R2: { ...r2.current },
    };
    // Interrupted once R2's revert queued r2-2, before X's split delete step.
    await replayRollback([x, r2.op], state, 'S', ctx, {
      ...segmentCleanupOptions(true, host()),
      isInterrupted: () => calls.includes('update R2 r2-2'),
    });
    expect(calls).toContain('update R2 r2-2');
    expect(calls).not.toContain('delete R2 r2-2');
    expect(calls).not.toContain('delete X x-new');
    expect(printed.warn.some((l) => l.includes('R2, left in AWS by this rollback without a record'))).toBe(true);
  });

  it("a newer segment's failed re-create leftover keeps the id an older segment moved off", async () => {
    // The newer deploy replaced W, whose old configuration (the older deploy's) reads name-2.
    const old = record('w-old', { Up: 'name-2' }, { resourceType: SSM, dependencies: ['Res'] });
    const cur = record('w-new', { Up: 'name-2', V: '2' }, { resourceType: SSM, dependencies: ['Res'] });
    const w: CompletedOperation = { ...replaced('W', SSM, old, cur), oldDeletedBeforeCreate: true };
    failDelete.add('W w-made');
    recreateFails.add('W');
    const state: Record<string, ResourceState> = { Res: { ...res.current }, W: { ...cur } };
    const shared = host();
    await replayRollback([w], state, 'S', ctx, segmentCleanupOptions(true, shared)).catch(() => undefined);
    await replayRollback([res.op], state, 'S', ctx, segmentCleanupOptions(true, shared));
    expect(calls).toContain('delete W w-made');
    expect(state.Res.physicalId).toBe('name-1');
    expect(calls).not.toContain('delete Res name-2');
  });

  it("an unlisted moved-off copy a left-live copy keeps holds a replacement's new copy it reads", async () => {
    reverted.set('R', 'r-1');
    reverted.set('R2', 'r2-1');
    const x = replaced(
      'X',
      SSM,
      record('x-old', { Type: 'String', Value: 'a' }, { resourceType: SSM }),
      record('x-new', { Type: 'String', Value: 'b' }, { resourceType: SSM })
    );
    // NoEcho R, unlisted, reads X's new copy; R2's Retain-kept copy reads R's forward id.
    const r = moved('R', 'r-1', 'r-fwd', (id) => ({ ServiceToken: TOKEN, Up: id === 'r-fwd' ? 'x-new' : 'x-old' }), {
      dependencies: ['X'],
      noEchoLeaves: [['Secret']],
    });
    const r2 = moved('R2', 'r2-1', 'r2-2', (id) => ({ ServiceToken: TOKEN, Up: id === 'r2-2' ? 'r-fwd' : 'r-1' }), {
      dependencies: ['R'],
      updateReplacePolicy: 'Retain',
    });
    const state: Record<string, ResourceState> = {
      X: record('x-new', { Type: 'String', Value: 'b' }, { resourceType: SSM }),
      R: { ...r.current },
      R2: { ...r2.current },
    };
    await replayRollback([x, r.op, r2.op], state, 'S', ctx, segmentCleanupOptions(true, host()));
    expect(calls).not.toContain('delete R r-fwd');
    expect(calls).not.toContain('delete X x-new');
  });

  it('nothing left live reads the id: the cleanup still deletes it', async () => {
    const bkt = loggingBucket();
    const state = { Res: { ...res.current }, Bkt: { ...bkt.current } };
    await replayRollback([res.op, bkt.op], state, 'S', ctx, segmentCleanupOptions(true, host()));
    expect(calls).toContain('delete Bkt bkt-new');
    expect(calls).toContain('delete Res name-2');
  });

  it('a replay that throws after a confirmed delete still writes that copy\'s stamp', async () => {
    const created = (logicalId: string): CompletedOperation =>
      ({ logicalId, changeType: 'CREATE', resourceType: SSM, provisionedBy: 'sdk', physicalId: `${logicalId}-1`, properties: {}, reads: [] }) as CompletedOperation;
    const state = {
      P: record('P-1', {}, { resourceType: SSM }),
      Q: record('Q-1', {}, { resourceType: SSM }),
    };
    const stamped: string[] = [];
    const replay = replayRollback([created('Q'), created('P')], state, 'S', ctx, {
      ...segmentCleanupOptions(true, host()),
      recordCopyDeleted: async (op) => {
        stamped.push(op.logicalId);
      },
      isInterrupted: () => {
        if (calls.length > 0) throw new Error('boom after the first delete');
        return false;
      },
    });
    await expect(replay).rejects.toThrow('boom');
    expect(calls).toHaveLength(1);
    expect(stamped).toEqual([calls[0]!.split(' ')[1]]);
  });
});

describe('a left-live reader in the new-copy verdicts (#9651)', () => {
  const copy = record('x-new', { Type: 'String', Value: 'b' }, { resourceType: SSM });
  const readers = (extra: Partial<NewCopyReaders>): NewCopyReaders => ({
    blocking: [],
    settled: ['L'],
    recordSuperseded: () => undefined,
    ...extra,
  });

  it('keeps a create-first reversal’s new copy listed', () => {
    expect(reversalVerdict(readers({ settledLeftLive: ['L'] }), copy, false)).toEqual({
      kind: 'proceed',
      keptListed: true,
    });
  });

  it('holds a delete-first reversal for good: no re-run frees a copy left in AWS', () => {
    expect(reversalVerdict(readers({ settledLeftLive: ['L'] }), copy, true)).toEqual({
      kind: 'held',
      holders: ['L'],
    });
  });

  it('names why it holds', () => {
    expect(settledReadersWhy(readers({ settledLeftLive: ['L'] }))).toBe(
      'whose copy this rollback leaves in AWS without tracking it'
    );
  });

  it('counts a left-live copy by its dependency, never an attempt or a saved read', () => {
    const queue = {
      pending: [],
      leftLiveReaders: [
        { logicalId: 'L', record: record('l', {}, { dependencies: ['X'] }) },
        { logicalId: 'Other', record: record('o', { Up: 'x-new' }) },
        { logicalId: 'A', attempt: true as const, record: record('a', { Up: 'x-new' }, { dependencies: ['X'] }) },
        { logicalId: 'S', saved: true as const, record: record('', { reads: 'x' }, { dependencies: ['X'] }) },
        { logicalId: 'X', record: record('x', {}, { dependencies: ['X'] }) },
      ],
    };
    expect(leftLiveCopyReaders(queue, { logicalId: 'X', physicalId: 'x-new', resourceType: 'AWS::SSM::Parameter' })).toEqual({ leftLive: ['L'], queued: [], attempting: [] });
  });
});
