import { describe, it, expect, vi } from 'vite-plus/test';
import { scanActiveConsumers } from '../../../src/state/active-import-consumers.js';
import { findDownstreamConsumers } from '../../../src/cli/commands/recreate-downstream-consumers.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const REGION = 'us-east-1';
const QUEUE: ResourceState = {
  physicalId: 'https://sqs.us-east-1.amazonaws.com/123456789012/q',
  resourceType: 'AWS::SQS::Queue',
  properties: {},
  attributes: {},
  dependencies: [],
};

/** What a first deploy leaves after its automatic rollback. */
function emptyRecord(extra: Partial<StackState> = {}): StackState {
  return {
    version: 16,
    region: REGION,
    stackName: 'Consumer',
    resources: {},
    outputs: {},
    exportNames: [],
    stackInstanceId: 'id',
    stackIdFromInstance: true,
    retiredNameGenerations: { R: 0 },
    imports: [{ exportName: 'Exp', sourceStack: 'Producer', sourceRegion: REGION }],
    outputReads: [{ outputName: 'Out', sourceStack: 'Producer', sourceRegion: REGION }],
    lastModified: 1,
    ...extra,
  };
}

function segment(extra: Partial<RollbackJournalSegment> = {}): RollbackJournalSegment {
  return {
    timestamp: 1,
    reason: 'auto-rollback-clean',
    initialDeploy: true,
    operations: [],
    ...extra,
  };
}

const refusedCreate: FailedOperation = {
  logicalId: 'F',
  changeType: 'CREATE',
  resourceType: 'AWS::SQS::Queue',
};

interface World {
  states?: Array<StackState | null>;
  segments?: RollbackJournalSegment[] | Error;
  locked?: boolean | Error | boolean[] | { stack: string };
  /** Create-token ledger entries, by logical id. */
  sent?: string[] | Error;
  /** Records of nested stacks, by stack name. */
  nested?: Record<
    string,
    { state?: StackState | null; segments?: RollbackJournalSegment[]; sent?: string[] }
  >;
}

const CLEAN = [segment({ failedOperations: [refusedCreate] })];

function backendOf({
  states = [emptyRecord()],
  segments = CLEAN,
  locked = false,
  sent = [],
  nested = {},
}: World) {
  const queue = [...states];
  const locks = Array.isArray(locked) ? [...locked] : undefined;
  return {
    prefix: 'cdkd',
    listStacks: vi.fn(async () => [
      { stackName: 'Producer', region: REGION },
      { stackName: 'Consumer', region: REGION },
      ...Object.keys(nested).filter((name) => nested[name]!.state).map((stackName) => ({ stackName, region: REGION })),
    ]),
    listNestedStackNames: vi.fn(async (parent: string) =>
      Object.keys(nested).filter((name) => name.startsWith(`${parent}~`))
    ),
    getState: vi.fn(async (name: string) => {
      if (name !== 'Consumer' && name !== 'Producer') {
        const state = nested[name]?.state;
        return state ? { state, etag: 'n' } : null;
      }
      const state = queue.length > 1 ? queue.shift()! : queue[0]!;
      return state === null ? null : { state, etag: `e${states.indexOf(state)}` };
    }),
    lockUnderPrefix: vi.fn(async (_prefix: string, name: string) => {
      if (locked instanceof Error) throw locked;
      if (typeof locked === 'object' && 'stack' in locked) return locked.stack === name;
      return locks ? locks.shift()! : (locked as boolean);
    }),
    loadRollbackJournal: vi.fn(async (name: string) => {
      if (segments instanceof Error) throw segments;
      const found = name === 'Consumer' ? segments : nested[name]?.segments;
      return found === undefined || found.length === 0
        ? null
        : { journalVersion: 1, stackName: name, region: REGION, segments: found };
    }),
    loadCreateTokenLedger: vi.fn(async (name: string) => {
      if (sent instanceof Error) throw sent;
      const ids = name === 'Consumer' ? sent : (nested[name]?.sent ?? []);
      return { sent: Object.fromEntries(ids.map((id) => [id, {}])) };
    }),
  };
}

/** Both readers of a consumer's cross-stack reads, so one cannot answer differently. */
async function blocks(world: World): Promise<boolean> {
  const importing = await scanActiveConsumers(
    'Producer',
    REGION,
    { stateBackend: backendOf(world) as unknown as S3StateBackend, baseRegion: REGION },
    () => undefined
  );
  const downstream = await findDownstreamConsumers({
    producerStack: 'Producer',
    producerRegion: REGION,
    stateBackend: backendOf(world) as unknown as S3StateBackend,
    baseRegion: REGION,
  });
  expect(downstream.length > 0).toBe(importing.length > 0);
  return importing.length > 0;
}

describe('a consumer whose first deploy was rolled back imports nothing (#8951)', () => {
  it.each<[string, World]>([
    ['the journal keeps only a create AWS refused', {
      segments: [segment({ failedOperations: [refusedCreate] })],
    }],
    ['the first deploy failed and was rolled back twice', {
      segments: [
        segment({ failedOperations: [refusedCreate] }),
        segment({ timestamp: 2, initialDeploy: false, failedOperations: [refusedCreate] }),
      ],
    }],
    ['the consumer is destroyed during the scan', { states: [emptyRecord(), null] }],
    ['the rollback left no failed operation to record', { segments: [segment()] }],
    ['its nested stack was rolled back too', {
      nested: {
        'Consumer~Child': { state: emptyRecord({ imports: undefined, outputReads: undefined }), segments: CLEAN },
        'Consumer~Other': { state: emptyRecord({ imports: undefined, outputReads: undefined }) },
        'Consumer~Gone': { state: null },
      },
    }],
    ['another stack that only shares its name prefix holds a resource', {
      nested: { Consumer2: { state: emptyRecord({ imports: undefined, outputReads: undefined, resources: { R: QUEUE } }) } },
    }],
    ['the record is older than exportNames', { states: [emptyRecord({ exportNames: undefined })] }],
  ])('does not block when %s', async (_name, world) => {
    expect(await blocks(world)).toBe(false);
  });
});

describe('a consumer that may hold something keeps blocking (#8951)', () => {
  const orphan = { logicalId: 'R', orphanedAt: 1, state: QUEUE };
  const superseded = { logicalId: 'R', supersededAt: 1, state: QUEUE };
  const move = { from: 'R', toStack: 'S', toRegion: REGION, to: 'R', startedAt: 1 };
  it.each<[string, Partial<StackState>]>([
    ['a resource', { resources: { R: QUEUE } }],
    ['a retained orphan', { orphans: [orphan] }],
    ['an orphans container cdkd cannot read', { orphans: {} as unknown as StackState['orphans'] }],
    ['a superseded resource', { supersededResources: [superseded] }],
    ['a move in flight', { pendingMovesOut: [move] }],
    ['an output of a resource-free stack', { outputs: { O: 'v' } }],
    ['an output that did not resolve', { skippedOutputs: { O: 'd' } }],
    ['a damaged resources map', { resources: [] as unknown as StackState['resources'] }],
    ['no resources map', { resources: undefined as unknown as StackState['resources'] }],
  ])('its record has %s', async (_name, extra) => {
    expect(await blocks({ states: [emptyRecord(extra)] })).toBe(true);
  });

  it.each<[string, RollbackJournalSegment[] | Error]>([
    ['an operation to revert', [
      segment({ operations: [{ logicalId: 'R', changeType: 'CREATE', resourceType: 'AWS::SQS::Queue', physicalId: 'q' }] }),
    ]],
    ['a failed create that left a resource', [
      segment({ failedOperations: [{ ...refusedCreate, physicalId: 'q' }] }),
    ]],
    ['a Cloud Control request still pending', [
      segment({
        failedOperations: [
          { ...refusedCreate, pendingCloudControlRequest: { requestToken: 't' } as never },
        ],
      }),
    ]],
    ['a rollback that did not finish', [segment({ reason: 'auto-rollback-started' })]],
    ['an interrupted deploy', [segment({ reason: 'interrupted', failedOperations: [refusedCreate] })]],
    ['a failed create kept by --no-rollback', [
      segment({ reason: 'no-rollback-failure', failedOperations: [refusedCreate] }),
    ]],
    ['a parent that may still revert it', [segment({ reason: 'nested-pending-parent' })]],
    ['one unsettled segment under a settled one', [
      segment({ reason: 'interrupted' }),
      segment({ timestamp: 2 }),
    ]],
    ['nothing: the rollback could not write it, or `cdkd refactor` emptied the record', []],
    ['only later deploys of a stack that once succeeded', [segment({ initialDeploy: false })]],
    ['a body cdkd cannot read', new Error('damaged journal')],
  ])('its journal has %s', async (_name, segments) => {
    expect(await blocks({ segments })).toBe(true);
  });

  it('succeeded once, and its superseded journal could not be deleted', async () => {
    const stamp = { supersededJournalSegments: [{}] } as unknown as Partial<StackState>;
    expect(await blocks({ states: [emptyRecord(stamp)] })).toBe(true);
  });

  it('is being deployed', async () => {
    expect(await blocks({ locked: true })).toBe(true);
    expect(await blocks({ locked: new Error('AccessDenied') })).toBe(true);
  });

  it('starts a deploy while it is being read', async () => {
    expect(await blocks({ locked: [false, true] })).toBe(true);
    expect(await blocks({ locked: [true, false] })).toBe(true);
  });

  it('was deployed again while it was read, even if it is empty again', async () => {
    expect(await blocks({ states: [emptyRecord(), emptyRecord({ lastModified: 2 })] })).toBe(true);
  });

  it('sent a create no rollback undid', async () => {
    expect(await blocks({ sent: ['Fs'] })).toBe(true);
    expect(await blocks({ sent: new Error('damaged ledger') })).toBe(true);
  });

  it.each<[string, NonNullable<World['nested']>]>([
    ['kept a resource its rollback could not delete', {
      'Consumer~Child': { state: emptyRecord({ imports: undefined, outputReads: undefined, resources: { R: QUEUE } }) },
    }],
    ['retained a resource', {
      'Consumer~Child': { state: emptyRecord({ imports: undefined, outputReads: undefined, orphans: [orphan] }) },
    }],
    ['did not finish its rollback', {
      'Consumer~Child': {
        state: emptyRecord({ imports: undefined, outputReads: undefined }),
        segments: [segment({ reason: 'auto-rollback-started' })],
      },
    }],
    ['refused its create under --no-rollback', {
      'Consumer~Child': {
        state: emptyRecord({ imports: undefined, outputReads: undefined }),
        segments: [segment({ reason: 'no-rollback-failure', failedOperations: [refusedCreate] })],
      },
    }],
    ['never saved its record but journaled a create', {
      'Consumer~Child': {
        segments: [segment({ failedOperations: [{ ...refusedCreate, physicalId: 'q' }] })],
      },
    }],
    ['never saved its record but sent a create', {
      'Consumer~Child': { sent: ['Fs'] },
    }],
    ['never saved its record, nor did the one below it', {
      'Consumer~Child': {
        segments: [
          segment({
            failedOperations: [
              { logicalId: 'Grand', changeType: 'CREATE', resourceType: 'AWS::CloudFormation::Stack' },
            ],
          }),
        ],
      },
      'Consumer~Child~Grand': { sent: ['Fs'] },
    }],
    ['holds one two levels down', {
      'Consumer~Child': { state: emptyRecord({ imports: undefined, outputReads: undefined }) },
      'Consumer~Child~Grand': {
        state: emptyRecord({ imports: undefined, outputReads: undefined, resources: { R: QUEUE } }),
      },
    }],
  ])('its nested stack %s', async (_name, nested) => {
    const failedChild: FailedOperation = {
      logicalId: 'Child',
      changeType: 'CREATE',
      resourceType: 'AWS::CloudFormation::Stack',
    };
    expect(await blocks({ segments: [segment({ failedOperations: [failedChild] })], nested })).toBe(
      true
    );
  });

  it('finished a deploy between the two reads', async () => {
    expect(await blocks({ states: [emptyRecord(), emptyRecord({ resources: { R: QUEUE } })] })).toBe(
      true
    );
  });
});

it('reads no lock and no journal for a consumer that holds a resource', async () => {
  const backend = backendOf({ states: [emptyRecord({ resources: { R: QUEUE } })] });
  await scanActiveConsumers(
    'Producer',
    REGION,
    { stateBackend: backend as unknown as S3StateBackend, baseRegion: REGION },
    () => undefined
  );
  expect(backend.lockUnderPrefix).not.toHaveBeenCalled();
  expect(backend.loadRollbackJournal).not.toHaveBeenCalled();
  expect(backend.getState).toHaveBeenCalledTimes(1);
});

describe('a nested consumer takes the proof from its top-level stack', () => {
  const scan = async (world: World): Promise<string[]> => {
    const backend = backendOf({
      states: [emptyRecord({ imports: undefined, outputReads: undefined })],
      nested: { 'Consumer~Child': { state: emptyRecord() } },
      ...world,
    });
    const found = await scanActiveConsumers(
      'Producer',
      REGION,
      { stateBackend: backend as unknown as S3StateBackend, baseRegion: REGION },
      () => undefined
    );
    return found.map((c) => c.consumerStack);
  };

  it('does not block when the top-level stack was rolled back', async () => {
    expect(await scan({ segments: CLEAN })).toEqual([]);
  });

  const stamped = { supersededJournalSegments: [{}] } as unknown as Partial<StackState>;
  it.each<[string, World]>([
    ['has no journal', { segments: [] }],
    ['has no record', { states: [null] }],
    ['succeeded once', {
      states: [emptyRecord({ imports: undefined, outputReads: undefined, ...stamped })],
    }],
    ['failed under --no-rollback', { segments: [segment({ reason: 'no-rollback-failure' })] }],
    ['was interrupted', { segments: [segment({ reason: 'interrupted' })] }],
    ['is locked', { locked: { stack: 'Consumer' } }],
    ['is free but the nested stack is locked', { locked: { stack: 'Consumer~Child' } }],
  ])('blocks when the top-level stack %s', async (_name, world) => {
    expect(await scan(world)).toEqual(['Consumer~Child']);
  });
});
