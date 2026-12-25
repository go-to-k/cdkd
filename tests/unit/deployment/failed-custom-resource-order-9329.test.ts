import { describe, it, expect } from 'vite-plus/test';
import { splitDeferredReaders } from '../../../src/cli/commands/rollback/deferred-readers.js';
import type { CompletedOperation, FailedOperation } from '../../../src/deployment/rollback-executor.js';
import { revertsAfterCompleted } from '../../../src/deployment/rollback-executor/failed-after-completed.js';
import type { ResourceState } from '../../../src/types/state.js';

const row = (resourceType: string, dependencies: string[] = []): ResourceState =>
  ({ physicalId: `${resourceType}-id`, resourceType, properties: {}, attributes: {}, dependencies }) as ResourceState;

/** The custom resource reads its handler, whose role has a policy of its own. */
const state: Record<string, ResourceState> = {
  Cr: row('Custom::Thing', ['Fn']),
  Fn: row('AWS::Lambda::Function', ['Role', 'Policy']),
  Policy: row('AWS::IAM::Policy', ['Role']),
  // A cycle in a malformed record must not hang the walk.
  Role: row('AWS::IAM::Role', ['Fn']),
  Topic: row('AWS::SNS::Topic'),
  Alias: row('AWS::Lambda::Alias', ['Fn']),
};
const failed = (extra: Partial<FailedOperation> = {}): FailedOperation =>
  ({
    changeType: 'UPDATE',
    logicalId: 'Cr',
    resourceType: 'Custom::Thing',
    attemptedProperties: { Name: 'new' },
    ...extra,
  }) as FailedOperation;
const done = (logicalId: string, changeType = 'UPDATE'): CompletedOperation =>
  ({ changeType, logicalId, physicalId: `${logicalId}-new` }) as CompletedOperation;

describe('when a failed custom resource is reverted (go-to-k/cdkd#9329)', () => {
  it.each([
    ['its handler was updated', failed(), [done('Fn')], true],
    ["its handler's policy was updated", failed(), [done('Policy')], true],
    [
      'its handler was updated and its attempt names a created resource',
      failed({ attemptedProperties: { Name: 'New-new' } }),
      [done('Fn'), done('New', 'CREATE')],
      true,
    ],
    ['only an unrelated resource was updated', failed(), [done('Topic')], false],
    // The rollback deletes it, and the handler may have to let go of it first.
    [
      'its attempt names a created resource',
      failed({ attemptedProperties: { Name: 'New-new' } }),
      [done('New', 'CREATE')],
      false,
    ],
    ['nothing completed', failed(), [], false],
    [
      'another type reads the updated function',
      failed({ logicalId: 'Alias', resourceType: 'AWS::Lambda::Alias' }),
      [done('Fn')],
      false,
    ],
    ['its create failed', failed({ changeType: 'CREATE' }), [done('Fn')], false],
  ])('%s', (_name, op, completed, after) => {
    expect(revertsAfterCompleted(op, state, completed)).toBe(after);
    // `cdkd rollback --revert-failed` orders it the same way.
    expect(splitDeferredReaders([op], state, completed).deferred).toEqual(after ? [op] : []);
  });
});
