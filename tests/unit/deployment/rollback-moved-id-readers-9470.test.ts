/**
 * go-to-k/cdkd#9470: the moved-id cleanup deletes the id a custom resource's revert moved off only
 * while no live resource still reads it: a record in state (an `--orphan` reader, a failed revert),
 * a listed copy, or a created resource `--orphan` or `Retain` left in AWS, in this segment or a
 * newer one.
 *
 * NoReaderOnDeletedId (CdkdMovedIdCleanup.tla) -> every "keeps the id" case, one per reader source.
 * NoNeedlessKeep (CdkdMovedIdCleanup.tla) -> "deletes the id once the reader is reverted off it".
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  movedIdReaders,
  segmentCleanupOptions,
} from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../../../src/types/state.js';
import type { ResourceUpdateResult } from '../../../src/types/resource.js';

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
const SSM = 'AWS::SSM::Parameter';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
const OLD_PROPS = { ServiceToken: TOKEN, Name: 'name-1' };
const NEW_PROPS = { ServiceToken: TOKEN, Name: 'name-2' };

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

const reader = (value: string, extra: Partial<ResourceState> = {}): ResourceState =>
  record('/app/m', { Type: 'String', Value: value }, { resourceType: SSM, dependencies: ['Res'], ...extra });

/** `Res` moved from name-1 to name-2 in the failed deploy. */
const movedOp: CompletedOperation = {
  logicalId: 'Res',
  changeType: 'UPDATE',
  resourceType: CR,
  provisionedBy: 'sdk',
  physicalId: 'name-2',
  properties: NEW_PROPS,
  previousState: record('name-1', OLD_PROPS),
  previousResourceType: CR,
  oldResourceRetained: false,
  oldDeletedBeforeCreate: false,
  wasReplaced: true,
  oldPhysicalIdLeftForCleanup: true,
};

/** `M` moved its `Value` onto `Res`'s new id after it. */
const readerOp: CompletedOperation = {
  logicalId: 'M',
  changeType: 'UPDATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId: '/app/m',
  properties: { Type: 'String', Value: 'name-2' },
  previousState: reader('name-1'),
  wasReplaced: false,
};

/** `N` was created by the failed deploy, reading `Res`'s new id. */
const createdOp: CompletedOperation = {
  logicalId: 'N',
  changeType: 'CREATE',
  resourceType: SSM,
  provisionedBy: 'sdk',
  physicalId: '/app/n',
  properties: { Type: 'String', Value: 'name-2' },
};

describe('the moved-id cleanup keeps an id a live resource still reads (#9470)', () => {
  let calls: string[];
  let failReader: boolean;
  let ctx: RollbackExecutorContext;
  let recorded: Record<string, unknown>[];

  beforeEach(() => {
    calls = [];
    printed.warn.length = 0;
    failReader = false;
    recorded = [];
    const provider = {
      create: vi.fn(async (logicalId: string) => {
        calls.push(`create ${logicalId}`);
        return { physicalId: `/app/${logicalId.toLowerCase()}-old`, attributes: {} };
      }),
      update: vi.fn(async (logicalId: string, physicalId: string): Promise<ResourceUpdateResult> => {
        calls.push(`update ${logicalId} ${physicalId}`);
        if (logicalId === 'M' && failReader) throw new Error('AccessDenied: ssm:PutParameter');
        if (logicalId === 'Dep') {
          return { physicalId: 'dep-1', wasReplaced: true, oldPhysicalIdLeftForCleanup: true };
        }
        if (logicalId !== 'Res') return { physicalId, wasReplaced: false };
        return {
          physicalId: 'name-1',
          wasReplaced: true,
          oldPhysicalIdLeftForCleanup: true,
          attributes: { Arn: 'arn:aws:thing:::handle-1' },
        };
      }),
      delete: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`delete ${logicalId} ${physicalId}`);
        return undefined;
      }),
    };
    ctx = {
      region: 'us-east-1',
      logger,
      recordEvent: (event) => {
        recorded.push(event as unknown as Record<string, unknown>);
      },
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  const deletedMovedId = (): boolean => calls.includes('delete Res name-2');
  const keptWarning = (who: string): boolean =>
    printed.warn.some(
      (l) => l.includes('moved off (name-2) is not sent a Delete') && l.includes(`${who} still read`)
    );

  async function replay(
    ops: CompletedOperation[],
    state: Record<string, ResourceState>,
    opts: { orphan?: string[]; host?: Pick<StackState, 'supersededResources'>; record?: boolean } = {}
  ) {
    const host = opts.host ?? {};
    const cleanup = segmentCleanupOptions(true, host);
    const outcome = await replayRollback(ops, state, 'S', ctx, {
      ...(opts.record === false
        ? { movedIdCleanups: { ...cleanup.movedIdCleanups!, onSuperseded: undefined } }
        : cleanup),
      orphanLogicalIds: new Set(opts.orphan ?? []),
    });
    return { outcome, host };
  }

  it('keeps the id an --orphan reader still names, listed for the next deploy', async () => {
    const state = { Res: record('name-2', NEW_PROPS), M: reader('name-2') };
    const { host } = await replay([movedOp, readerOp], state, { orphan: ['M'] });
    expect(deletedMovedId()).toBe(false);
    expect(keptWarning('M')).toBe(true);
    expect(state.Res.physicalId).toBe('name-1');
    expect(host.supersededResources?.map((e) => e.state.physicalId)).toEqual(['name-2']);
  });

  it('keeps the id a reader whose revert failed still names', async () => {
    failReader = true;
    const state = { Res: record('name-2', NEW_PROPS), M: reader('name-2') };
    await replay([movedOp, readerOp], state);
    expect(calls).toContain('update M /app/m');
    expect(deletedMovedId()).toBe(false);
    expect(keptWarning('M')).toBe(true);
  });

  it('deletes the id once the reader is reverted off it', async () => {
    const state = { Res: record('name-2', NEW_PROPS), M: reader('name-2') };
    const { host } = await replay([movedOp, readerOp], state);
    expect(state.M.properties['Value']).toBe('name-1');
    expect(deletedMovedId()).toBe(true);
    expect(printed.warn.some((l) => l.includes('still read'))).toBe(false);
    expect(host.supersededResources ?? []).toEqual([]);
  });

  it('deletes the id a record names without reading Res', async () => {
    const state = {
      Res: record('name-2', NEW_PROPS),
      Other: reader('name-2', { dependencies: [] }),
    };
    await replay([movedOp], state);
    expect(deletedMovedId()).toBe(true);
  });

  it('keeps the id a listed copy still names', async () => {
    const listed: SupersededResourceRecord = {
      logicalId: 'M',
      supersededAt: 1,
      state: reader('name-2', { physicalId: '/app/m-old' }),
    };
    const state = { Res: record('name-2', NEW_PROPS) };
    const { host } = await replay([movedOp], state, { host: { supersededResources: [listed] } });
    expect(deletedMovedId()).toBe(false);
    expect(keptWarning('M')).toBe(true);
    expect(host.supersededResources?.map((e) => e.state.physicalId).sort()).toEqual([
      '/app/m-old',
      'name-2',
    ]);
  });

  it('keeps the id a created resource --orphan left in AWS still names', async () => {
    const state: Record<string, ResourceState> = {
      Res: record('name-2', NEW_PROPS),
      N: reader('name-2', { physicalId: '/app/n' }),
    };
    await replay([movedOp, createdOp], state, { orphan: ['N'] });
    expect(state['N']).toBeUndefined();
    expect(deletedMovedId()).toBe(false);
    expect(keptWarning('N')).toBe(true);
  });

  it('keeps the id a created resource Retain left in AWS still names', async () => {
    const state: Record<string, ResourceState> = {
      Res: record('name-2', NEW_PROPS),
      N: reader('name-2', { physicalId: '/app/n', deletionPolicy: 'Retain' }),
    };
    await replay([movedOp, createdOp], state);
    expect(state['N']).toBeUndefined();
    expect(calls).not.toContain('delete N /app/n');
    expect(deletedMovedId()).toBe(false);
    expect(keptWarning('N')).toBe(true);
  });

  it("keeps the id a newer segment's --orphan left in AWS still names", async () => {
    const host: Pick<StackState, 'supersededResources'> = {};
    const state: Record<string, ResourceState> = {
      Res: record('name-2', NEW_PROPS),
      N: reader('name-2', { physicalId: '/app/n' }),
    };
    await replay([createdOp], state, { orphan: ['N'], host });
    expect(state['N']).toBeUndefined();
    await replay([movedOp], state, { host });
    expect(deletedMovedId()).toBe(false);
    expect(keptWarning('N')).toBe(true);
  });

  it("a failed op's revert keeps the id a listed copy names, through its own queue", async () => {
    const failed: FailedOperation = {
      logicalId: 'Res',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'name-2',
      previousState: record('name-2', OLD_PROPS),
    };
    const listed: SupersededResourceRecord = {
      logicalId: 'M',
      supersededAt: 1,
      state: reader('name-2', { physicalId: '/app/m-old' }),
    };
    const host: Pick<StackState, 'supersededResources'> = { supersededResources: [listed] };
    const state = { Res: record('name-2', NEW_PROPS) };
    await replayFailedOperations([failed], state, 'S', ctx, segmentCleanupOptions(false, host));
    expect(calls).toContain('update Res name-2');
    expect(state.Res.physicalId).toBe('name-1');
    expect(deletedMovedId()).toBe(false);
    expect(keptWarning('M')).toBe(true);
  });

  it('keeps the id an --orphan reader of an attribute the revert changed still names', async () => {
    const state = {
      Res: record('name-2', NEW_PROPS, { attributes: { Arn: 'arn:aws:thing:::handle-2' } }),
      M: reader('arn:aws:thing:::handle-2'),
    };
    const op = {
      ...movedOp,
      previousState: record('name-1', OLD_PROPS, { attributes: { Arn: 'arn:aws:thing:::handle-1' } }),
    };
    await replay([op, { ...readerOp, properties: { Value: 'arn:aws:thing:::handle-2' } }], state, {
      orphan: ['M'],
    });
    expect(state.Res.attributes?.['Arn']).toBe('arn:aws:thing:::handle-1');
    expect(deletedMovedId()).toBe(false);
    expect(keptWarning('M')).toBe(true);
  });

  it("keeps the id a replacement's new copy that Retain leaves in AWS still names", async () => {
    const replacedOp: CompletedOperation = {
      logicalId: 'B',
      changeType: 'UPDATE',
      resourceType: SSM,
      provisionedBy: 'sdk',
      physicalId: '/app/b-new',
      properties: { Type: 'String', Value: 'name-2' },
      previousState: reader('name-1', { physicalId: '/app/b-old' }),
      previousResourceType: SSM,
      oldResourceRetained: false,
      oldDeletedBeforeCreate: false,
      wasReplaced: true,
    };
    const state: Record<string, ResourceState> = {
      Res: record('name-2', NEW_PROPS),
      B: reader('name-2', { physicalId: '/app/b-new', updateReplacePolicy: 'Retain' }),
    };
    await replay([movedOp, replacedOp], state);
    expect(calls).toContain('create B');
    expect(calls).not.toContain('delete B /app/b-new');
    expect(state['B']?.physicalId).toBe('/app/b-old');
    expect(deletedMovedId()).toBe(false);
    expect(keptWarning('B')).toBe(true);
  });

  it("a failed-op segment keeps the id a newer segment's --orphan left in AWS still names", async () => {
    const host: Pick<StackState, 'supersededResources'> = {};
    const state: Record<string, ResourceState> = {
      Res: record('name-2', NEW_PROPS),
      N: reader('name-2', { physicalId: '/app/n' }),
    };
    await replay([createdOp], state, { orphan: ['N'], host });
    const failed: FailedOperation = {
      logicalId: 'Res',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'name-2',
      previousState: record('name-2', OLD_PROPS),
    };
    await replayFailedOperations([failed], state, 'S', ctx, segmentCleanupOptions(false, host));
    expect(state.Res.physicalId).toBe('name-1');
    expect(deletedMovedId()).toBe(false);
    expect(keptWarning('N')).toBe(true);
  });

  it("deletes a reader's own moved-off copy first, then the id it read", async () => {
    const readerMoved: CompletedOperation = {
      ...movedOp,
      logicalId: 'Dep',
      physicalId: 'dep-2',
      properties: { ServiceToken: TOKEN, Name: 'dep-2', Up: 'name-2' },
      previousState: record('dep-1', { ServiceToken: TOKEN, Name: 'dep-1', Up: 'name-1' }, { dependencies: ['Res'] }),
    };
    const state: Record<string, ResourceState> = {
      Res: record('name-2', NEW_PROPS),
      Dep: record('dep-2', readerMoved.properties!, { dependencies: ['Res'] }),
    };
    await replay([movedOp, readerMoved], state);
    expect(calls.filter((c) => c.startsWith('delete'))).toEqual(['delete Dep dep-2', 'delete Res name-2']);
    expect(printed.warn.some((l) => l.includes('still read'))).toBe(false);
  });

  for (const policy of ['Retain', 'Snapshot'] as const) {
    it(`keeps the id a dependent custom resource's moved-off copy kept by ${policy} still names`, async () => {
      const depProps = { ServiceToken: TOKEN, Name: 'dep-2', Up: 'name-2' };
      const depMoved: CompletedOperation = {
        ...movedOp,
        logicalId: 'Dep',
        physicalId: 'dep-2',
        properties: depProps,
        previousState: record(
          'dep-1',
          { ServiceToken: TOKEN, Name: 'dep-1', Up: 'name-1' },
          { dependencies: ['Res'], updateReplacePolicy: policy }
        ),
      };
      const state: Record<string, ResourceState> = {
        Res: record('name-2', NEW_PROPS),
        Dep: record('dep-2', depProps, { dependencies: ['Res'], updateReplacePolicy: policy }),
      };
      await replay([movedOp, depMoved], state);
      expect(state['Dep']?.physicalId).toBe('dep-1');
      expect(calls).not.toContain('delete Dep dep-2');
      expect(deletedMovedId()).toBe(false);
      expect(keptWarning('Dep')).toBe(true);
    });
  }

  it('names the id untracked when it cannot be listed', async () => {
    const state = { Res: record('name-2', NEW_PROPS), M: reader('name-2') };
    const { host } = await replay([movedOp, readerOp], state, { orphan: ['M'], record: false });
    expect(deletedMovedId()).toBe(false);
    expect(host.supersededResources ?? []).toEqual([]);
    expect(
      printed.warn.some(
        (l) => l.includes('M still reads it') && l.includes('It is no longer tracked by cdkd')
      )
    ).toBe(true);
    expect(
      recorded.some(
        (e) =>
          e['eventType'] === 'ROLLBACK_RESOURCE_SUCCEEDED' &&
          e['logicalId'] === 'Res' &&
          e['physicalId'] === 'name-2' &&
          String(e['reason']).includes('while M read it')
      )
    ).toBe(true);
  });
});

describe('movedIdReaders', () => {
  const listedRow = (logicalId: string, state: ResourceState): SupersededResourceRecord => ({
    logicalId,
    supersededAt: 1,
    state,
  });

  it('finds a reader by dependency and a property naming the id, inside a longer string', () => {
    const state = { Res: record('name-1', OLD_PROPS), M: reader('arn:x:name-2/y') };
    expect(movedIdReaders('Res', { physicalId: 'name-2' }, state, [], [])).toEqual(['M']);
  });

  it('skips the moved resource itself, its own listed copies and malformed records', () => {
    const state = {
      Res: record('name-1', { Note: 'name-2' }, { dependencies: ['Res'] }),
      Bad: null as unknown as ResourceState,
      NoDeps: reader('name-2', { dependencies: undefined as unknown as string[] }),
    };
    const listed = [listedRow('Res', record('name-2', NEW_PROPS, { dependencies: ['Res'] }))];
    expect(movedIdReaders('Res', { physicalId: 'name-2' }, state, listed, [])).toEqual([]);
  });

  it('merges every source, sorted and deduplicated', () => {
    const state = { M: reader('name-2') };
    const listed = [listedRow('M', reader('name-2')), listedRow('L', reader('name-2'))];
    const left = [{ logicalId: 'A', record: reader('name-2') }];
    expect(movedIdReaders('Res', { physicalId: 'name-2' }, state, listed, left)).toEqual(['A', 'L', 'M']);
  });

  it('matches the id anywhere in a property, a join with no separator included', () => {
    const state = { M: reader('prefixname-2'), L: reader('x:name-2:y'), O: reader('name-1') };
    expect(movedIdReaders('Res', { physicalId: 'name-2' }, state, [], [])).toEqual(['L', 'M']);
  });

  it('matches an attribute the revert changed at its path, anywhere in a reader', () => {
    const state = {
      Res: record('name-1', OLD_PROPS, {
        attributes: { Same: 'shared', Old: 'target-old', Endpoint: { Id: 'ep-1' }, 'Endpoint/Id': 'ep-2' },
      }),
      A: reader('arn:new'),
      S: reader('shared'),
      F: reader('true'),
      W: reader('flag=true'),
      V: reader('v2'),
      P: reader('xv2'),
      D: reader('123456'),
      E: reader('id-123456'),
      J: reader('\u6771\u4eac\u652f\u5e97'),
      T: reader('target-old'),
      Q: reader('ep-2'),
    };
    const moved = {
      physicalId: 'name-2',
      attributes: {
        Arn: 'arn:new',
        Same: 'shared',
        Flag: 'true',
        Ver: 'v2',
        Num: '123456',
        Branch: '\u6771\u4eac\u652f\u5e97',
        Target: 'target-old',
        'Endpoint/Id': 'ep-2',
        Endpoint: { Id: 'ep-2' },
      },
    };
    expect(movedIdReaders('Res', moved, state, [], [])).toEqual([
      'A', 'D', 'E', 'F', 'J', 'P', 'Q', 'T', 'V', 'W',
    ]);
  });

  it('matches a one-character changed attribute', () => {
    const state = { Res: record('name-1', OLD_PROPS), C: reader('id-2'), O: reader('id-x') };
    const moved = { physicalId: 'name-2', attributes: { Rev: '2' } };
    expect(movedIdReaders('Res', moved, state, [], [])).toEqual(['C']);
  });

  it('keeps array and object attribute paths apart', () => {
    const state = {
      Res: record('name-1', OLD_PROPS, { attributes: { Endpoints: { '0': 'endpoint-x' } } }),
      E: reader('endpoint-x'),
    };
    const moved = { physicalId: 'name-2', attributes: { Endpoints: ['endpoint-x'] } };
    expect(movedIdReaders('Res', moved, state, [], [])).toEqual(['E']);
  });

  it('matches a physical id of any script', () => {
    expect(
      movedIdReaders('Res', { physicalId: '\u6771\u4eac' }, { M: reader('x\u6771\u4eacy') }, [], [])
    ).toEqual(['M']);
  });

  it('reads nothing for an empty or blank id', () => {
    expect(movedIdReaders('Res', { physicalId: '' }, { M: reader('') }, [], [])).toEqual([]);
    expect(movedIdReaders('Res', { physicalId: ' ' }, { M: reader('a b') }, [], [])).toEqual([]);
  });
});
