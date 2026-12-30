/**
 * go-to-k/cdkd#9767: a copy a template's policy kept live, named by no record, refuses an older
 * segment whose rollback sends AWS anything about what it reads. A policies restore sends nothing.
 */
import { describe, expect, it } from 'vite-plus/test';
import { newerReaderHit } from '../../../src/deployment/rollback-executor/newer-readers-preflight.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { LeftLiveReaderCopy } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::SNS::Topic';
const record = (extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 'x-1',
  resourceType: TYPE,
  properties: { DisplayName: 'now' },
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
  ...extra,
});
const update = (previous: ResourceState): CompletedOperation => ({
  logicalId: 'X',
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: 'x-1',
  properties: { DisplayName: 'now' },
  previousState: previous,
});
const hit = (op: CompletedOperation, copy: LeftLiveReaderCopy) =>
  newerReaderHit({
    operations: [op],
    failedOperations: [],
    stateResources: { X: record({ deletionPolicy: 'Retain' }) },
    newerIds: new Set(),
    orphanLogicalIds: new Set(),
    moves: new Map(),
    leftLive: [copy],
  });
const copy = (reads?: string[]): LeftLiveReaderCopy => ({
  logicalId: 'K',
  physicalId: 'k-2',
  resourceType: TYPE,
  ...(reads === undefined ? { readsUnknown: true as const } : { reads }),
});

describe('a copy a policy kept holds what it reads from an older segment (#9767)', () => {
  it.each([
    ['reads it', ['X']],
    ['reads nothing it names', undefined],
  ])('refuses a revert of a resource the copy %s', (_label, reads) => {
    const reverted = update(record({ properties: { DisplayName: 'before' } }));
    expect(hit(reverted, copy(reads))).toEqual({
      reader: 'K',
      target: 'X',
      copy: { physicalId: 'k-2', resourceType: TYPE },
    });
  });

  it.each([
    ['reads it', ['X']],
    ['reads nothing it names', undefined],
  ])('refuses nothing for a policies restore of a resource the copy %s', (_label, reads) => {
    // Only the template policy differs: the restore sends AWS nothing.
    expect(hit(update(record()), copy(reads))).toBeUndefined();
  });

  it('refuses nothing for a revert of what the copy does not read', () => {
    expect(hit(update(record({ properties: { DisplayName: 'before' } })), copy(['Y']))).toBeUndefined();
  });
});
