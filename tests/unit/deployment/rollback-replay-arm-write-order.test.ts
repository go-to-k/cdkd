/**
 * go-to-k/cdkd#8632 class closure: `orderReplaySteps` decides from the journal
 * which steps WRITE, while the arm that runs a step decides at runtime, from
 * what AWS reports. #8632 was an arm that re-created where the plan had
 * ordered no write. This test does not list the arms: it runs every journal
 * shape a replacement-or-revert op can carry, against every answer AWS can
 * give about its old copy, through the real replay with a recording fake, and
 * checks the order of whatever the arms actually called against the two
 * ordering rules:
 *  - a write of an op's old configuration runs after the revert of what its
 *    old record names, and before every write of a reader naming its old copy
 *    (directly or through a record no op changed);
 *  - a delete of its new copy runs after each reader moved off it.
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
const CUSTOM = 'Custom::Thing';
// Distinctive enough to move as a whole token in a reader's record (#7723).
const OLD_ID = 'topic-old-0001';
const NEW_ID = 'topic-new-0002';
const FRESH_ID = 'topic-fresh-0003';
const H_OLD_ID = 'topic-h-old-0005';

function rec(
  physicalId: string,
  properties: Record<string, unknown>,
  dependencies: string[] = [],
  resourceType = QUEUE
): ResourceState {
  return { physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' };
}

/** One journal shape of X, the op whose arm is under test, and what AWS answers. */
interface Shape {
  renamed: boolean;
  /** `left`: a custom resource whose handler left the old id live (#6120). */
  form: 'replaced' | 'not-replaced' | 'unstated' | 'left';
  typeChanged: boolean;
  retained: boolean;
  maySurvive: CompletedOperation['oldResourceMaySurvive'];
  deletedFirst: true | undefined;
  /**
   * X's current record: the new copy, the new copy with H (a replacement of
   * the same deploy that took X's old name, a chain of renames), the old one,
   * none, or neither id.
   */
  record: 'new' | 'new+holder' | 'old' | 'absent' | 'other';
  oldCopy: 'alive' | 'gone' | 'unreadable' | 'unknown';
  /** A re-create gets the old id back, or AWS mints another. */
  recreatedAs: 'old' | 'fresh';
  reader: 'direct' | 'via-unchanged' | 'created';
  readerFirst: boolean;
}

function* shapesFor(reader: Shape['reader'], readerFirst: boolean): Generator<Shape> {
  for (const renamed of [true, false])
    for (const form of ['replaced', 'not-replaced', 'unstated', 'left'] as const)
      for (const typeChanged of [false, true])
        for (const retained of [false, true])
          for (const maySurvive of [undefined, 'deferred', 'unconfirmed', 'kept'] as const)
            for (const deletedFirst of [undefined, true] as const)
              for (const record of ['new', 'new+holder', 'old', 'absent', 'other'] as const)
                if (renamed || record !== 'new+holder')
                for (const oldCopy of ['alive', 'gone', 'unreadable', 'unknown'] as const)
                  for (const recreatedAs of ['old', 'fresh'] as const)
                    yield {
                      renamed,
                      form,
                      typeChanged,
                      retained,
                      maySurvive,
                      deletedFirst,
                      record,
                      oldCopy,
                      recreatedAs,
                      reader,
                      readerFirst,
                    };
}

/** What X's arm did, for the per-arm floors. */
type Arm = 'revert' | 'recreate' | 'recreate-delete-first' | 'recreate-deferred' | 'readopt' | 'repoint';

async function run(shape: Shape): Promise<{ broken: string[]; arms: Arm[] }> {
  const oldId = OLD_ID;
  const newId = shape.renamed ? NEW_ID : OLD_ID;
  const xType = shape.form === 'left' ? CUSTOM : TOPIC;
  const x: CompletedOperation = {
    logicalId: 'X',
    changeType: 'UPDATE',
    resourceType: shape.typeChanged ? QUEUE : xType,
    provisionedBy: 'sdk',
    physicalId: newId,
    previousState: rec(oldId, { TopicName: oldId, v: 'old' }, ['D'], xType),
    properties: { TopicName: newId, v: 'new' },
    oldResourceRetained: shape.retained,
    ...(shape.maySurvive !== undefined && { oldResourceMaySurvive: shape.maySurvive }),
    ...(shape.form === 'replaced' && { wasReplaced: true }),
    ...(shape.form === 'not-replaced' && { wasReplaced: false }),
    ...(shape.form === 'left' && { wasReplaced: true, oldPhysicalIdLeftForCleanup: true as const }),
    ...(shape.deletedFirst !== undefined && { oldDeletedBeforeCreate: shape.deletedFirst }),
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
  // X's old record names D. R names X's old copy, its current record X's new
  // one: directly, through U (a record no op changed), or as a resource the
  // deploy created.
  const via = shape.reader === 'via-unchanged' ? 'U' : 'X';
  const d = inPlace('D', [], { old: '', now: '' });
  const r: CompletedOperation =
    shape.reader === 'created'
      ? { logicalId: 'R', changeType: 'CREATE', resourceType: QUEUE, provisionedBy: 'sdk', physicalId: 'R' }
      : inPlace('R', [via], { old: oldId, now: newId });
  const live = new Set<string>(['D', 'R', 'U', newId]);
  if (shape.oldCopy !== 'gone') live.add(oldId);
  const state: Record<string, ResourceState> = {
    D: rec('D', { v: 'new', Ref: '' }),
    R: rec('R', { v: 'new', Ref: newId }, [via]),
  };
  if (shape.reader === 'via-unchanged') state['U'] = rec('U', { Ref: newId }, ['X']);
  const xRecord = (id: string): ResourceState => rec(id, { TopicName: id, v: 'new' }, ['D'], x.resourceType);
  if (shape.record === 'new' || shape.record === 'new+holder') state['X'] = xRecord(newId);
  // H was renamed onto X's old name after X moved off it.
  const h: CompletedOperation = {
    logicalId: 'H',
    changeType: 'UPDATE',
    resourceType: xType,
    provisionedBy: 'sdk',
    physicalId: oldId,
    previousState: rec(H_OLD_ID, { TopicName: H_OLD_ID }, [], xType),
    properties: { TopicName: oldId },
    oldResourceRetained: false,
  };
  const holder = shape.record === 'new+holder';
  if (holder) state['H'] = rec(oldId, { TopicName: oldId }, [], xType);
  if (shape.record === 'old') state['X'] = rec(oldId, { TopicName: oldId, v: 'old' }, ['D'], xType);
  if (shape.record === 'other') state['X'] = xRecord('topic-other-0004');

  const calls: string[] = [];
  const sentR: unknown[] = [];
  const provider = {
    create: vi.fn(async (logicalId: string, _t: string, props: Record<string, unknown>) => {
      calls.push(`create ${logicalId}`);
      const id = shape.recreatedAs === 'fresh' ? FRESH_ID : String(props['TopicName'] ?? logicalId);
      live.add(id);
      return { physicalId: id, attributes: {} };
    }),
    update: vi.fn(
      async (logicalId: string, physicalId: string, _t: string, props: Record<string, unknown>) => {
        calls.push(`update ${logicalId}`);
        if (logicalId === 'R') sentR.push(props['Ref']);
        return { physicalId, wasReplaced: false, attributes: {} };
      }
    ),
    delete: vi.fn(async (logicalId: string, physicalId: string) => {
      calls.push(`delete ${logicalId} ${physicalId}`);
      live.delete(physicalId);
    }),
    readCurrentState: vi.fn(async (physicalId: string) => {
      if (physicalId === oldId && shape.oldCopy === 'unreadable') return {};
      if (physicalId === oldId && shape.oldCopy === 'unknown') throw new Error('InternalFailure');
      return live.has(physicalId) ? { TopicName: physicalId } : RESOURCE_NOT_FOUND;
    }),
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
  const xh = holder ? [x, h] : [x];
  await replayRollback(shape.readerFirst ? [d, r, ...xh] : [d, ...xh, r], state, 'S', ctx);

  const first = (p: (c: string) => boolean): number => calls.findIndex(p);
  const last = (p: (c: string) => boolean): number => calls.findLastIndex(p);
  const xWrite = (c: string): boolean => c === 'create X' || c === 'update X';
  const rWrite = (c: string): boolean => c === 'update R';
  const out: string[] = [];
  if (first(xWrite) >= 0 && last((c) => c === 'update D') > first(xWrite)) {
    out.push('X wrote before D, which its old record names');
  }
  if (first(rWrite) >= 0 && first(rWrite) < last(xWrite)) {
    out.push("R wrote, naming X's old copy, before X's last write");
  }
  // A name handed down: X takes its old name back only after H let go of it.
  const hLetGo = first((c) => c === `delete H ${oldId}`);
  const xCreate = first((c) => c === 'create X');
  if (holder && shape.recreatedAs === 'old' && xCreate >= 0 && !(hLetGo >= 0 && hLetGo < xCreate)) {
    out.push("X re-created under its old name while H still held it");
  }
  // A delete-first reversal's delete is exempt: the forward deleted the old
  // copy under the same references (`orderReplaySteps`).
  if (shape.renamed && shape.deletedFirst !== true) {
    const xDeleteNew = first((c) => c === `delete X ${newId}`);
    const rMovedOff = shape.reader === 'created' ? first((c) => c === 'delete R R') : first(rWrite);
    if (xDeleteNew >= 0 && rMovedOff > xDeleteNew) out.push("X's new copy deleted while R still named it");
  }

  const arms: Arm[] = [];
  const created = calls.includes('create X');
  if (calls.includes('update X')) arms.push('revert');
  if (created && shape.maySurvive === 'deferred') arms.push('recreate-deferred');
  else if (created && shape.deletedFirst === true) arms.push('recreate-delete-first');
  else if (created) arms.push('recreate');
  if (!created && !calls.includes('update X') && calls.includes(`delete X ${newId}`)) arms.push('readopt');
  if (sentR.includes(FRESH_ID)) arms.push('repoint');
  return { broken: out.map((v) => `${JSON.stringify(shape)}: ${v} [${calls.join(', ')}]`), arms };
}

describe('every arm write is ordered as a write (#8632 class)', () => {
  const seen = new Map<Arm, number>();
  const cases = (['direct', 'via-unchanged', 'created'] as const).flatMap((reader) =>
    [false, true].map((readerFirst) => ({ reader, readerFirst }))
  );

  it.each(cases)(
    'no journal shape breaks the replay order (reader $reader, reader first: $readerFirst)',
    async ({ reader, readerFirst }) => {
      const found: string[] = [];
      let count = 0;
      for (const shape of shapesFor(reader, readerFirst)) {
        count++;
        const { broken, arms } = await run(shape);
        found.push(...broken);
        for (const arm of arms) seen.set(arm, (seen.get(arm) ?? 0) + 1);
      }
      expect(count).toBe(9216);
      expect(found).toEqual([]);
    },
    120_000
  );

  // Floors per arm: the enumeration must reach each arm that writes or
  // deletes, or the order check above sees nothing of it.
  it('reaches every arm', () => {
    for (const arm of [
      'revert',
      'recreate',
      'recreate-delete-first',
      'recreate-deferred',
      'readopt',
      'repoint',
    ] as const) {
      expect([arm, (seen.get(arm) ?? 0) > 0]).toEqual([arm, true]);
    }
  });
});
