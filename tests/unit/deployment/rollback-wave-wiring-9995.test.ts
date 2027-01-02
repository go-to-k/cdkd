/** How a wave of rollback steps is wired into the replay, its saves and its journal stamps. */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { SSM, record, replay, type Changed } from './_wave-world.js';
import { earlierReadersOf, runWave, runWaveSteps, waveFrom, waitsOf, withOwnCounts, ReplayEdges } from '../../../src/deployment/rollback-executor/replay-wave.js';
import {
  PendingReversalStamps,
  journalCopyDeletedStamp,
  type RecordReversal,
} from '../../../src/deployment/rollback-executor/reversal-stamp.js';
import type { CompletedOperation, FailedOperation, RollbackReplayResult } from '../../../src/deployment/rollback-executor.js';
import { revertGate } from '../../../src/deployment/rollback-executor/replay-delete-marks.js';
import { rollbackStepHooks } from '../../../src/deployment/deploy-engine/rollback/step-saves.js';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { memoryBucket } from '../state/_journal-v1-scenario.js';
import { ResourceTimeoutError } from '../../../src/utils/error-handler.js';
import { ResourceDeadlineStoppedError } from '../../../src/deployment/resource-deadline.js';
import { markWaitAbandoned } from '../../../src/provisioning/wait-abandoned.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
vi.mock('../../../src/utils/aws-region-resolver.js', async (orig) => ({
  ...(await orig<object>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: vi.fn().mockResolvedValue({ Account: '999999999999' }),
    destroy: vi.fn(),
  })),
  GetCallerIdentityCommand: vi.fn((input) => ({ ...input })),
}));

/** The steps the replay counted as still to run, at each sweep for readers to repoint. */
const sweeps = vi.hoisted(() => [] as string[][]);
vi.mock('../../../src/deployment/rollback-executor/revision-readers.js', async (original) => {
  const actual =
    await original<typeof import('../../../src/deployment/rollback-executor/revision-readers.js')>();
  return {
    ...actual,
    readersToRepoint: (...args: Parameters<typeof actual.readersToRepoint>) => {
      sweeps.push([...args[3]].sort());
      return actual.readersToRepoint(...args);
    },
  };
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const free = (id: string): Changed => ({ id, kind: 'update' });

describe('what may have to run between two steps of a wave', () => {
  it('a late failed op runs as soon as what it waits for is restored', async () => {
    const late: FailedOperation = {
      logicalId: 'Late',
      changeType: 'UPDATE',
      resourceType: SSM,
      physicalId: 'phys-Late',
      previousState: record('Late', { Value: 'old' }, ['B']),
    };
    const order: string[] = [];
    await replay(['D', 'C', 'B', 'A'].map(free), {
      onStart: (id) => void order.push(id),
      extra: {
        lateFailedOps: {
          ops: [late],
          run: async () => {
            order.push('Late');
            return { interrupted: false, movedUpstreams: [], reverted: [] };
          },
        },
      },
    });
    expect(order).toEqual(['A', 'B', 'Late', 'C', 'D']);
  });

  const moved: Changed = {
    id: 'Res',
    kind: 'update',
    type: 'Custom::Thing',
    nowProps: { Name: 'name-2' },
    beforeProps: { Name: 'name-1' },
    op: { wasReplaced: true, oldPhysicalIdLeftForCleanup: true, oldResourceRetained: false },
  };
  const movesBack = {
    answers: (id: string) =>
      id === 'Res'
        ? { physicalId: 'name-1', wasReplaced: true, oldPhysicalIdLeftForCleanup: true as const }
        : {},
  };

  it('a moved-off copy is deleted before the steps that do not read it', async () => {
    const order: string[] = [];
    // F1, in the wave before the move, reads the copy until it is reverted.
    const reads: Changed = {
      id: 'F1',
      kind: 'update',
      now: ['Res'],
      before: [],
      nowProps: { Value: 'phys-Res' },
      beforeProps: { Value: 'plain' },
    };
    await replay([free('G2'), free('G1'), moved, free('F2'), reads], {
      onStart: (id) => void order.push(id),
      ...movesBack,
    });
    expect(order.slice(0, 2).sort()).toEqual(['F1', 'F2']);
    expect(order.slice(2)).toEqual(['Res', 'Res delete', 'G1', 'G2']);
  });

  it('a copy a step of the wave still reads is deleted right after that step', async () => {
    const order: string[] = [];
    const reads: Changed = { id: 'M', kind: 'update', now: ['Res'], nowProps: { Value: 'phys-Res' }, beforeProps: { Value: 'plain' }, before: [] };
    // The dependency of its current record keeps M after Res.
    await replay([free('G2'), free('G1'), reads, moved], {
      onStart: (id) => void order.push(id),
      ...movesBack,
    });
    expect(order).toEqual(['Res', 'M', 'Res delete', 'G1', 'G2']);
  });

  it('a failed step of a wave no longer counts as one still to replay', async () => {
    const order: string[] = [];
    const depends: Changed = {
      id: 'F1',
      kind: 'update',
      now: ['Res'],
      before: [],
      nowProps: { Value: 'plain2' },
      beforeProps: { Value: 'plain' },
    };
    await replay([free('G2'), free('G1'), moved, free('F2'), depends], {
      fails: new Set(['F1']),
      onStart: (id) => void order.push(id),
      ...movesBack,
    });
    expect(order.slice(-4)).toEqual(['Res', 'Res delete', 'G1', 'G2']);
  });

  it('the sweep for readers runs before a wave and after it, never beside its steps', async () => {
    sweeps.length = 0;
    await replay(['A', 'B', 'C'].map(free), { extra: { reversalUpstreams: ['Up'] } });
    expect(sweeps).toEqual([['A', 'B', 'C'], []]);
  });
});

describe('runWave', () => {
  const none = (n: number): Array<Set<number>> => Array.from({ length: n }, () => new Set());

  it('starts nothing after a step throws, waits for the running ones and throws on', async () => {
    const started: number[] = [];
    const ended: number[] = [];
    const run = runWave(none(5), none(5).map(() => []), 2, () => false, async (at) => {
      started.push(at);
      if (at === 0) throw new Error('boom');
      await sleep(5);
      ended.push(at);
      return 'done';
    });
    await expect(run).rejects.toThrow('boom');
    expect(started).toEqual([0, 1]);
    expect(ended).toEqual([1]);
  });
});

describe('steps that read one secret', () => {
  const token = '{{resolve:ssm-secure:/key}}';
  /** Reverts R0.. with the secret in the old record, or for `current` in the one it leaves. */
  const run = async (n: number, fails: number[], current: number[] = []) => {
    const ids = Array.from({ length: n }, (_, i) => `R${i}`);
    const has = (i: number): Record<string, unknown> => ({ Value: `p-${token}-${i}` });
    const records = Object.fromEntries(
      ids.map((id, i) => [id, record(id, current.includes(i) ? has(i) : { Value: `n${i}` })])
    );
    const wave = ids.map((id, i) => ({
      op: {
        logicalId: id,
        changeType: 'UPDATE',
        resourceType: SSM,
        physicalId: `phys-${id}`,
        previousState: record(id, current.includes(i) ? { Value: `o${i}` } : has(i)),
      } as CompletedOperation,
      part: 'all' as const,
    }));
    const spans: Array<[number, number]> = [];
    let clock = 0;
    const waits = ids.map(() => new Set<number>());
    await runWave(waits, earlierReadersOf(wave, records, 'us-east-1'), 20, () => false, async (at) => {
      const start = clock++;
      await sleep(2);
      spans[at] = [start, clock++];
      return fails.includes(at) ? 'incomplete' : 'done';
    });
    return spans;
  };
  const after = (a: [number, number], b: [number, number]): boolean => a[0] > b[1];

  it('wait for the first to look it up, then run together', async () => {
    const s = await run(5, []);
    for (let i = 1; i < 5; i++) expect(after(s[i]!, s[0]!)).toBe(true);
    for (let i = 2; i < 5; i++) expect(after(s[i]!, s[1]!)).toBe(false);
  });

  it('go one at a time until one that looks it up succeeds', async () => {
    const s = await run(5, [0, 1]);
    for (let i = 1; i < 4; i++) expect(after(s[i]!, s[i - 1]!)).toBe(true);
    expect(after(s[4]!, s[2]!)).toBe(true);
    expect(after(s[4]!, s[3]!)).toBe(false);
  });

  it('run together behind the first also where only the failed deploy added the secret', async () => {
    const s = await run(4, [], [0, 1, 2, 3]);
    for (const i of [1, 2, 3]) expect(after(s[i]!, s[0]!)).toBe(true);
    expect(after(s[3]!, s[1]!)).toBe(false);
  });

  it('of two regions wait for a lookup of their own', () => {
    const at = (region: string): ResourceState => ({
      ...record('X', { V: token }),
      referenceProvenance: { [token]: { region } },
    });
    // C records no Region: its lookup is the stack's.
    const records = { A: at('us-west-2'), B: at('us-east-1'), C: record('X', { V: token }) };
    const wave = (['A', 'B', 'C'] as const).map((id) => ({
      op: { logicalId: id, changeType: 'UPDATE', resourceType: SSM, physicalId: id, previousState: records[id] } as CompletedOperation,
      part: 'all' as const,
    }));
    expect(earlierReadersOf(wave, records, 'us-east-1')).toEqual([[], [], [[1]]]);
  });

  it('do not wait for each other to be deleted', () => {
    const records = { A: record('A', { V: token }), B: record('B', { V: token }) };
    const wave = (['A', 'B'] as const).map((id) => ({
      op: { logicalId: id, changeType: 'CREATE', resourceType: SSM, physicalId: id } as CompletedOperation,
      part: 'all' as const,
    }));
    expect(earlierReadersOf(wave, records, 'us-east-1')).toEqual([[], []]);
  });
});

describe('withOwnCounts', () => {
  const total = () =>
    ({ failures: 2, warnings: 0, skipped: 1, interrupted: false }) as unknown as RollbackReplayResult;

  it('says whether the step did all it had to, whatever others counted', async () => {
    const result = total();
    expect(await withOwnCounts(result, async () => undefined)).toBe('done');
    expect(await withOwnCounts(result, async (own) => void own.failures++)).toBe('incomplete');
    expect(await withOwnCounts(result, async (own) => void own.skipped++)).toBe('incomplete');
    expect(result).toMatchObject({ failures: 3, skipped: 2 });
  });
});

describe('a step refused beside another', () => {
  const update = (id: string): Changed => ({ id, kind: 'update' });
  const slowFirst = (id: string): number => (id === 'First' ? 20 : 1);
  // `Second` needs `First`, which nothing records. The replay runs the last completed first.
  const needsFirst = (id: string, spans: ReadonlyMap<string, { end: number }>): boolean =>
    id === 'Second' && spans.get('First')?.end === Infinity;

  for (const kind of ['update', 'create'] as const) {
    it(`runs again after the ones ahead of it, and is then no failure (${kind})`, async () => {
      const ids = ['First', 'Second', 'Third'];
      // Updates are replayed last completed first, independent deletes as they stand.
      const changes = (kind === 'update' ? ids.reverse() : ids).map((id): Changed => ({ id, kind }));
      const one = await replay(changes, { concurrency: 1, refuses: needsFirst });
      const many = await replay(changes, { ms: slowFirst, refuses: needsFirst });
      expect(one.result.failures).toBe(0);
      expect(many.result).toEqual({ ...one.result, rolledBackCreates: expect.anything() });
      expect(many.state).toEqual(one.state);
      expect(many.spans.get('Second')!.start).toBeGreaterThan(many.spans.get('First')!.end);
      expect(many.logger.warn).not.toHaveBeenCalled();
    });
  }

  it('is told and counted once when it is refused again', async () => {
    const sends: string[] = [];
    const { result, state, logger } = await replay([update('Second'), update('First')], {
      ms: slowFirst,
      fails: new Set(['Second']),
      onStart: (id) => void sends.push(id),
    });
    expect(sends).toEqual(['First', 'Second', 'Second']);
    expect(result.failures).toBe(1);
    expect(state['Second']!.properties).toEqual({ Value: 'new-Second' });
    const told = vi.mocked(logger.warn).mock.calls.filter(([line]) => String(line).includes('Rollback failed for'));
    expect(told).toHaveLength(1);
  });

  it('runs again also where a step behind it was in its way', async () => {
    // `First` is refused while `Second`, which the replay runs after it, is being sent.
    const refuses = (id: string, spans: ReadonlyMap<string, { end: number }>): boolean =>
      id === 'First' && spans.get('Second')?.end === Infinity;
    const { result, spans } = await replay([update('Second'), update('First')], {
      ms: (id) => (id === 'First' ? 1 : 20),
      refuses,
    });
    expect(result.failures).toBe(0);
    expect(spans.get('First')!.start).toBeGreaterThan(spans.get('Second')!.end);
  });

  it('is not run again when it ran alone', async () => {
    const sends: string[] = [];
    const chained: Changed = { ...update('Second'), now: ['First'] };
    const { result } = await replay([chained, update('First')], {
      fails: new Set(['First', 'Second']),
      onStart: (id) => void sends.push(id),
    });
    expect(sends.sort()).toEqual(['First', 'Second']);
    expect(result.failures).toBe(2);
  });

  const told = (logger: { warn: unknown }): number =>
    vi.mocked(logger.warn as () => void).mock.calls.filter((line) => String(line).includes('Rollback failed for')).length;

  for (const at of ['its own send', 'another send'] as const) {
    it(`is told and counted where an interrupt during ${at} keeps it from running again`, async () => {
      let stop = false;
      const sends: string[] = [];
      const { result, logger } = await replay([update('Second'), update('First')], {
        ms: slowFirst,
        fails: new Set(['Second']),
        onStart: (id) => {
          sends.push(id);
          if (id === 'Second' && at === 'its own send') stop = true;
          if (id === 'First') setTimeout(() => (stop = true), 10);
        },
        isInterrupted: () => stop,
      });
      expect(sends).toEqual(['First', 'Second']);
      expect(result).toMatchObject({ failures: 1, interrupted: at === 'another send' });
      expect(told(logger)).toBe(1);
    });
  }

  it('runs twice at most, also where others still run', async () => {
    const sends: string[] = [];
    const ids = ['G', 'F', 'E', 'D', 'Second', 'First'];
    const { result } = await replay(ids.map(update), {
      concurrency: 2,
      ms: (id) => (id === 'Second' ? 1 : 5),
      fails: new Set(['Second']),
      onStart: (id) => void sends.push(id),
    });
    expect(sends.filter((id) => id === 'Second')).toHaveLength(2);
    expect(result.failures).toBe(1);
  });

  it('saves the mark of a revert again where the first save failed', async () => {
    const sent: string[] = [];
    let saves = 0;
    const marks = {
      has: () => true,
      admitted: false,
      admit() {
        const now = !this.admitted;
        this.admitted = true;
        return now;
      },
      unadmit() {
        this.admitted = false;
      },
      noteSent: (id: string) => void sent.push(id),
    };
    // Another revert's save lands first; then the one for B fails, and lands on the second try.
    const gate = revertGate(() => marks as never, async () => ++saves !== 2, 'S');
    await gate.beforeRevert('A');
    marks.admitted = false;
    await expect(gate.beforeRevert('B')).rejects.toThrow('was not sent');
    await gate.beforeRevert('B');
    expect(saves).toBe(3);
    expect(sent).toEqual(['A', 'B']);
  });

  it('is told and counted where another step throws before it ran again', async () => {
    const records = { A: record('A', {}), B: record('B', {}) };
    const wave = (['A', 'B'] as const).map((id) => ({
      op: { logicalId: id, changeType: 'UPDATE', resourceType: SSM, physicalId: `phys-${id}`, previousState: records[id] } as CompletedOperation,
      part: 'all' as const,
    }));
    const counts = { failures: 0, warnings: 0, skipped: 0, interrupted: false } as unknown as RollbackReplayResult;
    const { logger } = await replay([], {});
    const notes: string[] = [];
    const wire = { logger, region: 'us-east-1' };
    await expect(
      runWaveSteps(wave, new ReplayEdges(), records, counts, {}, wire, async (op, _own, again) => {
        if (op.logicalId === 'A') return sleep(10).then(() => Promise.reject(new Error('boom')));
        again(new Error('refused'), () => void notes.push('told'), () => void notes.push('failed'));
      })
    ).rejects.toThrow('boom');
    expect(notes).toEqual(['told', 'failed']);
    expect(counts.failures).toBe(1);
  });

  it('is not run again once its failure moved the record', async () => {
    const records: Record<string, ResourceState> = { A: record('A', {}), B: record('B', {}) };
    const wave = (['A', 'B'] as const).map((id) => ({
      op: { logicalId: id, changeType: 'UPDATE', resourceType: SSM, physicalId: `phys-${id}`, previousState: records[id] } as CompletedOperation,
      part: 'all' as const,
    }));
    const counts = { failures: 0, warnings: 0, skipped: 0, interrupted: false } as unknown as RollbackReplayResult;
    const { logger } = await replay([], {});
    let calls = 0;
    await runWaveSteps(wave, new ReplayEdges(), records, counts, {}, { logger, region: 'us-east-1' }, async (op, own, again) => {
      if (op.logicalId === 'A') return sleep(10);
      calls++;
      records['B'] = { ...records['B']!, physicalId: 'moved' };
      if (!again(new Error('moved'), () => undefined, () => undefined)) own.failures++;
    });
    expect([calls, counts.failures]).toEqual([1, 1]);
  });

  it('holds back what waits for it until it ran again', async () => {
    const last: Changed = { id: 'Last', kind: 'create' };
    const second: Changed = { id: 'Second', kind: 'create', now: ['Last'] };
    const first: Changed = { id: 'First', kind: 'create' };
    const { spans, result } = await replay([first, last, second], {
      ms: slowFirst,
      refuses: needsFirst,
    });
    expect(result.failures).toBe(0);
    expect(spans.get('Last')!.start).toBeGreaterThan(spans.get('Second')!.end);
  });

  it.each([
    ['a timeout', new ResourceTimeoutError('B', SSM, 'us-east-1', 1, 'UPDATE', 1)],
    ['a deadline', new ResourceDeadlineStoppedError()],
    ['a wait given up on a request AWS accepted', markWaitAbandoned(new Error('may still be running in AWS'))],
    ['expired credentials', Object.assign(new Error('expired'), { name: 'ExpiredTokenException', $metadata: { httpStatusCode: 400 }, $fault: 'client' })],
    ['a lost answer', Object.assign(new Error('socket'), { code: 'ECONNRESET' })],
    ['a server error', Object.assign(new Error('oops'), { name: 'InternalError', $metadata: { httpStatusCode: 500 }, $fault: 'server' })],
  ])('is not run again after %s', async (_name, cause) => {
    let calls = 0;
    const records = { A: record('A', {}), B: record('B', {}) };
    const wave = (['A', 'B'] as const).map((id) => ({
      op: { logicalId: id, changeType: 'UPDATE', resourceType: SSM, physicalId: `phys-${id}`, previousState: records[id] } as CompletedOperation,
      part: 'all' as const,
    }));
    const counts = { failures: 0, warnings: 0, skipped: 0, interrupted: false } as unknown as RollbackReplayResult;
    const error = new Error('wrapped', { cause });
    const { logger } = await replay([], {});
    await runWaveSteps(wave, new ReplayEdges(), records, counts, {}, { logger, region: 'us-east-1' }, async (op, own, again) => {
      if (op.logicalId === 'A') return sleep(10);
      calls++;
      if (!again(error, () => undefined, () => undefined)) own.failures++;
    });
    expect(calls).toBe(1);
    expect(counts.failures).toBe(1);
  });
});

describe('which steps join, by what the replay does with them', () => {
  const stepOf = (id: string, changeType: 'CREATE' | 'UPDATE', state: ResourceState) => ({
    op: {
      logicalId: id,
      changeType,
      resourceType: SSM,
      physicalId: state.physicalId,
      ...(changeType === 'UPDATE' && { previousState: record(id, { Value: 'old' }) }),
    } as CompletedOperation,
    part: 'all' as const,
  });
  const waveOf = (
    changeType: 'CREATE' | 'UPDATE',
    records: Record<string, ResourceState>,
    orphans: string[] = []
  ): string[] =>
    waveFrom(
      ['A', 'B', 'C'].map((id) => stepOf(id, changeType, records[id] ?? record(id, {}))),
      0,
      { stateResources: records, orphanLogicalIds: new Set(orphans), moves: undefined, heldForNewer: undefined }
    ).map((s) => s.op.logicalId);
  const all = (extra: Partial<ResourceState> = {}): Record<string, ResourceState> => ({
    A: record('A', { Value: 'new' }),
    B: { ...record('B', { Value: 'new' }), ...extra },
    C: record('C', { Value: 'new' }),
  });

  it('a created resource joins only to be deleted', () => {
    expect(waveOf('CREATE', all())).toEqual(['A', 'B', 'C']);
    expect(waveOf('CREATE', all({ deletionPolicy: 'Retain' }))).toEqual(['A']);
    expect(waveOf('CREATE', all(), ['B'])).toEqual(['A']);
  });

  it('an update joins only to be reverted in place', () => {
    expect(waveOf('UPDATE', all())).toEqual(['A', 'B', 'C']);
    expect(waveOf('UPDATE', all(), ['B'])).toEqual(['A']);
    const gone = all();
    delete gone['B'];
    expect(waveOf('UPDATE', gone)).toEqual(['A']);
  });

  it('a step waits for what it reaches through a resource outside the wave', () => {
    const records = { A: record('A', {}, ['U']), U: record('U', {}, ['C']), C: record('C', {}) };
    const wave = [stepOf('C', 'UPDATE', records.C), stepOf('A', 'UPDATE', records.A)];
    expect(waitsOf(wave, new ReplayEdges(), records).map((w) => [...w])).toEqual([[], [0]]);
  });
});

describe('the journal stamps of steps that run together', () => {
  const op = (id: string): CompletedOperation => ({
    logicalId: id,
    changeType: 'UPDATE',
    resourceType: SSM,
    physicalId: `new-${id}`,
    previousState: { ...record(id, {}), physicalId: `old-${id}` },
  });
  let stamped: string[];
  let stamps: PendingReversalStamps;
  beforeEach(() => {
    stamped = [];
    const write: RecordReversal = async (o) => {
      stamped.push(o.logicalId);
      return true;
    };
    stamps = new PendingReversalStamps(write);
  });

  it("no stamp is written on another step's save", async () => {
    stamps.add(op('A'));
    stamps.add(op('B'));
    stamps.stepSaving('B');
    await stamps.flush();
    expect(stamped).toEqual(['A']);
    stamps.stepSaved('B');
    await stamps.flush();
    expect(stamped).toEqual(['A', 'B']);
  });

  it('a step to run again leaves no masked value named by its first try', async () => {
    const first = { ...op('A'), maskedValuesLeft: ['before'] };
    const second = op('B');
    for (const o of [first, second]) {
      stamps.begin(o, { skipped: 0, failures: 0 });
      o.maskedValuesLeft = ['tried'];
      stamps.end(o, true);
      stamps.add(o);
    }
    expect(first.maskedValuesLeft).toEqual(['before']);
    expect(second.maskedValuesLeft).toBeUndefined();
    await stamps.flush();
    expect(stamped).toEqual(['A', 'B']);
  });

  it("a failure of one step refuses that step's stamp alone", async () => {
    const [a, b] = [op('A'), op('B')];
    const counts = { A: { skipped: 0, failures: 0 }, B: { skipped: 0, failures: 0 } };
    stamps.begin(a, counts.A);
    stamps.begin(b, counts.B);
    counts.A.failures++;
    stamps.add(a);
    stamps.add(b);
    stamps.end(a);
    stamps.end(b);
    await stamps.flush();
    expect(stamped).toEqual(['B']);
  });

  it("the replay holds a step's stamp back while its save is open", async () => {
    const log: string[] = [];
    const saving = vi.spyOn(PendingReversalStamps.prototype, 'stepSaving');
    const saved = vi.spyOn(PendingReversalStamps.prototype, 'stepSaved');
    saving.mockImplementation((id) => void log.push(`open ${id}`));
    saved.mockImplementation((id) => void log.push(`close ${id}`));
    try {
      await replay([free('A'), free('B')], {
        afterOp: async (id) => void log.push(`save ${id}`),
        extra: { recordReversal: async () => true },
      });
    } finally {
      saving.mockRestore();
      saved.mockRestore();
    }
    for (const id of ['A', 'B']) {
      expect(log.filter((l) => l.endsWith(id))).toEqual([`open ${id}`, `save ${id}`, `close ${id}`]);
    }
  });

  it('one write stamps every copy deleted since the last', async () => {
    let journal = [op('A'), op('B'), op('C')];
    const rewrite = vi.fn(async (_s: string, _r: string, each: (o: CompletedOperation, s: never) => CompletedOperation) => {
      journal = journal.map((o) => each(o, {} as never));
      return 0;
    });
    const stamp = journalCopyDeletedStamp(
      { backend: { rewriteRollbackJournalOperations: rewrite } as never, stackName: 'S', region: 'us-east-1', logger: {} },
      () => true
    );
    await stamp(op('A'), op('C'));
    expect(rewrite).toHaveBeenCalledTimes(1);
    expect(journal.filter((o) => o.copyDeleted).map((o) => o.logicalId)).toEqual(['A', 'C']);
  });

  it('two rewrites of one journal through the state backend keep both changes', async () => {
    const { client, objects } = memoryBucket();
    const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
    Object.assign(client, {
      send: async (command: unknown) => {
        await sleep(1);
        return send(command);
      },
    });
    const backend = new S3StateBackend(client, { bucket: 'state-bucket', prefix: 'cdkd' });
    await backend.appendRollbackJournalSegment('S', 'us-east-1', {
      timestamp: 2,
      runId: 'run-2',
      reason: 'no-rollback-failure',
      initialDeploy: false,
      operations: [op('A'), op('B')],
    });
    const stamp = (id: string) =>
      backend.rewriteRollbackJournalOperations('S', 'us-east-1', (o) =>
        o.logicalId === id ? { ...o, copyDeleted: true } : o
      );
    await Promise.all([
      stamp('A'),
      backend.addRollbackJournalEvidence('S', 'us-east-1', { heldCopies: { B: ['x'] } }, { timestamp: 2, runId: 'run-2' }),
      stamp('B'),
    ]);
    const [segment] = JSON.parse(objects.get('cdkd/S/us-east-1/rollback-journal.json')!).segments;
    expect(segment.operations.map((o: CompletedOperation) => o.copyDeleted)).toEqual([true, true]);
    expect(segment.heldCopies).toEqual({ B: ['x'] });
  });
});

describe('the saves of the automatic rollback', () => {
  const hooksOver = (log: string[]) => {
    const host: { destroyUnsettled?: unknown } = {};
    const hooks = rollbackStepHooks(
      {
        host: host as never,
        stackName: 'S',
        reverts: { done: () => undefined } as never,
        save: async () => {
          const body = JSON.stringify(host.destroyUnsettled ?? null);
          await sleep(2);
          log.push(`save ${body}`);
          return true;
        },
        flushReads: async () => void log.push('flush'),
      },
      { orphaned: [], rolledBackCreates: [], superseded: [], revisionMoves: new Map() }
    );
    return hooks;
  };

  it('a delete is sent only once a save naming it landed, also when steps share that save', async () => {
    const log: string[] = [];
    const hooks = hooksOver(log);
    await Promise.all([
      hooks.afterOp('First'),
      hooks.afterOp('Second'),
      ...['X', 'Y'].map(async (id) => {
        await hooks.deleteMarks.beforeDelete(id);
        expect(log.some((l) => l.startsWith('save') && l.includes(`"${id}"`)), id).toBe(true);
      }),
    ]);
    // A later delete has a save of its own to wait for, not the one already landed.
    await hooks.deleteMarks.beforeDelete('Z');
    expect(log.at(-1)).toContain('"Z"');
  });

  it('a save asked for after the evidence flush runs after it', async () => {
    const log: string[] = [];
    const hooks = hooksOver(log);
    const first = hooks.afterOp('A');
    // A's save is running: B's waits for the next.
    await sleep(1);
    const second = hooks.afterOp('B');
    const flushed = hooks.flushEvidence();
    await Promise.all([first, second, flushed, hooks.afterOp('C')]);
    expect(log.map((l) => l.split(' ')[0])).toEqual(['save', 'save', 'flush', 'save']);
  });
});
