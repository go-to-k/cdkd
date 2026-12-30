/**
 * go-to-k/cdkd#9435: a nested child's journal replays its segments newest
 * first with ONE run's moves and re-create evidence, across every parent
 * segment, as the stack's own `cdkd rollback` does. An in-place update whose
 * record names another copy no re-create of the run made is refused, and no
 * older segment of the child runs.
 *
 * The replay here is the REAL executor down to the provider's calls.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';

// Topics stand in for a type with an identity a re-run reads (#9741).
vi.mock('../../../src/deployment/recorded-identity-attributes.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/recorded-identity-attributes.js')>();
  return {
    ...actual,
    SURVIVOR_IDENTITY_ATTRIBUTES: { ...actual.SURVIVOR_IDENTITY_ATTRIBUTES, 'AWS::SNS::Topic': 'test' },
    DELETE_IDENTITY_ATTRIBUTES: { ...actual.DELETE_IDENTITY_ATTRIBUTES, 'AWS::SNS::Topic': 'test' },
    CREATE_RESPONSE_IDENTITY: { ...actual.CREATE_RESPONSE_IDENTITY, 'AWS::SNS::Topic': 'test' },
  };
});
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const l = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => l };
  return { getLogger: () => l };
});

/** What the kept access key check before each child save answers; empty: the real check. */
const mayStore = vi.hoisted(() => [] as boolean[]);
vi.mock('../../../src/deployment/retained-readoption.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/deployment/retained-readoption.js')>();
  return {
    ...real,
    displacedKeyRecorder: (...args: Parameters<typeof real.displacedKeyRecorder>) => {
      const check = real.displacedKeyRecorder(...args);
      return async (...given: Parameters<typeof check>) => mayStore.shift() ?? (await check(...given));
    },
  };
});

vi.mock('../../../src/deployment/rollback-executor.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/rollback-executor.js')>();
  return { ...actual, replayRollback: vi.fn(actual.replayRollback) };
});

import {
  revertNestedChildFromJournal,
  type NestedRevertRun,
} from '../../../src/deployment/nested-child-journal.js';
import { replayRollback } from '../../../src/deployment/rollback-executor.js';
import {
  previewNestedChildRevert,
  printRollbackPlanSegments,
} from '../../../src/cli/commands/rollback/preview.js';

const REGION = 'us-east-1';
const PARENT = 'Parent';
const CHILD = 'Parent~Child';
const TOPIC = 'AWS::SNS::Topic';
const LATER_IDENTITY = 'incarnation-later';
const BEFORE = 'arn:aws:sns:us-east-1:123456789012:child-topic-before-0001';
const RECREATED = 'arn:aws:sns:us-east-1:123456789012:child-topic-recreated-0002';

const topicRecord = (physicalId: string, displayName: string) => ({
  physicalId,
  resourceType: TOPIC,
  provisionedBy: 'sdk',
  properties: { DisplayName: displayName },
  // The re-created copy's record carries the identity its create returned (#9741).
  attributes: physicalId === LATER ? { test: LATER_IDENTITY } : {},
  dependencies: [],
});

const stateOf = (stackName: string, resources: Record<string, unknown>) => ({
  version: 10,
  stackName,
  region: REGION,
  resources,
  outputs: {},
  lastModified: 1,
});

const segment = (runId: string, operations: unknown[]): RollbackJournalSegment =>
  ({
    runId,
    timestamp: 1,
    reason: 'nested-pending-parent',
    initialDeploy: false,
    operations,
  }) as unknown as RollbackJournalSegment;

const LATER = 'arn:aws:sns:us-east-1:123456789012:child-topic-later-0003';
const inPlace = {
  logicalId: 'NestedTopic',
  changeType: 'UPDATE',
  resourceType: TOPIC,
  physicalId: BEFORE,
  provisionedBy: 'sdk',
  properties: { DisplayName: 'v2' },
  previousState: topicRecord(BEFORE, 'v1'),
  wasReplaced: false,
};

const created = {
  logicalId: 'NestedTopic',
  changeType: 'CREATE',
  resourceType: TOPIC,
  physicalId: LATER,
  provisionedBy: 'sdk',
  properties: { DisplayName: 'v0' },
};

const del = vi.fn(async () => undefined);
const calls: string[] = [];
const addRecreated = vi.fn(async () => {
  calls.push('evidence');
});
const create = vi.fn(async () => {
  calls.push('create');
  return { physicalId: RECREATED, attributes: {} };
});
const update = vi.fn(async (_logicalId: string, physicalId: string) => ({
  physicalId,
  wasReplaced: false,
  attributes: {},
}));

function harness(
  segments: RollbackJournalSegment[],
  runIds: string[] = ['r'],
  childMoves = new Map(),
  /** Every child state save after this many is refused as another process's record. */
  declineAfter = Infinity
) {
  let saves = 0;
  const child = topicRecord(LATER, 'v0');
  const states: Record<string, unknown> = {
    [PARENT]: stateOf(PARENT, {}),
    [CHILD]: stateOf(CHILD, { NestedTopic: child }),
  };
  const stateBackend = {
    getState: vi.fn(async (name: string) =>
      states[name] === undefined ? null : { state: structuredClone(states[name]), etag: 'e0' }
    ),
    listStacks: vi.fn(async () =>
      Object.keys(states).map((stackName) => ({ stackName, region: REGION }))
    ),
    loadRollbackJournal: vi.fn().mockResolvedValue({ segments }),
    saveState: vi.fn(async (name: string, _region: string, state: unknown) => {
      calls.push('state');
      if (name === CHILD && ++saves > declineAfter) throw new Error('precondition failed');
      states[name] = structuredClone(state);
      return 'e1';
    }),
    addRollbackJournalEvidence: addRecreated,
    readOwnStateWrite: vi.fn(async () => ({ kind: 'foreign' })),
    stackRef: (stack: string, region: string) => `${stack} (${region})`,
    loadCreateTokenLedger: vi.fn().mockResolvedValue(null),
    saveCreateTokenLedger: vi.fn().mockResolvedValue(undefined),
  };
  const ctx = {
    stateBackend,
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    },
    providerRegistry: {
      getProviderFor: () => ({ provider: { create, update, delete: del }, provisionedBy: 'sdk' }),
    },
    parentStackName: PARENT,
    parentRegion: REGION,
    accountId: '1',
    awsClients: {},
    stateBucket: 'b',
  };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return async (): Promise<unknown[]> => {
    const errors: unknown[] = [];
    for (const runId of runIds) {
      const run: NestedRevertRun = {
        runId,
        settled: new Map(),
        journaled: true,
        warnings: 0,
        childMoves,
      };
      await revertNestedChildFromJournal({
        ctx: ctx as never,
        logicalId: 'Child',
        childStackName: CHILD,
        region: REGION,
        run,
        logger: logger as never,
      }).catch((error: unknown) => errors.push(error));
    }
    return errors;
  };
}

beforeEach(() => {
  update.mockClear();
  del.mockClear();
  addRecreated.mockClear();
  calls.length = 0;
  mayStore.length = 0;
  create.mockClear();
  vi.mocked(replayRollback).mockClear();
});

describe("a nested child's segments share one run's evidence (#9435)", () => {
  it('the newer segment refuses its stale in-place update, and the older CREATE never runs', async () => {
    // Older segment: the CREATE of LATER; newer: an in-place update journaled on BEFORE, while the
    // record names LATER, which no re-create of this run made from BEFORE.
    const errors = await harness([segment('r', [created]), segment('r', [inPlace])])();
    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).toContain('1 of its operation(s) failed to revert');
    expect(update).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(vi.mocked(replayRollback)).toHaveBeenCalledTimes(1);
  });

  it('with no newer refusal the older CREATE deletes its copy, as on main', async () => {
    await harness([segment('r', [created])])();
    expect(del).toHaveBeenCalledTimes(1);
  });

  // A newer parent run's re-create of the child's old copy is evidence for an older run's update.
  it("a re-create in the child's newer parent run lets the older run's update revert its copy", async () => {
    const reversal = {
      logicalId: 'NestedTopic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: LATER,
      provisionedBy: 'sdk',
      properties: { DisplayName: 'v3' },
      previousState: topicRecord(BEFORE, 'v2'),
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
      oldResourceRetained: false,
    };
    const segments = [segment('r1', [inPlace]), segment('r2', [reversal])];
    const shared = await harness(segments, ['r2', 'r1'])();
    expect(shared).toEqual([]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[1]).toBe(RECREATED);
    // The re-create is saved on the child's segment it replayed, for a re-run after an interrupt.
    expect(addRecreated).toHaveBeenCalledWith(
      CHILD,
      REGION,
      {
        recreatedCopies: { NestedTopic: { [BEFORE]: RECREATED } },
        recreatedLinks: { NestedTopic: [{ from: BEFORE, to: RECREATED }] },
      },
      { timestamp: 1, runId: 'r2' }
    );
    // ...before the state save that records the copy.
    const afterCreate = calls.slice(calls.indexOf('create') + 1);
    expect(afterCreate.find((c) => c === 'evidence' || c === 'state')).toBe('evidence');
  });

  // The marks a child segment left must reach the journal before its drop, or the run stops (#9446).
  it('a child segment whose leftCopies cannot be saved stops the revert, so it is not dropped', async () => {
    const reversal = {
      logicalId: 'NestedTopic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: LATER,
      provisionedBy: 'sdk',
      properties: { DisplayName: 'v3' },
      previousState: topicRecord(BEFORE, 'v2'),
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
      oldResourceRetained: false,
    };
    addRecreated.mockImplementation(async (...args: unknown[]) => {
      if ('leftCopies' in (args[2] as object)) throw new Error('test: the journal write was refused');
    });
    // An earlier interrupted replay saved an outcome this one replaces.
    const stale = { ...segment('r', [reversal]), leftCopies: { NestedTopic: ['stale'] } };
    const errors = await harness([segment('r', [created]), stale])();
    expect(errors).toHaveLength(1);
    expect(addRecreated).toHaveBeenCalledWith(CHILD, REGION, { leftCopies: {} }, { timestamp: 1, runId: 'r' });
    expect(del).not.toHaveBeenCalledWith('NestedTopic', RECREATED, expect.anything(), expect.anything());
  });

  // A drop carries only saved re-create links: without this run's, the segment is kept (#9741).
  it("a child segment whose re-create links cannot be saved stops the revert, so it is not dropped", async () => {
    const reversal = {
      logicalId: 'NestedTopic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: LATER,
      provisionedBy: 'sdk',
      properties: { DisplayName: 'v3' },
      previousState: topicRecord(BEFORE, 'v2'),
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
      oldResourceRetained: false,
    };
    addRecreated.mockImplementation(async (...args: unknown[]) => {
      if ('recreatedLinks' in (args[2] as object)) throw new Error('test: the journal write was refused');
    });
    const errors = await harness([segment('r1', [inPlace]), segment('r2', [reversal])], ['r2', 'r1'])();
    expect(errors.some((e) => String(e).includes('which resources its revert re-created could not be saved'))).toBe(true);
    // No child state save records the re-created copy without its link.
    expect(calls.slice(calls.indexOf('create') + 1), 'a state save after the re-create').not.toContain('state');
    // The leftCopies write that precedes the drop never ran.
    expect(addRecreated).not.toHaveBeenCalledWith(CHILD, REGION, expect.objectContaining({ leftCopies: expect.anything() }), expect.anything());
  });

  // Another process took the child's record: this run saves no more evidence for it (#9446).
  it("once the child's state save is declined, no re-create evidence is saved", async () => {
    const reversal = {
      logicalId: 'NestedTopic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: LATER,
      provisionedBy: 'sdk',
      properties: { DisplayName: 'v3' },
      previousState: topicRecord(BEFORE, 'v2'),
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
      oldResourceRetained: false,
    };
    await harness([segment('r2', [reversal])], ['r2'], new Map(), 1)();
    expect(create).toHaveBeenCalledTimes(1);
    expect(addRecreated).not.toHaveBeenCalled();
  });

  it('a save the kept access key check stops writes no re-create evidence either', async () => {
    const reversal = {
      logicalId: 'NestedTopic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: LATER,
      provisionedBy: 'sdk',
      properties: { DisplayName: 'v3' },
      previousState: topicRecord(BEFORE, 'v2'),
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
      oldResourceRetained: false,
    };
    mayStore.push(true, ...Array<boolean>(20).fill(false));
    await harness([segment('r2', [reversal])], ['r2'])();
    expect(create).toHaveBeenCalledTimes(1);
    expect(calls.filter((c) => c === 'state')).toHaveLength(1);
    expect(addRecreated).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ recreatedCopies: expect.anything() }),
      expect.anything()
    );
  });

  // An interrupted child replay saved its re-create on this segment: the CREATE follows it.
  it("an older child segment's saved re-create loads, so its CREATE deletes the re-created copy", async () => {
    const carried = {
      ...segment('r', [{ ...created, physicalId: BEFORE }]),
      restoredMoves: { NestedTopic: { [BEFORE]: LATER } },
      recreatedCopies: { NestedTopic: { [BEFORE]: LATER } },
      recreatedLinks: { NestedTopic: [{ from: BEFORE, to: LATER, identity: LATER_IDENTITY }] },
    };
    await harness([carried as RollbackJournalSegment])();
    expect(del).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(del.mock.calls[0])).toContain(LATER);
  });

  it("an older child segment's saved re-create whose identity the record does not carry deletes nothing (#9741)", async () => {
    for (const links of [
      undefined,
      { NestedTopic: [{ from: BEFORE, to: LATER, identity: 'another-incarnation' }] },
    ]) {
      del.mockClear();
      const carried = {
        ...segment('r', [{ ...created, physicalId: BEFORE }]),
        restoredMoves: { NestedTopic: { [BEFORE]: LATER } },
        recreatedCopies: { NestedTopic: { [BEFORE]: LATER } },
        ...(links !== undefined && { recreatedLinks: links }),
      };
      const errors = await harness([carried as RollbackJournalSegment])();
      expect(del).not.toHaveBeenCalled();
      // The child keeps the step: the revert counts it as a failure, not a success to drop.
      expect(errors.map(String).join('\n')).toContain('failed to revert');
    }
  });

  it('the preview of a saved re-create shows the delete the run sends (#9446)', async () => {
    const preview = async (extra: Record<string, unknown>) => {
      const backend = {
        getState: vi.fn(async () => ({ state: stateOf(CHILD, { NestedTopic: topicRecord(LATER, 'v0') }) })),
        loadRollbackJournal: vi.fn().mockResolvedValue({
          segments: [{ ...segment('r', [{ ...created, physicalId: BEFORE }]), ...extra }],
        }),
      };
      return (await previewNestedChildRevert(backend as never, CHILD, REGION, 'r', false)).join('\n');
    };
    const moved = { restoredMoves: { NestedTopic: { [BEFORE]: LATER } } };
    const linked = await preview({
      ...moved,
      recreatedCopies: { NestedTopic: { [BEFORE]: LATER } },
      recreatedLinks: { NestedTopic: [{ from: BEFORE, to: LATER, identity: LATER_IDENTITY }] },
    });
    expect(linked).not.toContain('physical id changed');
    expect(await preview({ ...moved, recreatedCopies: { NestedTopic: { [BEFORE]: LATER } } })).toContain(
      'physical id changed'
    );
    expect(await preview(moved)).toContain('physical id changed');
  });

  // The parent popped its newer run before an interrupt: that run's child segment stays and still
  // binds the older one (#9446).
  it("a newer parent run's child segment the run does not replay still lends its saved re-create", async () => {
    const segments = [
      segment('r1', [{ ...created, physicalId: BEFORE }]),
      {
        ...segment('r2', []),
        recreatedCopies: { NestedTopic: { [BEFORE]: LATER } },
        recreatedLinks: { NestedTopic: [{ from: BEFORE, to: LATER, identity: LATER_IDENTITY }] },
      },
    ];
    await harness(segments as RollbackJournalSegment[], ['r1'])();
    expect(del).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(del.mock.calls[0])).toContain(LATER);
  });

  // A carried re-point move alone may be a held reversal's: the copy is not the CREATE's (#9446).
  it("an older child segment's carried move alone deletes nothing", async () => {
    const carried = {
      ...segment('r', [{ ...created, physicalId: BEFORE }]),
      restoredMoves: { NestedTopic: { [BEFORE]: LATER } },
    };
    await harness([carried as RollbackJournalSegment])();
    expect(del).not.toHaveBeenCalled();
  });

  it("the preview of the same two parent runs shows the older run's update reverted, as the run does", async () => {
    const reversal = {
      logicalId: 'NestedTopic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: LATER,
      provisionedBy: 'sdk',
      properties: { DisplayName: 'v3' },
      previousState: topicRecord(BEFORE, 'v2'),
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
      oldResourceRetained: false,
    };
    const segments = [segment('r1', [inPlace]), segment('r2', [reversal])];
    const backend = {
      getState: vi.fn(async () => ({
        state: stateOf(CHILD, { NestedTopic: topicRecord(LATER, 'v3') }),
      })),
      loadRollbackJournal: vi.fn().mockResolvedValue({ segments }),
    };
    const shared = new Map();
    const newer = await previewNestedChildRevert(backend as never, CHILD, REGION, 'r2', false, shared);
    const older = await previewNestedChildRevert(backend as never, CHILD, REGION, 'r1', false, shared);
    expect(newer.join('\n')).toContain('reverse-replace NestedTopic');
    expect(older.join('\n')).not.toContain('REFUSED');
    expect(older.join('\n')).toContain('NestedTopic');
  });

  // The parent's newer row is already reverted, so the run never replays that child segment and
  // its re-create is no evidence for the older one: the preview refuses, as the run does.
  it("the preview carries a child's re-create only from a parent row the run reverts", async () => {
    const reversal = {
      logicalId: 'NestedTopic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: LATER,
      provisionedBy: 'sdk',
      properties: { DisplayName: 'v3' },
      previousState: topicRecord(BEFORE, 'v2'),
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
      oldResourceRetained: false,
    };
    const childSegments = [segment('r1', [inPlace]), segment('r2', [reversal])];
    const row = (from: string, to: string) => ({
      logicalId: 'Child',
      changeType: 'UPDATE',
      resourceType: 'AWS::CloudFormation::Stack',
      provisionedBy: 'sdk',
      physicalId: 'child-arn',
      properties: { TemplateURL: to },
      previousState: {
        physicalId: 'child-arn',
        resourceType: 'AWS::CloudFormation::Stack',
        provisionedBy: 'sdk',
        properties: { TemplateURL: from },
        attributes: {},
        dependencies: [],
      },
    });
    const parentRecord = {
      physicalId: 'child-arn',
      resourceType: 'AWS::CloudFormation::Stack',
      provisionedBy: 'sdk',
      properties: { TemplateURL: 'x' },
      attributes: {},
      dependencies: [],
    };
    const info: string[] = [];
    await printRollbackPlanSegments({
      journal: {
        journalVersion: 1,
        stackName: PARENT,
        region: REGION,
        // r2's row already holds its previous template (skip-already-done); r1's is reverted.
        segments: [
          { ...segment('r1', [row('w', 'x')]), reason: 'no-rollback-failure' },
          { ...segment('r2', [row('x', 'y')]), reason: 'no-rollback-failure' },
        ],
      },
      logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
      options: {},
      inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
      planStateView: { Child: parentRecord },
      providerRegistry: {},
      region: REGION,
      setup: {
        stateBackend: {
          getState: vi.fn(async () => ({
            state: stateOf(CHILD, { NestedTopic: topicRecord(LATER, 'v3') }),
          })),
          loadRollbackJournal: vi.fn().mockResolvedValue({ segments: childSegments }),
        },
      },
      stackName: PARENT,
      orphanLogicalIds: new Set(),
    } as never);
    // r2's copy, which the record still holds, is the newer deploy's: skipped, the run goes on (#9446).
    expect(info.filter((l) => l.includes('(REFUSED) NestedTopic'))).toEqual([]);
    expect(info.filter((l) => /- skip +NestedTopic/.test(l))).toHaveLength(1);
    expect(info.filter((l) => /- revert +NestedTopic/.test(l))).toEqual([]);
  });

  describe('the preview treats each parent row as the run does (#9435)', () => {
    const stackRow = (props: Record<string, unknown>) => ({
      physicalId: 'child-arn',
      resourceType: 'AWS::CloudFormation::Stack',
      provisionedBy: 'sdk',
      properties: props,
      attributes: {},
      dependencies: [],
    });
    const row = (from: Record<string, unknown>, to: Record<string, unknown>) => ({
      logicalId: 'Child',
      changeType: 'UPDATE',
      resourceType: 'AWS::CloudFormation::Stack',
      provisionedBy: 'sdk',
      physicalId: 'child-arn',
      properties: to,
      previousState: stackRow(from),
    });
    const recreate = (from: string, to: string) => ({
      logicalId: 'NestedTopic',
      changeType: 'UPDATE',
      resourceType: TOPIC,
      physicalId: to,
      provisionedBy: 'sdk',
      properties: { DisplayName: 'v3' },
      previousState: topicRecord(from, 'v2'),
      wasReplaced: true,
      oldDeletedBeforeCreate: true,
      oldResourceRetained: false,
    });
    async function preview(
      parentSegments: Record<string, unknown>[],
      parentView: Record<string, unknown>,
      childSegments: RollbackJournalSegment[]
    ): Promise<string[]> {
      const info: string[] = [];
      await printRollbackPlanSegments({
        journal: { journalVersion: 1, stackName: PARENT, region: REGION, segments: parentSegments },
        logger: { info: (m: unknown) => info.push(String(m)), warn: vi.fn(), debug: vi.fn() },
        options: {},
        inSegmentScope: (_s: unknown, fn: () => Promise<unknown>) => fn(),
        planStateView: { Child: parentView },
        providerRegistry: {},
        region: REGION,
        setup: {
          stateBackend: {
            getState: vi.fn(async () => ({
              state: stateOf(CHILD, { NestedTopic: topicRecord(LATER, 'v3') }),
            })),
            loadRollbackJournal: vi.fn().mockResolvedValue({ segments: childSegments }),
          },
        },
        stackName: PARENT,
        orphanLogicalIds: new Set(),
      } as never);
      return info;
    }
    const OLD_ARN = 'arn:aws:sns:us-east-1:123456789012:param-old';
    const NEW_ARN = 'arn:aws:sns:us-east-1:123456789012:param-new';

    // The row's previous Parameters.Topic is a moved ARN: the run substitutes the move and reverts
    // the row, replaying the child; the preview must classify the row the same way.
    it("classifies the parent row against the run's moved values", async () => {
      const moved = (from: Record<string, unknown>, to: Record<string, unknown>) => {
        const r = row(from, to);
        return { ...r, previousState: { ...r.previousState, dependencies: ['Up'] } };
      };
      const lines = await preview(
        [
          { ...segment('r1', [row({ T: 'w' }, { T: 'x' })]), reason: 'no-rollback-failure' },
          {
            ...segment('r2', [moved({ Parameters: { Topic: OLD_ARN } }, { Parameters: { Topic: 'z' } })]),
            reason: 'no-rollback-failure',
            restoredMoves: { Up: { [OLD_ARN]: NEW_ARN } },
          },
        ],
        stackRow({ Parameters: { Topic: OLD_ARN } }),
        [segment('r1', [inPlace]), segment('r2', [recreate(BEFORE, LATER)])]
      );
      expect(lines.filter((l) => l.includes('(REFUSED) NestedTopic'))).toEqual([]);
      expect(lines.some((l) => l.includes('- revert   NestedTopic'))).toBe(true);
    });

    // Newest row reverts (its child re-creates), the middle row is already reverted (the run
    // replays no child for it), the oldest row's child update reads the carried re-create.
    it("previews no child replay for a row the run skips, and carries the evidence past it", async () => {
      const lines = await preview(
        [
          { ...segment('r1', [row({ T: 'w' }, { T: 'x' })]), reason: 'no-rollback-failure' },
          { ...segment('r2', [row({ T: 'v' }, { T: 'x2' })]), reason: 'no-rollback-failure' },
          { ...segment('r3', [row({ T: 'v' }, { T: 'x' })]), reason: 'no-rollback-failure' },
        ],
        stackRow({ T: 'x' }),
        [
          segment('r1', [inPlace]),
          segment('r2', [{ ...inPlace, physicalId: 'arn:aws:sns:us-east-1:123456789012:mid' }]),
          segment('r3', [recreate(BEFORE, LATER)]),
        ]
      );
      expect(lines.filter((l) => l.includes('(REFUSED) NestedTopic'))).toEqual([]);
      expect(lines.filter((l) => l.includes('replays its own journal'))).toHaveLength(2);
      // The oldest row's child update reads the carried re-create and reverts.
      expect(lines.some((l) => l.includes('- revert   NestedTopic'))).toBe(true);
    });
  });
});
