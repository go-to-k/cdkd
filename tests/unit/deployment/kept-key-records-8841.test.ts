import { describe, it, expect } from 'vite-plus/test';
import {
  clearReadoptedRetained,
  displacedKeyRecorder,
  keptAccessKeyWriter,
  KeptForReadoption,
  recordRetainedForReadoption,
} from '../../../src/deployment/retained-readoption.js';
import {
  displacedOrphanKeys,
  orphansAfterRollback,
  type StackOrphanRecord,
} from '../../../src/types/state.js';
import type { RetainedResource } from '../../../src/state/s3-state-backend.js';
import { RetainedTimeUnconfirmedError } from '../../../src/state/retained-time.js';
import {
  accessKeyDeleteRefusal,
  keepRetainedAccessKeys,
  stackRecordsAccessKey,
  withStackAccessKeys,
} from '../../../src/deployment/stack-access-keys.js';
import { noteRetainedResource } from '../../../src/provisioning/providers/create-token-ledger.js';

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
  // The writer replaces an id's entries as main did; the storage write carries the earlier key over
  // (tests/unit/state/kept-key-removals-8841.test.ts).
  it('a bulk save replaces only the copies it writes and keeps every other entry (#9594)', async () => {
    const b = backend([
      { logicalId: 'Key', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE' },
      { logicalId: 'Bucket', resourceType: 'AWS::S3::Bucket', physicalId: 'old-bucket' },
    ]);
    await recordRetainedForReadoption(b, 'S', 'us-east-1', [
      { logicalId: 'Key', resourceType: KEY, physicalId: 'AKIAK2EXAMPLE' },
      { logicalId: 'Bucket', resourceType: 'AWS::S3::Bucket', physicalId: 'new-bucket' },
    ], logger());
    const all = ['AKIAK1EXAMPLE', 'AKIAK2EXAMPLE', 'new-bucket', 'old-bucket'];
    expect(b.entries!.map((e) => e.physicalId).sort()).toEqual(all);
    await recordRetainedForReadoption(b, 'S', 'us-east-1', [
      { logicalId: 'Queue', resourceType: 'AWS::SQS::Queue', physicalId: 'q' },
    ], logger());
    expect(b.entries!.map((e) => e.physicalId).sort()).toEqual([...all, 'q']);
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
    const inScope = <T>(fn: () => Promise<T>): Promise<T> =>
      withStackAccessKeys(false, fn, undefined, keptAccessKeyWriter(b, 'S', 'us-east-1'));
    const keep = displacedKeyRecorder('S', logger());
    await inScope(async () => {
      await keep(previous, newly);
      expect(b.entries).toEqual([{ logicalId: 'Key', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE' }]);
      // Each save of the rollback asks again; a key already written is not written twice.
      await keep(previous, newly);
      expect(b.saves).toBe(1);
      // Through the choke point: the operation's later deletes see it at once.
      expect(stackRecordsAccessKey('AKIAK1EXAMPLE')).toBe(true);
    });
    // Nothing displaced, nothing written: no extra S3 call on an ordinary rollback.
    const quiet = backend();
    await withStackAccessKeys(false, () =>
      displacedKeyRecorder('S', logger())({ orphans: [orphan('Key', 'AKIAK1EXAMPLE')] }, [orphan('Key', 'AKIAK1EXAMPLE')]),
      undefined, keptAccessKeyWriter(quiet, 'S', 'us-east-1'));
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
    const keep = displacedKeyRecorder('S', lines);
    const previous = { orphans: [orphan('Key', 'AKIAK1EXAMPLE')] };
    await withStackAccessKeys(false, async () => {
      // A failed write answers false: the caller does not save the state that drops the row.
      expect(await keep(previous, [orphan('Key', 'AKIAK2EXAMPLE')])).toBe(false);
      expect(lines.join('\n')).toMatch(/AKIAK1EXAMPLE.*state is not saved/s);
      fail = false;
      expect(await keep(previous, [orphan('Key', 'AKIAK2EXAMPLE')])).toBe(true);
    }, undefined, keptAccessKeyWriter(b, 'S', 'us-east-1'));
    expect(b.entries!.map((e) => e.physicalId)).toEqual(['AKIAK1EXAMPLE']);
  });

  it('an unconfirmed write time still counts as written', async () => {
    const b = backend();
    b.saveRetainedResources = async () => {
      throw new RetainedTimeUnconfirmedError(new Error('SlowDown'));
    };
    const keep = displacedKeyRecorder('S', logger());
    await withStackAccessKeys(false, async () => {
      expect(await keep({ orphans: [orphan('Key', 'AKIAK1EXAMPLE')] }, [orphan('Key', 'AKIAK2EXAMPLE')])).toBe(true);
    }, undefined, keptAccessKeyWriter(b, 'S', 'us-east-1'));
  });

  // Codex M95: with no writer bound nothing durable is written, so the save that drops the row
  // is refused rather than let through.
  it('with no writer in scope it refuses the save', async () => {
    const lines = logger();
    const keep = displacedKeyRecorder('S', lines);
    const previous = { orphans: [orphan('Key', 'AKIAK1EXAMPLE')] };
    expect(await keep(previous, [orphan('Key', 'AKIAK2EXAMPLE')])).toBe(false);
    expect(await withStackAccessKeys(false, () => keep(previous, [orphan('Key', 'AKIAK2EXAMPLE')]))).toBe(false);
    expect(lines.join('\n')).toMatch(/state is not saved/);
  });

  // Codex M94: appending a kept key keeps every other entry, a same-logical-id one of another
  // type included.
  it('the key writer appends and keeps every other entry', async () => {
    const b = backend([{ logicalId: 'Q', resourceType: 'AWS::SQS::Queue', physicalId: 'q-url' }]);
    const write = keptAccessKeyWriter(b, 'S', 'us-east-1');
    await write({ logicalId: 'Q', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE' });
    expect(b.entries).toEqual([
      { logicalId: 'Q', resourceType: 'AWS::SQS::Queue', physicalId: 'q-url' },
      { logicalId: 'Q', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE' },
    ]);
    // A key already listed is not written again.
    await write({ logicalId: 'Q', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE' });
    expect(b.saves).toBe(1);
  });

  it('a later orphan of another type under the same id string still displaces the kept key', () => {
    const displaced = displacedOrphanKeys({ orphans: [orphan('Key', 'shared-id')] }, [
      orphan('Key', 'shared-id', 'AWS::SSM::Parameter'),
    ]);
    expect(displaced).toEqual([{ logicalId: 'Key', resourceType: KEY, physicalId: 'shared-id' }]);
  });
});

describe('a Retain arm records the access key it keeps before its record is let go', () => {
  const entry = { logicalId: 'Key', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE' };

  it('writes retained.json, and a failed write throws so the record is kept', async () => {
    const b = backend(null);
    await keptAccessKeyWriter(b, 'S', 'us-east-1')(entry);
    expect(b.entries).toEqual([entry]);
    const failing = backend();
    failing.saveRetainedResources = async () => {
      throw new Error('SlowDown');
    };
    await expect(keptAccessKeyWriter(failing, 'S', 'us-east-1')(entry)).rejects.toThrow(
      /AKIAK1EXAMPLE.*not let go/s
    );
    const unconfirmed = backend();
    unconfirmed.saveRetainedResources = async () => {
      throw new RetainedTimeUnconfirmedError(new Error('SlowDown'));
    };
    await expect(keptAccessKeyWriter(unconfirmed, 'S', 'us-east-1')(entry)).resolves.toBeUndefined();
  });

  it('overlapping writes of one stack never lose an entry', async () => {
    const b = backend([]);
    const load = b.loadRetainedRecord;
    b.loadRetainedRecord = async () => {
      const read = await load();
      await new Promise((r) => setTimeout(r, 5));
      return read;
    };
    const write = keptAccessKeyWriter(b, 'S', 'us-east-1');
    await Promise.all([
      write(entry),
      write({ ...entry, logicalId: 'Other', physicalId: 'AKIAK2EXAMPLE' }),
      recordRetainedForReadoption(b, 'S', 'us-east-1', [
        { logicalId: 'Bucket', resourceType: 'AWS::S3::Bucket', physicalId: 'b' },
      ], logger()),
    ]);
    expect(b.entries!.map((e) => e.physicalId).sort()).toEqual(['AKIAK1EXAMPLE', 'AKIAK2EXAMPLE', 'b']);
  });

  it("a read taken before another write finished is not saved over that write", async () => {
    const b = backend([]);
    const kept = new KeptForReadoption(b, 'S', 'us-east-1', logger());
    kept.add({ logicalId: 'Bucket', resourceType: 'AWS::S3::Bucket', physicalId: 'b' });
    await new Promise((r) => setTimeout(r, 0));
    await keptAccessKeyWriter(b, 'S', 'us-east-1')(entry);
    await kept.flush();
    expect(b.entries!.map((e) => e.physicalId).sort()).toEqual(['AKIAK1EXAMPLE', 'b']);
  });

  it('noteRetainedResource writes through the scope once per key, and a later user-delete guard sees it', async () => {
    const written: unknown[] = [];
    await withStackAccessKeys(
      false,
      async () => {
        await noteRetainedResource(KEY, 'Key', 'AKIAK1EXAMPLE');
        await noteRetainedResource(KEY, 'Key', 'AKIAK1EXAMPLE');
        await noteRetainedResource('AWS::SQS::Queue', 'Q', 'q');
        expect(accessKeyDeleteRefusal('AKIAK1EXAMPLE', 'u', 'Other')).toBeDefined();
      },
      undefined,
      async (e) => void written.push(e)
    );
    expect(written).toEqual([entry]);
  });

  it('a failed write fails the arm and leaves the key unmarked, so a retry writes it again', async () => {
    let fail = true;
    const written: unknown[] = [];
    await withStackAccessKeys(
      false,
      async () => {
        await expect(noteRetainedResource(KEY, 'Key', 'AKIAK1EXAMPLE')).rejects.toThrow('down');
        fail = false;
        await noteRetainedResource(KEY, 'Key', 'AKIAK1EXAMPLE');
      },
      undefined,
      async (e) => {
        if (fail) throw new Error('down');
        written.push(e);
      }
    );
    expect(written).toEqual([entry]);
  });
});

describe('the kept-key choke point', () => {
  it('protects the key for the rest of the operation even when its write fails', async () => {
    await withStackAccessKeys(
      false,
      async () => {
        await expect(keepRetainedAccessKeys(KEY, 'Key', 'AKIAK1EXAMPLE')).rejects.toThrow('down');
        expect(stackRecordsAccessKey('AKIAK1EXAMPLE')).toBe(true);
        expect(accessKeyDeleteRefusal('AKIAK1EXAMPLE', 'u', 'Key')).toBeDefined();
      },
      undefined,
      async () => {
        throw new Error('down');
      }
    );
  });

  it('touches nothing for another type', async () => {
    const write = async (): Promise<void> => {
      throw new Error('must not be called');
    };
    await withStackAccessKeys(
      false,
      () => keepRetainedAccessKeys('AWS::EFS::FileSystem', 'Fs', 'fs-1'),
      undefined,
      write
    );
  });
});

describe('a re-adopt clears only its own entry, in the stack write queue', () => {
  const kept = (entries: RetainedResource[]) => {
    const b = backend(entries);
    return Object.assign(b, { loadRetainedResources: async () => b.entries ?? [] });
  };

  it('keeps a kept key that shares the logical id of a re-adopted queue', async () => {
    const b = kept([
      { logicalId: 'Key', resourceType: KEY, physicalId: 'AKIAK1EXAMPLE' },
      { logicalId: 'Key', resourceType: 'AWS::SQS::Queue', physicalId: 'q' },
    ]);
    await clearReadoptedRetained(b, 'S', 'us-east-1', [
      { resourceType: 'AWS::SQS::Queue', physicalId: 'q' },
    ]);
    expect(b.entries!.map((e) => e.physicalId)).toEqual(['AKIAK1EXAMPLE']);
  });

  it('never saves over a key written while it read', async () => {
    const b = kept([{ logicalId: 'Q', resourceType: 'AWS::SQS::Queue', physicalId: 'q' }]);
    const load = b.loadRetainedResources;
    b.loadRetainedResources = async () => {
      const read = await load();
      await new Promise((r) => setTimeout(r, 5));
      return read;
    };
    await Promise.all([
      clearReadoptedRetained(b, 'S', 'us-east-1', [{ resourceType: 'AWS::SQS::Queue', physicalId: 'q' }]),
      keptAccessKeyWriter(b, 'S', 'us-east-1')({
        logicalId: 'Key',
        resourceType: KEY,
        physicalId: 'AKIAK2EXAMPLE',
      }),
    ]);
    expect(b.entries!.map((e) => e.physicalId)).toEqual(['AKIAK2EXAMPLE']);
  });
});
