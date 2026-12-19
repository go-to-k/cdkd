/**
 * go-to-k/cdkd#8632 class closure: `orderReplaySteps` decides from the journal
 * which steps WRITE, while the arm that runs a step decides at runtime, from
 * what AWS reports. #8632 was an arm that re-created where the plan had
 * ordered no write. This test does not list the arms: it runs every journal
 * shape a replacement-or-revert op can carry, with its old copy alive and
 * gone, through the real replay against a recording fake, and checks the
 * order of whatever the arms actually called against the two ordering rules:
 *  - a write of an op's old configuration runs after the revert of what its
 *    old record names, and before the revert of a reader naming its old copy;
 *  - a delete of its new copy runs after that reader moved off it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TOPIC = 'AWS::SNS::Topic';
const QUEUE = 'AWS::SQS::Queue';

function rec(
  physicalId: string,
  properties: Record<string, unknown>,
  dependencies: string[] = [],
  resourceType = QUEUE
): ResourceState {
  return { physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' };
}

/** One journal shape of X, the op whose arm is under test. */
interface Shape {
  renamed: boolean;
  wasReplaced: false | undefined;
  retained: boolean;
  maySurvive: CompletedOperation['oldResourceMaySurvive'];
  deletedFirst: true | undefined;
  leftForCleanup: true | undefined;
  record: 'new' | 'old' | 'absent';
  oldAlive: boolean;
  readerFirst: boolean;
}

function* shapes(): Generator<Shape> {
  for (const renamed of [true, false])
    for (const wasReplaced of [undefined, false] as const)
      for (const retained of [false, true])
        for (const maySurvive of [undefined, 'deferred', 'unconfirmed', 'kept'] as const)
          for (const deletedFirst of [undefined, true] as const)
            for (const leftForCleanup of [undefined, true] as const)
              for (const record of ['new', 'old', 'absent'] as const)
                for (const oldAlive of [true, false])
                  for (const readerFirst of [false, true])
                    yield {
                      renamed,
                      wasReplaced,
                      retained,
                      maySurvive,
                      deletedFirst,
                      leftForCleanup,
                      record,
                      oldAlive,
                      readerFirst,
                    };
}

/** Runs one shape; returns the ordering rules its calls broke. */
async function violations(
  shape: Shape
): Promise<{ broken: string[]; xWrote: boolean; xRecreatedMaySurvive: boolean }> {
  const oldId = 'X';
  const newId = shape.renamed ? 'X-new' : 'X';
  // X's old record names D; R's old record names X's old copy, its current one X's new copy.
  const x: CompletedOperation = {
    logicalId: 'X',
    changeType: 'UPDATE',
    resourceType: TOPIC,
    provisionedBy: 'sdk',
    physicalId: newId,
    previousState: rec(oldId, { TopicName: oldId, v: 'old' }, ['D'], TOPIC),
    properties: { TopicName: newId, v: 'new' },
    oldResourceRetained: shape.retained,
    ...(shape.maySurvive !== undefined && { oldResourceMaySurvive: shape.maySurvive }),
    ...(shape.wasReplaced !== undefined && { wasReplaced: shape.wasReplaced }),
    ...(shape.deletedFirst !== undefined && { oldDeletedBeforeCreate: shape.deletedFirst }),
    ...(shape.leftForCleanup !== undefined && { oldPhysicalIdLeftForCleanup: shape.leftForCleanup }),
  };
  const inPlace = (id: string, deps: string[], ref: { old: string; now: string }): CompletedOperation => ({
    logicalId: id,
    changeType: 'UPDATE',
    resourceType: QUEUE,
    provisionedBy: 'sdk',
    physicalId: id,
    previousState: rec(id, { v: 'old', Ref: ref.old }, deps),
    properties: { v: 'new', Ref: ref.now },
    oldResourceRetained: false,
  });
  const d = inPlace('D', [], { old: '', now: '' });
  const r = inPlace('R', ['X'], { old: oldId, now: newId });
  const live = new Set<string>(['D', 'R', newId]);
  if (shape.oldAlive) live.add(oldId);
  const state: Record<string, ResourceState> = {
    D: rec('D', { v: 'new', Ref: '' }),
    R: rec('R', { v: 'new', Ref: newId }, ['X']),
  };
  if (shape.record === 'new') state['X'] = rec(newId, { TopicName: newId, v: 'new' }, ['D'], TOPIC);
  if (shape.record === 'old') state['X'] = rec(oldId, { TopicName: oldId, v: 'old' }, ['D'], TOPIC);

  const calls: string[] = [];
  const provider = {
    create: vi.fn(async (logicalId: string, _t: string, props: Record<string, unknown>) => {
      calls.push(`write ${logicalId}`);
      const id = String(props['TopicName'] ?? logicalId);
      live.add(id);
      return { physicalId: id, attributes: {} };
    }),
    update: vi.fn(async (logicalId: string, physicalId: string) => {
      calls.push(`write ${logicalId}`);
      return { physicalId, wasReplaced: false, attributes: {} };
    }),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      calls.push(`delete ${logicalId} ${physicalId}`);
      live.delete(physicalId);
    }),
    readCurrentState: vi.fn(async (physicalId: string) =>
      live.has(physicalId) ? { TopicName: physicalId } : RESOURCE_NOT_FOUND
    ),
  };
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
      getProvider: () => provider,
    } as unknown as RollbackExecutorContext['providerRegistry'],
  };
  // Completion order: D first (X's old record names it), R before or after X.
  const ops = shape.readerFirst ? [d, r, x] : [d, x, r];
  await replayRollback(ops, state, 'S', ctx);

  const at = (call: string): number => calls.indexOf(call);
  const out: string[] = [];
  const xWrite = at('write X');
  if (xWrite >= 0 && at('write D') > xWrite) out.push('X wrote before D, which its old record names');
  if (xWrite >= 0 && at('write R') >= 0 && at('write R') < xWrite) {
    out.push("R's revert, naming X's old copy, ran before X's write");
  }
  // A delete-first reversal's delete is exempt: the forward deleted the old
  // copy under the same references (`orderReplaySteps`).
  const xDeleteNew = shape.renamed && shape.deletedFirst !== true ? at(`delete X ${newId}`) : -1;
  if (xDeleteNew >= 0 && at('write R') > xDeleteNew) {
    out.push("X's new copy deleted while R still named it");
  }
  return {
    broken: out.map((v) => `${JSON.stringify(shape)}: ${v} [${calls.join(', ')}]`),
    xWrote: xWrite >= 0,
    xRecreatedMaySurvive: provider.create.mock.calls.length > 0 && shape.maySurvive !== undefined,
  };
}

describe('every arm write is ordered as a write (#8632 class)', () => {
  it('no journal shape of a replaced or reverted op breaks the replay order', async () => {
    const found: string[] = [];
    let count = 0;
    let wrote = 0;
    let recreatedMaySurvive = 0;
    for (const shape of shapes()) {
      count++;
      const { broken, xWrote, xRecreatedMaySurvive } = await violations(shape);
      found.push(...broken);
      if (xWrote) wrote++;
      if (xRecreatedMaySurvive) recreatedMaySurvive++;
    }
    expect(count).toBe(1536);
    // Floors: the enumeration must reach arms that write, the #8632 one
    // among them, or it checks nothing.
    expect(wrote).toBeGreaterThan(0);
    expect(recreatedMaySurvive).toBeGreaterThan(0);
    expect(found).toEqual([]);
  }, 60_000);
});
