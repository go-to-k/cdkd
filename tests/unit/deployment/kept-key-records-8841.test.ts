import { describe, it, expect } from 'vite-plus/test';
import {
  displacedKeyRecorder,
  recordRetainedForReadoption,
} from '../../../src/deployment/retained-readoption.js';
import { orphansAfterRollback, type StackOrphanRecord } from '../../../src/types/state.js';
import type { RetainedResource } from '../../../src/state/s3-state-backend.js';

const KEY = 'AWS::IAM::AccessKey';

function backend(initial: RetainedResource[] | null = []) {
  const store = { entries: initial, saves: 0 };
  return Object.assign(store, {
    loadRetainedRecord: async () => store.entries,
    saveRetainedResources: async (_s: string, _r: string, entries: RetainedResource[]) => {
      store.saves++;
      store.entries = entries;
    },
    ensureRetainedTombstone: async () => undefined,
  });
}
const logger = () => {
  const lines: string[] = [];
  return Object.assign(lines, { warn: (m: string) => void lines.push(m) });
};
const orphan = (logicalId: string, physicalId: string, resourceType = KEY): StackOrphanRecord => ({
  logicalId,
  orphanedAt: 1,
  state: { physicalId, resourceType, properties: {} },
});

describe("a later keep of the same logical id never erases an earlier kept key's record", () => {
  it('retained.json keeps every kept key of a logical id, and the latest entry of any other type', async () => {
    const b = backend([
      { logicalId: 'Key', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE' },
      { logicalId: 'Bucket', resourceType: 'AWS::S3::Bucket', physicalId: 'old-bucket' },
    ]);
    await recordRetainedForReadoption(b, 'S', 'us-east-1', [
      { logicalId: 'Key', resourceType: KEY, physicalId: 'AKIAK2EXAMPLE' },
      { logicalId: 'Bucket', resourceType: 'AWS::S3::Bucket', physicalId: 'new-bucket' },
    ], logger());
    expect(b.entries!.map((e) => e.physicalId).sort()).toEqual(['AKIAK1EXAMPLE', 'AKIAK2EXAMPLE', 'new-bucket']);
    // The same key kept again is one entry.
    await recordRetainedForReadoption(b, 'S', 'us-east-1', [
      { logicalId: 'Key', resourceType: KEY, physicalId: 'AKIAK2EXAMPLE' },
    ], logger());
    expect(b.entries!.filter((e) => e.physicalId === 'AKIAK2EXAMPLE')).toHaveLength(1);
  });

  it("a rollback orphan that replaces an earlier kept key's orphan moves that key to retained.json first", async () => {
    const previous = { orphans: [orphan('Key', 'AKIAK1EXAMPLE'), orphan('Queue', 'q1', 'AWS::SQS::Queue')] };
    const newly = [orphan('Key', 'AKIAK2EXAMPLE'), orphan('Queue', 'q2', 'AWS::SQS::Queue')];
    // The orphan list still holds one row per logical id.
    expect(orphansAfterRollback(previous, newly).orphans!.map((o) => o.state.physicalId)).toEqual([
      'AKIAK2EXAMPLE',
      'q2',
    ]);
    const b = backend(null);
    const keep = displacedKeyRecorder(b, 'S', 'us-east-1', logger());
    await keep(previous, newly);
    expect(b.entries).toEqual([{ logicalId: 'Key', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE' }]);
    // Each save of the rollback asks again; a key already written is not written twice.
    await keep(previous, newly);
    expect(b.saves).toBe(1);
    // Nothing displaced, nothing written: no extra S3 call on an ordinary rollback.
    const quiet = backend();
    await displacedKeyRecorder(quiet, 'S', 'us-east-1', logger())({ orphans: [orphan('Key', 'AKIAK1EXAMPLE')] }, [orphan('Key', 'AKIAK1EXAMPLE')]);
    expect(quiet.saves).toBe(0);
  });

  it('a failed write warns with the key and its consequence, and is tried again at the next save', async () => {
    const b = backend();
    let fail = true;
    const save = b.saveRetainedResources;
    b.saveRetainedResources = async (...args) => {
      if (fail) throw new Error('SlowDown');
      return save(...args);
    };
    const lines = logger();
    const keep = displacedKeyRecorder(b, 'S', 'us-east-1', lines);
    const previous = { orphans: [orphan('Key', 'AKIAK1EXAMPLE')] };
    await keep(previous, [orphan('Key', 'AKIAK2EXAMPLE')]);
    expect(lines.join('\n')).toMatch(/AKIAK1EXAMPLE.*later delete of their IAM user/s);
    fail = false;
    await keep(previous, [orphan('Key', 'AKIAK2EXAMPLE')]);
    expect(b.entries!.map((e) => e.physicalId)).toEqual(['AKIAK1EXAMPLE']);
  });
});
