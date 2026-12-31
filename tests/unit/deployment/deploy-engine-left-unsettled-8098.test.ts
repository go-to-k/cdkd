/**
 * go-to-k/cdkd#8098, through the real `DeployEngine`: an in-place `update()`
 * that SUCCEEDED but reports names it sent without seeing them applied
 * (`ResourceUpdateResult.leftUnsettled`, Cloud Control's `[cc-silent-noop]`)
 * records them as `unsettledProperties` beside the previous values its
 * `effectiveProperties` kept. The automatic rollback's revert then hands them
 * to `update()` as `UpdateContext.unsettledProperties`, so the provider sends
 * them again; under `--no-rollback` the saved record carries them for
 * `cdkd rollback`, which reads the same record.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    credentialConfig: {},
    config: { region: () => Promise.resolve(region) },
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
    })),
  };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import {
  replayFailedOperations,
  replayRollback,
  type FailedOperation,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { CloudFormationTemplate, UpdateContext } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { ownMarksLeft } from '../../../src/state/unsettled-properties.js';

const TYPE = 'AWS::SSM::MaintenanceWindow';
const BEFORE = { Name: 'mw', Schedule: 'cron(0 2 ? * SAT *)', Duration: 2 };
const FAILED = { Name: 'mw', Schedule: 'cron(0 3 ? * SUN *)', Duration: 3 };

interface Call {
  id: string;
  props: Record<string, unknown>;
  prev: Record<string, unknown>;
  context: UpdateContext | undefined;
}

async function deploy(
  options: Record<string, unknown> = {},
  only?: { record: ResourceState; result: Record<string, unknown>; marks?: Readonly<Record<string, readonly string[]>> }
): Promise<{
  thrown: unknown;
  calls: Call[];
  saved: StackState | undefined;
}> {
  const calls: Call[] = [];
  const saves: StackState[] = [];
  const provider = {
    create: vi.fn(),
    update: vi.fn(
      async (
        id: string,
        pid: string,
        _type: string,
        props: Record<string, unknown>,
        prev: Record<string, unknown>,
        context?: UpdateContext
      ) => {
        calls.push({ id, props, prev, context });
        if (only?.marks && calls.length === 1) {
          context?.markUnsettled?.('Duration');
          for (const [path, names] of Object.entries(only.marks)) context?.markAttempted?.(path, names);
          throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException', $metadata: { httpStatusCode: 429 } });
        }
        if (only) return { physicalId: pid, wasReplaced: false, ...only.result };
        if (id === 'F') throw markNonRetryable(new Error('F refused'));
        // The forward update of Mw: sent, read back unapplied (#7099).
        if (calls.filter((c) => c.id === 'Mw').length === 1) {
          return {
            physicalId: pid,
            wasReplaced: false,
            effectiveProperties: { ...BEFORE },
            leftUnsettled: ['Duration', 'Schedule'],
          };
        }
        return { physicalId: pid, wasReplaced: false };
      }
    ),
    delete: vi.fn(),
    getAttribute: vi.fn(),
  };
  const record = (properties: Record<string, unknown>): ResourceState =>
    ({
      physicalId: 'w',
      resourceType: TYPE,
      properties,
      attributes: {},
      dependencies: [],
    }) as ResourceState;
  const state = {
    version: 13,
    stackName: 's',
    region: 'us-east-1',
    resources: only ? { Mw: only.record } : { Mw: record(BEFORE), F: record({ Name: 'f' }) },
    outputs: {},
    lastModified: 0,
  } as StackState;
  const template = {
    Resources: {
      Mw: { Type: TYPE, Properties: FAILED },
      ...(!only && { F: { Type: TYPE, Properties: { Name: 'f2' } } }),
    },
  } as CloudFormationTemplate;
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => ({ state, etag: 'e0' })),
      saveState: vi.fn(async (_s: string, _r: string, saved: StackState) => {
        saves.push(JSON.parse(JSON.stringify(saved)) as StackState);
        return 'etag';
      }),
      getStateIfExists: vi.fn(async () => ({ state, etag: 'e0' })),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue(only ? [['Mw']] : [['Mw'], ['F']]),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'cc-api' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false, forceStatefulRecreation: true, ...options },
    'us-east-1'
  );
  let thrown: unknown;
  await engine.deploy('s', template).catch((e: unknown) => {
    thrown = e;
  });
  return { thrown, calls, saved: saves.at(-1) };
}

describe('a successful update that left names unsettled (go-to-k/cdkd#8098)', () => {
  it('--no-rollback: the saved record keeps the previous values and names them unsettled', async () => {
    const run = await deploy({ noRollback: true });
    expect(run.thrown).toBeDefined();
    const mw = run.saved?.resources['Mw'];
    expect(mw?.properties).toEqual(BEFORE);
    expect(mw?.unsettledProperties).toEqual(['Duration', 'Schedule']);
  });

  it('the automatic rollback hands them to the revert, whose two bags agree there', async () => {
    const run = await deploy();
    expect(run.thrown).toBeDefined();
    const reverts = run.calls.filter((c) => c.id === 'Mw').slice(1);
    expect(reverts).toHaveLength(1);
    expect(reverts[0]!.props).toEqual(BEFORE);
    expect(reverts[0]!.prev).toEqual(BEFORE);
    expect([...(reverts[0]!.context?.unsettledProperties ?? [])].sort()).toEqual([
      'Duration',
      'Schedule',
    ]);
  });
});

describe('a removal AWS refused, which the update only warned about (go-to-k/cdkd#8894)', () => {
  const PATH = 'Gone.Targets.us-west-2';
  const record = {
    physicalId: 'w',
    resourceType: TYPE,
    properties: BEFORE,
    attributes: {},
    dependencies: [],
  } as unknown as ResourceState;

  it('is recorded with its names, and a deploy with no change hands them back', async () => {
    const first = await deploy(
      {},
      { record, result: { leftUnsettled: ['Gone'], leftUnsettledItems: { [PATH]: ['old'] } } }
    );
    expect(first.thrown).toBeUndefined();
    const saved = first.saved?.resources['Mw'] as ResourceState;
    expect(saved.properties).toEqual(FAILED);
    expect(saved.unsettledProperties).toEqual(['Gone']);
    expect(saved.unsettledItems).toEqual({ [PATH]: ['old'] });

    const again = await deploy({}, { record: saved, result: {} });
    expect(again.calls).toHaveLength(1);
    expect([...(again.calls[0]!.context?.unsettledItems?.get(PATH) ?? [])]).toEqual(['old']);
    const settled = again.saved?.resources['Mw'];
    expect(settled).not.toHaveProperty('unsettledProperties');
    expect(settled).not.toHaveProperty('unsettledItems');
  });
});

describe('a retry that finished part of a path (go-to-k/cdkd#8894)', () => {
  it('replaces the recorded names with what it reports', async () => {
    const path = 'Gone.ScalableTargets.us-west-2.Write';
    const record = {
      physicalId: 'w',
      resourceType: TYPE,
      properties: FAILED,
      attributes: {},
      dependencies: [],
      unsettledProperties: ['Gone'],
      unsettledItems: { [path]: ['a', 'b'] },
    } as unknown as ResourceState;
    const run = await deploy(
      {},
      { record, result: { leftUnsettled: ['Gone'], leftUnsettledItems: { [path]: ['b'] } } }
    );
    expect(run.saved?.resources['Mw']?.unsettledItems).toEqual({ [path]: ['b'] });
  });
});

describe('names an attempt added before its retry succeeded (go-to-k/cdkd#9816)', () => {
  const marks = { Duration: ['a'], 'Schedule.x': ['s'] };

  it('keeps the plain names of a property the provider left unsettled, and no others', () => {
    const paths = ['Duration', 'Duration.x', 'Schedule', 'Duration.heldBefore', 'Duration.ScalableTargets.r', 'Policies.stickinessSent'];
    const names = new Map(paths.map((path) => [path, new Set(['a'])]));
    const kept = (result: Parameters<typeof ownMarksLeft>[1]) => [...ownMarksLeft(names, result).keys()];
    expect(kept({ leftUnsettled: ['Duration', 'Policies'] })).toEqual(['Duration', 'Duration.x']);
    expect(kept({ leftUnsettled: ['Duration'], wasReplaced: true })).toEqual([]);
    expect(kept({})).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, Record<string, string[]> | undefined]>([
    ['left unsettled', { leftUnsettled: ['Duration'] }, { Duration: ['a', 'old'] }],
    ['left unsettled, with its own report', { leftUnsettled: ['Duration'], leftUnsettledItems: { Duration: ['b'] } }, { Duration: ['b'] }],
    ['left unsettled, with nothing left', { leftUnsettled: ['Duration'], leftUnsettledItems: { Duration: [] } }, undefined],
    ['confirmed', {}, undefined],
  ])('%s', async (_, result, items) => {
    const record = {
      physicalId: 'w',
      resourceType: TYPE,
      properties: BEFORE,
      attributes: {},
      dependencies: [],
      unsettledProperties: ['Duration'],
      unsettledItems: { Duration: ['old'] },
    } as unknown as ResourceState;
    const run = await deploy({}, { record, result, marks });
    expect(run.thrown).toBeUndefined();
    expect(run.calls).toHaveLength(2);
    expect(run.saved?.resources['Mw']?.unsettledItems).toEqual(items);
  });
});

describe('`cdkd rollback` over the persisted record (go-to-k/cdkd#8098)', () => {
  const recordOf = (extra: Partial<ResourceState> = {}): ResourceState =>
    ({
      physicalId: 'w',
      resourceType: TYPE,
      properties: { ...BEFORE },
      attributes: {},
      dependencies: [],
      ...extra,
    }) as ResourceState;
  const op = {
    logicalId: 'Mw',
    changeType: 'UPDATE',
    resourceType: TYPE,
    physicalId: 'w',
    previousState: recordOf(),
    properties: { ...BEFORE },
  } as unknown as CompletedOperation;
  const ctxWith = (update: unknown): RollbackExecutorContext => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    return {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider: { update }, provisionedBy: 'cc-api' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
      recordEvent: vi.fn(),
    };
  };

  it('a record equal to the pre-deploy one but naming unsettled properties is reverted, handing them over', async () => {
    let seen: UpdateContext | undefined;
    const update = vi.fn(async (...args: unknown[]) => {
      seen = args[5] as UpdateContext;
      return { physicalId: 'w', wasReplaced: false };
    });
    const state = { Mw: recordOf({ unsettledProperties: ['Duration', 'Schedule'] }) };
    await replayRollback([op], state, 'stack', ctxWith(update));
    expect(update).toHaveBeenCalledOnce();
    expect([...(seen?.unsettledProperties ?? [])].sort()).toEqual(['Duration', 'Schedule']);
    expect(state.Mw).not.toHaveProperty('unsettledProperties');
  });

  it('a name the pre-deploy record carried too is reverted: the forward update re-sent it', async () => {
    const update = vi.fn(async () => ({ physicalId: 'w', wasReplaced: false }));
    const carried = {
      ...op,
      previousState: recordOf({ unsettledProperties: ['Schedule'] }),
    } as unknown as CompletedOperation;
    await replayRollback(
      [carried],
      { Mw: recordOf({ unsettledProperties: ['Schedule'] }) },
      'stack',
      ctxWith(update)
    );
    expect(update).toHaveBeenCalledOnce();
  });

  it.each(['rollback', '--revert-failed'])('a failing %s keeps the targets AWS refused before it', async (kind) => {
    const path = 'Schedule.ScalableTargets.us-west-2.Write';
    const update = vi.fn(async (...args: unknown[]) => {
      const context = args[5] as UpdateContext;
      context.markAttempted?.('Schedule', ['added']);
      context.markAttempted?.(path, ['a']);
      throw new Error('AccessDenied');
    });
    const state = { Mw: recordOf({ unsettledProperties: ['Duration'] }) };
    if (kind === 'rollback') {
      await replayRollback([op], state, 'stack', ctxWith(update));
    } else {
      const failed = { ...op, attemptedProperties: { ...BEFORE, Duration: 9 } };
      await replayFailedOperations(
        [failed as unknown as FailedOperation],
        state,
        'stack',
        ctxWith(update)
      );
    }
    expect(update).toHaveBeenCalled();
    expect([...(state.Mw.unsettledProperties ?? [])].sort()).toEqual(['Duration', 'Schedule']);
    expect(state.Mw.unsettledItems).toEqual({ [path]: ['a'] });
  });

  it('a path the revert reports finished is dropped while AWS still shows its key unproven', async () => {
    const path = 'Schedule.ScalableTargets.us-west-2.Write';
    const update = vi.fn(async () => ({
      physicalId: 'w',
      wasReplaced: false,
      leftUnsettledItems: { [path]: [] },
    }));
    const ctx = ctxWith(update);
    const provider = { update, readCurrentState: async () => ({ ...BEFORE, Schedule: 'other' }) };
    ctx.providerRegistry = {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'];
    const state = {
      Mw: recordOf({ unsettledProperties: ['Schedule'], unsettledItems: { [path]: ['a'] } }),
    };
    await replayRollback([op], state, 'stack', ctx);
    expect(update).toHaveBeenCalledOnce();
    expect(state.Mw.unsettledProperties).toEqual(['Schedule']);
    expect(state.Mw.unsettledItems ?? {}).toEqual({});
  });

  it('the same record without unsettled names is already reverted: nothing is sent', async () => {
    const update = vi.fn(async () => ({ physicalId: 'w', wasReplaced: false }));
    await replayRollback([op], { Mw: recordOf() }, 'stack', ctxWith(update));
    expect(update).not.toHaveBeenCalled();
  });
});
