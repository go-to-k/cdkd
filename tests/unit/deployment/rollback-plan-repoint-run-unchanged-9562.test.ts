/**
 * go-to-k/cdkd#9562: past a newer-reader check a move may decide, the plan walks segments main's
 * plan never walked, so it must not ask AWS anything whose answer it notes on an op the run reads
 * (`recheckFailedPlan` marks a failed CREATE proven distinct).
 */
import { describe, it, expect, vi } from 'vite-plus/test';

const recheck = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../../src/deployment/rollback-executor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/rollback-executor.js')>();
  return {
    ...actual,
    recheckFailedPlan: (...args: Parameters<typeof actual.recheckFailedPlan>) => {
      recheck.calls++;
      return actual.recheckFailedPlan(...args);
    },
  };
});

import { planText, reader, replacedX, unchangedReader, upstream, type Journal } from './_repoint-plan-harness.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

// A record naming a dynamic reference is never proven restored, so main's check stays sure of it.
const unprovable = (record: ResourceState): ResourceState => ({
  ...record,
  properties: { ...record.properties, Secret: '{{resolve:secretsmanager:s}}' },
});

describe('the plan leaves the run as main does (#9562)', () => {
  it('asks nothing of AWS for a segment main stops at, which only a move lets it reach', async () => {
    const a = (tag: string) => ({ ...upstream('a-1', tag), dependencies: [] });
    const inPlaceA = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'a-1',
      properties: { Tag: 'new' },
      previousState: a('old'),
    } as unknown as CompletedOperation;
    const t = unprovable({ ...reader('t-1', 'x-old-1'), dependencies: ['X', 'A'] });
    const failedF = {
      logicalId: 'F',
      changeType: 'CREATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'f-1',
      attemptedProperties: { Tag: 'new' },
    } as unknown as FailedOperation;
    const journal: Journal = {
      segments: [
        { ops: [inPlaceA], failed: [failedF] },
        { ops: [replacedX('x-old-1', 'x-new-2'), unchangedReader('T', t)] },
      ],
      state: { X: upstream('x-new-2', 'new'), A: a('new'), T: t, F: upstream('f-other', 'new') },
      revertFailed: true,
    };
    recheck.calls = 0;
    const shown = await planText(journal);
    expect(shown).toMatch(/May be REFUSED at run time: Not rolling back this journal segment: T,/);
    expect(recheck.calls).toBe(0);
  });

  it('asks AWS as main does where no newer resource reads what the segment changes', async () => {
    const t = { ...reader('t-1', 'x-old-1'), dependencies: ['X'] };
    const failedF = {
      logicalId: 'F',
      changeType: 'CREATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'f-1',
      attemptedProperties: { Tag: 'new' },
    } as unknown as FailedOperation;
    const journal: Journal = {
      segments: [
        { ops: [], failed: [failedF] },
        { ops: [replacedX('x-old-1', 'x-new-2'), unchangedReader('T', t)] },
      ],
      state: { X: upstream('x-new-2', 'new'), T: t, F: upstream('f-other', 'new') },
      revertFailed: true,
    };
    recheck.calls = 0;
    const shown = await planText(journal);
    expect(shown).not.toMatch(/^ *REFUSED:/m);
    expect(recheck.calls).toBe(1);
  });

  it('asks AWS as main does past a check only a move may trip, which main walks past', async () => {
    const t = { ...reader('t-1', 'x-old-1'), dependencies: ['X', 'F'] };
    const failedF = {
      logicalId: 'F',
      changeType: 'CREATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'f-1',
      attemptedProperties: { Tag: 'new' },
    } as unknown as FailedOperation;
    const journal: Journal = {
      segments: [
        { ops: [], failed: [failedF] },
        { ops: [replacedX('x-old-1', 'x-new-2'), unchangedReader('T', t)] },
      ],
      state: { X: upstream('x-new-2', 'new'), T: t, F: upstream('f-other', 'new') },
      revertFailed: true,
    };
    recheck.calls = 0;
    const shown = await planText(journal);
    expect(shown).toMatch(/May be REFUSED at run time: a resource this rollback may move/);
    expect(recheck.calls).toBe(1);
  });

  it('stops asking AWS where main stops, even past an earlier check only a move may trip', async () => {
    const failed = (logicalId: string) =>
      ({
        logicalId,
        changeType: 'CREATE',
        resourceType: 'AWS::SNS::Topic',
        provisionedBy: 'sdk',
        physicalId: `${logicalId.toLowerCase()}-1`,
        attemptedProperties: { Tag: 'new' },
      }) as unknown as FailedOperation;
    const a = (tag: string) => ({ ...upstream('a-1', tag), dependencies: [] });
    const inPlaceA = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'a-1',
      properties: { Tag: 'new' },
      previousState: a('old'),
    } as unknown as CompletedOperation;
    const t = unprovable({ ...reader('t-1', 'x-old-1'), dependencies: ['X', 'G', 'A'] });
    const journal: Journal = {
      segments: [
        { ops: [inPlaceA], failed: [failed('F')] },
        { ops: [], failed: [failed('G')] },
        { ops: [replacedX('x-old-1', 'x-new-2'), unchangedReader('T', t)] },
      ],
      state: {
        X: upstream('x-new-2', 'new'),
        T: t,
        A: a('new'),
        F: upstream('f-other', 'new'),
        G: upstream('g-other', 'new'),
      },
      revertFailed: true,
    };
    recheck.calls = 0;
    const shown = await planText(journal);
    expect(shown).toMatch(/May be REFUSED at run time: Not rolling back this journal segment: T,/);
    // Main asks for the middle segment and stops at the oldest: so does the plan.
    expect(recheck.calls).toBe(1);
  });

  it('asks AWS as main does where a move puts a newer proof in doubt, which main walks past', async () => {
    const a = (tag: string) => ({ ...upstream('a-1', tag), dependencies: [] });
    const inPlaceA = {
      logicalId: 'A',
      changeType: 'UPDATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'a-1',
      properties: { Tag: 'new' },
      previousState: a('old'),
    } as unknown as CompletedOperation;
    const t = { ...reader('t-1', 'x-old-1'), dependencies: ['X', 'A'] };
    const failedF = {
      logicalId: 'F',
      changeType: 'CREATE',
      resourceType: 'AWS::SNS::Topic',
      provisionedBy: 'sdk',
      physicalId: 'f-1',
      attemptedProperties: { Tag: 'new' },
    } as unknown as FailedOperation;
    const journal: Journal = {
      segments: [
        { ops: [inPlaceA], failed: [failedF] },
        { ops: [replacedX('x-old-1', 'x-new-2'), unchangedReader('T', t)] },
      ],
      state: { X: upstream('x-new-2', 'new'), A: a('new'), T: t, F: upstream('f-other', 'new') },
      revertFailed: true,
    };
    recheck.calls = 0;
    const shown = await planText(journal);
    expect(shown).toMatch(/May be REFUSED at run time: Not rolling back this journal segment: T,/);
    expect(shown).not.toMatch(/^ *REFUSED:/m);
    expect(recheck.calls).toBe(1);
  });
});
