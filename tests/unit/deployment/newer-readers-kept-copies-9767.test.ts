/**
 * go-to-k/cdkd#9767: a copy a template's policy kept live, named by no record, refuses an older
 * segment whose rollback sends AWS anything about what it reads. A policies restore sends nothing.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  newerReaderHit,
  newerReaderRefusal,
  newerRetainedCreates,
} from '../../../src/deployment/rollback-executor/newer-readers-preflight.js';
import { unmanagedCopyLine } from '../../../src/deployment/rollback-executor/left-live-reads.js';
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

  it('refuses a reverse replacement whose repoint sends AWS an update of what the copy reads', () => {
    const replaced: CompletedOperation = {
      ...update(record({ physicalId: 'x-0' })),
      physicalId: 'x-1',
    };
    const reader = record({ physicalId: 'r-1', dependencies: ['X'] });
    expect(
      newerReaderHit({
        operations: [replaced],
        failedOperations: [],
        stateResources: { X: record(), R: reader },
        newerIds: new Set(),
        orphanLogicalIds: new Set(),
        moves: new Map(),
        leftLive: [copy(['R'])],
      })
    ).toEqual({ reader: 'K', target: 'R', copy: { physicalId: 'k-2', resourceType: TYPE } });
  });

  it('refuses a policies restore of what a record the copy reads depends on: a re-run may repoint it', () => {
    const reader = record({ physicalId: 'r-1', dependencies: ['X'] });
    expect(
      newerReaderHit({
        operations: [update(record())],
        failedOperations: [],
        stateResources: { X: record(), R: reader },
        newerIds: new Set(),
        orphanLogicalIds: new Set(),
        moves: new Map(),
        leftLive: [copy(['R'])],
      })
    ).toEqual({ reader: 'K', target: 'R', copy: { physicalId: 'k-2', resourceType: TYPE } });
  });

  it('predicts no copy for a re-create CloudFormation applies in place, which its reversal reverts in place', () => {
    const op: CompletedOperation = {
      ...update(record({ physicalId: 'x-0' })),
      reads: ['Y'],
      cfnUpdatesInPlace: true,
    };
    expect(newerRetainedCreates([{ operations: [op] }], [{ X: record({ updateReplacePolicy: 'Retain' }) }])).toEqual([]);
  });

  it('predicts the new copy a record at the plan start keeps, though a restore in the view dropped the policy', () => {
    const op: CompletedOperation = { ...update(record({ physicalId: 'x-0' })), reads: ['Y'] };
    expect(
      newerRetainedCreates([{ operations: [op] }], [
        { X: record({ updateReplacePolicy: 'Retain' }) },
        { X: record({ physicalId: 'x-0' }) },
      ])
    ).toEqual([{ logicalId: 'X', physicalId: 'x-1', resourceType: TYPE, reads: ['Y'] }]);
  });

  it('refuses a failed update revert of what the copy reads', () => {
    expect(
      newerReaderHit({
        operations: [],
        failedOperations: [
          {
            logicalId: 'X',
            changeType: 'UPDATE',
            resourceType: TYPE,
            provisionedBy: 'sdk',
            physicalId: 'x-1',
            attemptedProperties: { DisplayName: 'now' },
            previousState: record({ properties: { DisplayName: 'before' } }),
          },
        ],
        stateResources: { X: record() },
        newerIds: new Set(),
        orphanLogicalIds: new Set(),
        moves: new Map(),
        leftLive: [copy(['X'])],
      })
    ).toEqual({ reader: 'K', target: 'X', copy: { physicalId: 'k-2', resourceType: TYPE } });
  });

  it('refuses nothing for a revert of what the copy does not read', () => {
    expect(hit(update(record({ properties: { DisplayName: 'before' } })), copy(['Y']))).toBeUndefined();
  });

  it.each([
    ['Retain', 'a replacement', true, true],
    ['Snapshot', 'a replacement', true, false],
    ['Delete', 'a replacement', true, false],
    ['Retain', 'an in-place update', false, false],
  ] as const)(
    'predicts a newer run keeps the new copy UpdateReplacePolicy %s keeps for %s: %s',
    (policy, _label, replaced, predicted) => {
      const op: CompletedOperation = {
        ...update(record({ physicalId: replaced ? 'x-0' : 'x-1' })),
        reads: ['Y'],
      };
      const copies = newerRetainedCreates([{ operations: [op] }], [
        { X: record({ updateReplacePolicy: policy }) },
      ]);
      expect(copies).toEqual(
        predicted ? [{ logicalId: 'X', physicalId: 'x-1', resourceType: TYPE, reads: ['Y'] }] : []
      );
    }
  );

  it('masks the key of an API key copy in its warning and its refusal', () => {
    const secret = 'da2-abcdefghijklmnopqrstuvwxyz';
    const physicalId = `api-123|${secret}`;
    const resourceType = 'AWS::AppSync::ApiKey';
    const warning = unmanagedCopyLine({ logicalId: 'Key', physicalId, resourceType, reads: [] });
    const refusal = newerReaderRefusal(
      { reader: 'Key', target: 'X', copy: { physicalId, resourceType } },
      'S',
      false
    ).message;
    for (const line of [warning, refusal]) {
      expect(line).toContain('api-123|');
      expect(line).not.toContain(secret);
    }
  });
});
