/**
 * go-to-k/cdkd#9241: a Retain-kept nested row's child records move to a stack of their own before
 * the row is dropped, so a re-added row starts an empty child and its rollback deletes only that.
 */
import { describe, it, expect, beforeEach } from 'vite-plus/test';
import {
  detachKeptNestedChild,
  keepRetainedNestedChild,
  refuseInertDetachedCopy,
  retainedChildStackName,
  detachedFromOf,
  detachingToOf,
  refuseDetachingSource,
} from '../../../src/deployment/retained-nested-child.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { moveRetainedEntries } from '../../../src/deployment/retained-readoption.js';
import { buildCdkdStateStackTree } from '../../../src/cli/commands/export/stack-tree.js';
import {
  FakeDetachBackend,
  REGION,
  TABLE,
  NESTED_ROW,
  childRecord,
  NO_EXPORTS,
} from './_nested-detach-backend.js';

const ID = '0b9a1f4e-2c3d-4e5f-8a9b-0c1d2e3f4a5b';
const asBackend = (b: FakeDetachBackend): S3StateBackend => b as unknown as S3StateBackend;

function seed(b: FakeDetachBackend, withGrandchild = false): string {
  b.put(
    childRecord(
      'P~A',
      withGrandchild ? { ...TABLE, G: NESTED_ROW } : { ...TABLE },
      { stackInstanceId: ID }
    )
  );
  if (withGrandchild) {
    b.put(childRecord('P~A~G', { Q: { physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: {} } }));
  }
  return retainedChildStackName('P', 'A', REGION, ID);
}

describe('retainedChildStackName', () => {
  it('is deterministic per lifetime, top-level and distinct across lifetimes', () => {
    const a = retainedChildStackName('P', 'A', REGION, ID);
    expect(a).toBe(retainedChildStackName('P', 'A', REGION, ID));
    expect(a).toMatch(/^P-A-retained-[0-9a-f]{12}$/);
    expect(a).not.toBe(retainedChildStackName('P', 'A', REGION, undefined));
    expect(a).not.toBe(retainedChildStackName('P', 'A', 'eu-west-1', ID));
    expect(retainedChildStackName('P~A', 'G', REGION, ID)).not.toContain('~');
  });
});

describe('detachKeptNestedChild', () => {
  let b: FakeDetachBackend;
  beforeEach(() => {
    b = new FakeDetachBackend();
  });

  it('moves the child and its grandchild under the new name and deletes the sources', async () => {
    const target = seed(b, true);
    b.retained.set(JSON.stringify(['P~A', REGION]), [
      { logicalId: 'Old', resourceType: 'AWS::S3::Bucket', physicalId: 'kept-bucket' },
    ]);
    expect(await detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).toBe(target);
    expect(b.read('P~A', REGION)).toBeUndefined();
    expect(b.read('P~A~G', REGION)).toBeUndefined();
    const top = b.read(target, REGION)!;
    expect(top.resources['T']!.physicalId).toBe('kept-table');
    expect(top.parentStack).toBeUndefined();
    expect(top.parentLogicalId).toBeUndefined();
    expect(top.stackInstanceId).toBe(ID);
    expect(detachedFromOf(top)).toEqual({
      stackName: 'P~A',
      region: REGION,
      removing: true,
      complete: true,
    });
    expect(detachedFromOf(b.read(`${target}~G`, REGION))).toEqual({
      stackName: 'P~A~G',
      region: REGION,
      removing: true,
      complete: true,
    });
    const grand = b.read(`${target}~G`, REGION)!;
    expect(grand.parentStack).toBe(target);
    expect(grand.parentLogicalId).toBe('G');
    expect(grand.resources['Q']!.physicalId).toBe('q');
    expect(b.retained.get(JSON.stringify([target, REGION]))).toEqual([
      { logicalId: 'Old', resourceType: 'AWS::S3::Bucket', physicalId: 'kept-bucket' },
    ]);
    expect(b.retained.get(JSON.stringify(['P~A', REGION]))).toEqual([]);
    // Deepest source first, every copy before any source goes.
    const order = b.calls.filter((c) => c.startsWith('saveState') || c.startsWith('deleteState'));
    expect(order).toEqual([
      `saveState ${target}`,
      `saveState ${target}~G`,
      'saveState P~A',
      'saveState P~A~G',
      `saveState ${target}`,
      `saveState ${target}~G`,
      'deleteState P~A~G',
      'deleteState P~A',
      `saveState ${target}~G`,
      `saveState ${target}`,
    ]);
  });

  it('is a no-op when the row has no child record', async () => {
    expect(await detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).toBeUndefined();
    expect(b.states.size).toBe(0);
  });

  // Every interrupt point of the move: a re-run of the same command ends in the same state, and
  // the kept resources are named by a record at every point.
  const steps = [
    'saveState',
    'saveState#2',
    'deleteState',
    'deleteState#2',
    'saveState#3',
    'saveState#4',
    'saveState#5',
    'saveState#6',
  ] as const;
  for (const step of steps) {
    it(`converges when re-run after an interrupt at ${step}`, async () => {
      const target = seed(b, true);
      const [op, nth] = step.split('#') as [string, string | undefined];
      let seen = 0;
      b.failOn = (o) => o === op && ++seen === Number(nth ?? 1);
      await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow(
        /injected/
      );
      const named = [...b.states.values()].some((s) => s.state.resources['T']?.physicalId === 'kept-table');
      expect(named).toBe(true);
      b.failOn = undefined;
      await detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION);
      expect(b.read('P~A', REGION)).toBeUndefined();
      expect(b.read('P~A~G', REGION)).toBeUndefined();
      expect(b.read(target, REGION)!.resources['T']!.physicalId).toBe('kept-table');
      expect(b.read(`${target}~G`, REGION)!.resources['Q']!.physicalId).toBe('q');
      // A re-run with no source left completes this row's pending copies.
      expect(detachedFromOf(b.read(target, REGION))?.complete).toBe(true);
      expect(detachedFromOf(b.read(`${target}~G`, REGION))?.complete).toBe(true);
    });
  }

  it("a re-run with no source completes only this row's copies whose sources it was removing", async () => {
    const put = (name: string, from: Record<string, unknown>) =>
      b.put(childRecord(name, { ...TABLE }, { detachedFrom: { region: REGION, ...from } } as never));
    put('P-A-retained-0123456789ab', { stackName: 'P~B', removing: true });
    // Its source went some other way (a Delete removal) before the move reached its sources.
    put('P-A-retained-0123456789ac', { stackName: 'P~A' });
    put('P-A-retained-0123456789ad', { stackName: 'P~A', removing: true });
    await detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION);
    const complete = (n: string) => detachedFromOf(b.read(n, REGION))?.complete;
    expect(complete('P-A-retained-0123456789ab')).toBeUndefined();
    expect(complete('P-A-retained-0123456789ac')).toBeUndefined();
    expect(complete('P-A-retained-0123456789ad')).toBe(true);
  });

  it('carries a kept access key the source names into the copy', async () => {
    const target = retainedChildStackName('P', 'A', REGION, ID);
    b.put(
      childRecord(
        'P~A',
        { K: { physicalId: 'AKIAKEPTEXAMPLE', resourceType: 'AWS::IAM::AccessKey', properties: {} } },
        { stackInstanceId: ID }
      )
    );
    await detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION);
    expect(
      b.retained.get(JSON.stringify([target, REGION]))?.map((e) => e.physicalId)
    ).toContain('AKIAKEPTEXAMPLE');
  });

  it('rewrites an own copy only under the etag it read, and refuses one of another lifetime', async () => {
    const target = seed(b);
    b.failOn = (op) => op === 'deleteState';
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow();
    b.failOn = undefined;
    const saves: unknown[] = [];
    const save = b.saveState.bind(b);
    b.saveState = async (n, r, st, o) => {
      saves.push([n, o?.expectedEtag]);
      return save(n, r, st, o);
    };
    const etag = b.states.get(JSON.stringify([target, REGION]))!.etag;
    await detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION);
    expect(saves[0]).toEqual([target, etag]);

    const other = new FakeDetachBackend();
    const t2 = seed(other);
    other.put(
      childRecord(t2, {}, {
        stackInstanceId: 'another',
        detachedFrom: { stackName: 'P~A', region: REGION },
      } as never)
    );
    await expect(
      detachKeptNestedChild(other as never, NO_EXPORTS, 'P', 'A', REGION)
    ).rejects.toThrow(/not a copy of it/);
  });

  it('judges a record with no exportNames by the exports index', async () => {
    b.put(childRecord('P~A', { ...TABLE }, { outputs: { X: 'v' }, exportNames: undefined, stackInstanceId: ID }));
    const index = (producer: string | undefined): never =>
      ({
      ...NO_EXPORTS,
      readPersistedEntries: async () =>
        new Map(
          [
            // The same stack name in another region is another producer.
            ['Y', { value: 'v', producerStack: 'P~A', producerRegion: 'eu-west-1' }],
            ...(producer === undefined
              ? []
              : [['X', { value: 'v', producerStack: producer, producerRegion: REGION }]]),
          ] as Array<[string, unknown]>
        ),
      }) as never;
    await expect(detachKeptNestedChild(asBackend(b), index('P~A'), 'P', 'A', REGION)).rejects.toThrow(
      /may export values/
    );
    await expect(
      detachKeptNestedChild(asBackend(b), index(undefined), 'P', 'A', REGION)
    ).resolves.toBeDefined();
  });

  it('refuses a child whose create-token ledger names unrecorded creates', async () => {
    seed(b);
    b.setLedger('P~A', REGION, { Q: { token: 't' } });
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow(
      /create-token ledger/
    );
    b.setLedger('P~A', REGION, { T: { token: 't', createdId: 'not-recorded' } });
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow(
      /create-token ledger/
    );
    expect(b.read('P~A', REGION)).toBeDefined();
    // Earlier sends of the id may have made resources no record names.
    b.setLedger('P~A', REGION, { T: { token: 't', createdId: 'kept-table', earlier: [{ token: 'u' }] } });
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow(
      /create-token ledger/
    );
    // A file system's token stays for its whole life: an entry its record holds is settled.
    b.setLedger('P~A', REGION, { T: { token: 't', createdId: 'kept-table', holderUnknown: true } });
    await expect(
      detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)
    ).resolves.toBeDefined();
  });

  it('refuses, writing nothing, when the new name holds a record that is not its copy', async () => {
    const target = seed(b);
    b.put(childRecord(target, {}, { stackInstanceId: 'another' }));
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow(
      /already exists and is not a copy of it/
    );
    expect(b.read('P~A', REGION)).toBeDefined();
    expect(b.calls.some((c) => c.startsWith('saveState') || c.startsWith('deleteState'))).toBe(false);
  });

  it('refuses a child that may export values', async () => {
    b.put(childRecord('P~A', { ...TABLE }, { outputs: { X: 'v' }, exportNames: ['X'] }));
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow(
      /may export values/
    );
    b.put(childRecord('P~A', { ...TABLE }, { outputs: { X: 'v' }, exportNames: undefined }));
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow(
      /may export values/
    );
    expect(b.read('P~A', REGION)).toBeDefined();
  });

  it('refuses a child whose rollback journal still holds failed operations', async () => {
    seed(b);
    b.setJournal('P~A', REGION, {
      journalVersion: 1,
      segments: [
        {
          timestamp: 1,
          operations: [],
          failedOperations: [
            { logicalId: 'Q', changeType: 'CREATE', resourceType: 'AWS::SQS::Queue' },
          ],
        },
      ],
    } as never);
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow(
      /failed operations/
    );
    expect(b.read('P~A', REGION)).toBeDefined();
  });
});

describe('keepRetainedNestedChild', () => {
  it('detaches the bound parent row only for a nested stack type', async () => {
    const b = new FakeDetachBackend();
    const target = seed(b);
    const ctx = {
      stateBackend: asBackend(b),
      parentStackName: 'P',
      parentRegion: REGION,
      exportIndexStore: NO_EXPORTS,
    } as unknown as NestedStackProviderContext;
    await withNestedStackContext(ctx, () => keepRetainedNestedChild('AWS::S3::Bucket', 'A'));
    expect(b.read('P~A', REGION)).toBeDefined();
    // Outside a nested-stack scope the row must not be dropped with its child left behind.
    await expect(keepRetainedNestedChild('AWS::CloudFormation::Stack', 'A')).rejects.toThrow(
      /outside a nested-stack scope/
    );
    expect(b.read('P~A', REGION)).toBeDefined();
    await withNestedStackContext(ctx, () =>
      keepRetainedNestedChild('AWS::CloudFormation::Stack', 'A')
    );
    expect(b.read('P~A', REGION)).toBeUndefined();
    expect(b.read(target, REGION)).toBeDefined();
  });
});

describe('refuseInertDetachedCopy', () => {
  it('refuses a pending copy whatever its source, and passes a completed one', async () => {
    const b = new FakeDetachBackend();
    const target = seed(b);
    b.failOn = (op) => op === 'deleteState';
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow();
    b.failOn = undefined;
    const copy = b.read(target, REGION)!;
    await expect(refuseInertDetachedCopy(asBackend(b), target, copy)).rejects.toThrow(
      /both name the same resources/
    );
    // The source went another way (a Delete removal), and a later lifetime may reuse its names.
    await b.deleteState('P~A', REGION);
    await expect(refuseInertDetachedCopy(asBackend(b), target, copy)).rejects.toThrow(
      /that record is gone/
    );
    b.put(childRecord('P~A', {}, { stackInstanceId: '11111111-2222-4333-8444-555555555555' }));
    await expect(refuseInertDetachedCopy(asBackend(b), target, copy)).rejects.toThrow(
      /that record is gone/
    );
    const done = { ...copy, detachedFrom: { stackName: 'P~A', region: REGION, complete: true } };
    await expect(refuseInertDetachedCopy(asBackend(b), target, done as never)).resolves.toBeUndefined();
    await expect(
      refuseInertDetachedCopy(asBackend(b), 'P', childRecord('P', {}))
    ).resolves.toBeUndefined();
  });
});

describe('moveRetainedEntries', () => {
  it('moves each entry once however often it runs, and the source keeps its access keys', async () => {
    const b = new FakeDetachBackend();
    b.retained.set(JSON.stringify(['P~A', REGION]), [
      { logicalId: 'Old', resourceType: 'AWS::S3::Bucket', physicalId: 'kept-bucket' },
      { logicalId: 'K', resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIAKEPTEXAMPLE' },
    ]);
    await moveRetainedEntries(b, 'P~A', 'N', REGION);
    b.retained.set(JSON.stringify(['P~A', REGION]), [
      { logicalId: 'Old', resourceType: 'AWS::S3::Bucket', physicalId: 'kept-bucket' },
      ...(b.retained.get(JSON.stringify(['P~A', REGION])) ?? []),
    ]);
    await moveRetainedEntries(b, 'P~A', 'N', REGION);
    expect(b.retained.get(JSON.stringify(['N', REGION]))!.map((e) => e.physicalId).sort()).toEqual([
      'AKIAKEPTEXAMPLE',
      'kept-bucket',
    ]);
    expect(b.retained.get(JSON.stringify(['P~A', REGION]))!.map((e) => e.physicalId)).toEqual([
      'AKIAKEPTEXAMPLE',
    ]);
  });
});

describe('the move marks every source before the first removing mark (go-to-k/cdkd#9241)', () => {
  let b: FakeDetachBackend;
  beforeEach(() => {
    b = new FakeDetachBackend();
  });

  it('a kill after the marks leaves each source refused to any other remover, and the copy without the mark', async () => {
    const target = seed(b, true);
    b.failOn = (op, name) => op === 'deleteState' && name === 'P~A';
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow();
    b.failOn = undefined;
    expect(detachingToOf(b.read('P~A', REGION))).toBe(target);
    expect(() => refuseDetachingSource('P~A', b.read('P~A', REGION))).toThrow(
      /Re-run the removal with Retain/
    );
    // A re-run rewrites the copy from the marked source: the mark stays on the source only.
    await detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION);
    expect(detachingToOf(b.read(target, REGION))).toBeUndefined();
    expect(detachedFromOf(b.read(target, REGION))?.complete).toBe(true);
    expect(() => refuseDetachingSource('P', childRecord('P', {}))).not.toThrow();
  });

  it('marks a source only under the etag the move read', async () => {
    seed(b);
    const save = b.saveState.bind(b);
    b.saveState = async (n, r, st, o) => {
      if (n === 'P~A' && detachingToOf(st) !== undefined) {
        // Another writer changed the source after the move read it.
        const hit = b.states.get(JSON.stringify(['P~A', REGION]))!;
        hit.etag = `${hit.etag}-changed`;
      }
      return save(n, r, st, o);
    };
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow(
      /PreconditionFailed/
    );
    expect(detachingToOf(b.read('P~A', REGION))).toBeUndefined();
  });

  it('writes a new copy only where no record exists (If-None-Match)', async () => {
    const target = seed(b);
    const save = b.saveState.bind(b);
    b.saveState = async (n, r, st, o) => {
      // Another writer creates the record between the move's read and its write.
      if (n === target && b.read(target, REGION) === undefined) b.put(childRecord(target, {}));
      return save(n, r, st, o);
    };
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow(
      /PreconditionFailed/
    );
    expect(b.read('P~A', REGION)).toBeDefined();
  });

  for (const mark of ['removing', 'complete'] as const) {
    it(`marks a copy ${mark} only under the etag it read`, async () => {
      const target = seed(b);
      const save = b.saveState.bind(b);
      let marking = 0;
      b.saveState = async (n, r, st, o) => {
        const from = detachedFromOf(st);
        if (n === target && (mark === 'removing' ? from?.removing && !from.complete : from?.complete)) {
          marking++;
          // The copy changes between the mark's read and its write.
          const hit = b.states.get(JSON.stringify([target, REGION]))!;
          hit.etag = `${hit.etag}-changed`;
        }
        return save(n, r, st, o);
      };
      await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow(
        /PreconditionFailed/
      );
      expect(marking).toBe(1);
    });
  }

  it('completes the copies below deepest first, and none in another region', async () => {
    b.put(childRecord('P~A', { ...TABLE, G: NESTED_ROW }, { stackInstanceId: ID }));
    b.put(childRecord('P~A~G', { ...TABLE, H: NESTED_ROW }));
    b.put(childRecord('P~A~G~H', { ...TABLE }));
    const target = retainedChildStackName('P', 'A', REGION, ID);
    b.put({
      ...childRecord(`${target}~X`, { ...TABLE }),
      region: 'eu-west-1',
      detachedFrom: { stackName: 'P~A~X', region: 'eu-west-1', removing: true },
    } as never);
    await detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION);
    const completes = b.calls.filter((c) => c.startsWith('saveState')).slice(-3);
    expect(completes).toEqual([
      `saveState ${target}~G~H`,
      `saveState ${target}~G`,
      `saveState ${target}`,
    ]);
    expect(detachedFromOf(b.read(`${target}~X`, 'eu-west-1'))?.complete).toBeUndefined();
  });

  it('a failed listing on a re-run with no source fails the keep, so the row stays', async () => {
    b.failOn = (op) => op === 'listStacks';
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow(
      /injected listStacks/
    );
  });
});

describe('cdkd export of a stack whose nested source a move marked (go-to-k/cdkd#9241)', () => {
  it('refuses to build the tree it would migrate and delete', async () => {
    const b = new FakeDetachBackend();
    b.put(childRecord('P', { A: { ...NESTED_ROW, physicalId: 'arn' } }));
    b.put(childRecord('P~A', { ...TABLE }, { detachingTo: 'P-A-retained-0123456789ab' } as never));
    await expect(buildCdkdStateStackTree('P', REGION, asBackend(b))).rejects.toThrow(
      /being kept as the stack/
    );
  });
});
