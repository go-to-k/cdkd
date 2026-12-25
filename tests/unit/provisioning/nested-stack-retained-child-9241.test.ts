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
} from '../../../src/deployment/retained-nested-child.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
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
    expect(detachedFromOf(top)).toEqual({ stackName: 'P~A', region: REGION });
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
      'deleteState P~A~G',
      'deleteState P~A',
    ]);
  });

  it('is a no-op when the row has no child record', async () => {
    expect(await detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).toBeUndefined();
    expect(b.states.size).toBe(0);
  });

  // Every interrupt point of the move: a re-run of the same command ends in the same state, and
  // the kept resources are named by a record at every point.
  const steps = ['saveState', 'saveState#2', 'deleteState', 'deleteState#2'] as const;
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
    });
  }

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
    await keepRetainedNestedChild('AWS::CloudFormation::Stack', 'A');
    expect(b.read('P~A', REGION)).toBeDefined();
    await withNestedStackContext(ctx, () =>
      keepRetainedNestedChild('AWS::CloudFormation::Stack', 'A')
    );
    expect(b.read('P~A', REGION)).toBeUndefined();
    expect(b.read(target, REGION)).toBeDefined();
  });
});

describe('refuseInertDetachedCopy', () => {
  it('refuses while the source of the same lifetime exists, and not after', async () => {
    const b = new FakeDetachBackend();
    const target = seed(b);
    b.failOn = (op) => op === 'deleteState';
    await expect(detachKeptNestedChild(asBackend(b), NO_EXPORTS, 'P', 'A', REGION)).rejects.toThrow();
    b.failOn = undefined;
    const copy = b.read(target, REGION)!;
    await expect(refuseInertDetachedCopy(asBackend(b), target, copy)).rejects.toThrow(
      /has not finished keeping/
    );
    // A re-added row's new child is another lifetime: the copy is the kept stack's record.
    b.put(childRecord('P~A', {}, { stackInstanceId: '11111111-2222-4333-8444-555555555555' }));
    await expect(refuseInertDetachedCopy(asBackend(b), target, copy)).resolves.toBeUndefined();
    await b.deleteState('P~A', REGION);
    await expect(refuseInertDetachedCopy(asBackend(b), target, copy)).resolves.toBeUndefined();
    await expect(
      refuseInertDetachedCopy(asBackend(b), 'P', childRecord('P', {}))
    ).resolves.toBeUndefined();
  });
});
