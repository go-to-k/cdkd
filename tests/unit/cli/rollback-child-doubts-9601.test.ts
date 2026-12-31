import { describe, expect, it } from 'vite-plus/test';
import { childDoubts } from '../../../src/cli/commands/rollback/preview-repoints.js';
import { restoredFingerprint } from '../../../src/state/newer-ids.js';
import { splitImportedOps, type RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';

const topic = (tag: string): ResourceState =>
  ({ physicalId: 'a-1', resourceType: 'AWS::SNS::Topic', properties: { Tag: tag }, attributes: {}, dependencies: [] }) as ResourceState;
const k = (tag: string): ResourceState =>
  ({ physicalId: 'k-1', resourceType: 'AWS::SNS::Subscription', properties: { Tag: tag }, attributes: {}, dependencies: ['A'] }) as ResourceState;
const update = (logicalId: string, before: ResourceState, after: ResourceState) => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType: before.resourceType,
  provisionedBy: 'sdk',
  physicalId: before.physicalId,
  properties: after.properties,
  previousState: before,
});
const segment = (timestamp: number, reason: string, ops: unknown[]): RollbackJournalSegment =>
  ({ timestamp, runId: `r${timestamp}`, reason, initialDeploy: false, operations: ops }) as unknown as RollbackJournalSegment;
const proof = (logicalId: string, record: ResourceState) => ({ [logicalId]: restoredFingerprint(record)! });

describe('a child segment the run checks against the proofs it saved (#9601)', () => {
  const r1 = segment(1, 'nested-pending-parent', [update('A', topic('old'), topic('new'))]);

  it('doubts a proof an earlier pass saved that the record no longer matches', () => {
    // r3 is the child's own failed deploy: it stays, its proof names k1, and r2 put K back to k0.
    const r2 = segment(2, 'nested-pending-parent', [update('K', k('k0'), k('k1'))]);
    const r3 = segment(3, 'no-rollback-failure', [update('K', k('k1'), k('k2'))]);
    const planned = new Map([
      [`2|r2`, proof('K', k('k0'))],
      [`3|r3`, proof('K', k('k1'))],
    ]);
    const doubts = childDoubts([r1, r2, r3], r1, planned, new Map(), { A: topic('new'), K: k('k0') }, [r1]);
    expect(doubts).toContain('K');
  });

  it('doubts what a drop of one parent run leaves while a newer one stays', () => {
    // r3's pass warns and stays; r2's drops: r3's proof names k1 while r2 put K back to k0.
    const r2 = segment(2, 'nested-pending-parent', [update('K', k('k0'), k('k1'))]);
    const r3 = segment(3, 'nested-pending-parent', [update('K', k('k1'), k('k2'))]);
    const planned = new Map([
      [`2|r2`, proof('K', k('k0'))],
      [`3|r3`, proof('K', k('k1'))],
    ]);
    const doubts = childDoubts([r1, r2, r3], r1, planned, new Map(), { A: topic('new'), K: k('k0') }, [r1]);
    expect(doubts).toContain('K');
  });

  it('tells apart two runs that share a timestamp', () => {
    const r2 = segment(2, 'nested-pending-parent', [update('K', k('k0'), k('k1'))]);
    const r3 = { ...segment(2, 'nested-pending-parent', [update('K', k('k1'), k('k2'))]), runId: 'r3' };
    const planned = new Map([
      ['2|r2', proof('K', k('k0'))],
      ['2|r3', proof('K', k('k1'))],
    ]);
    const doubts = childDoubts([r1, r2, r3], r1, planned, new Map(), { A: topic('new'), K: k('k0') }, [r1]);
    expect(doubts).toContain('K');
  });

  it('keeps a segment whose displaced op always warns', () => {
    const z = topic('z0');
    const r2 = {
      ...segment(2, 'nested-pending-parent', [update('K', k('k0'), k('k1')), update('Z', z, topic('z1'))]),
      importedResources: [{ logicalId: 'Z', physicalId: 'z-other', resourceType: 'AWS::SNS::Topic' }],
    } as unknown as RollbackJournalSegment;
    expect(splitImportedOps(r2.operations, r2).displaced).toHaveLength(1);
    const r3 = segment(3, 'no-rollback-failure', [update('K', k('k1'), k('k2'))]);
    const planned = new Map([
      [`2|r2`, proof('K', k('k0'))],
      [`3|r3`, proof('K', k('k1'))],
    ]);
    const doubts = childDoubts([r1, r2, r3], r1, planned, new Map(), { A: topic('new'), K: k('k0') }, [r1]);
    expect(doubts).not.toContain('K');
  });
});
