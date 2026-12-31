import { describe, expect, it } from 'vite-plus/test';
import { applyFailedPlanToPreview } from '../../../src/cli/commands/rollback/preview-apply.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const ZONE = 'Z0000000000000000001';
const NAME = 'w.example.com.';
const OLD_ID = `${NAME}|${ZONE}|A|w1`;
const MOVED_ID = `${NAME}|${ZONE}|A|`;
const SET = { HostedZoneId: ZONE, Name: NAME, Type: 'A' };
const RECORD_SET = 'AWS::Route53::RecordSet';

const record = (
  physicalId: string,
  resourceType: string,
  provisionedBy: 'cc-api' | 'sdk',
  properties: Record<string, unknown>
): ResourceState =>
  ({ physicalId, resourceType, provisionedBy, properties, attributes: {}, dependencies: [] }) as never;

function planned(
  prev: ResourceState,
  current: ResourceState,
  op: Partial<FailedOperation> = {}
): Record<string, ResourceState> {
  const failed = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: prev.resourceType,
    physicalId: current.physicalId,
    provisionedBy: prev.provisionedBy,
    previousState: prev,
    attemptedProperties: current.properties,
    ...op,
  } as unknown as FailedOperation;
  const view = { R: current };
  applyFailedPlanToPreview([{ op: failed, action: 'revert-failed-update' } as never], view, false);
  return view;
}

describe('the plan records the id a reverted failed update leaves, as the run does', () => {
  it('keeps the current copy when the revert updates it in place', () => {
    const view = planned(
      record('role-0', 'AWS::IAM::Role', 'sdk', { Description: 'old' }),
      record('role-copy-1', 'AWS::IAM::Role', 'sdk', { Description: 'new' })
    );
    expect(view.R!.physicalId).toBe('role-copy-1');
  });

  it('moves a Cloud Control identifier back with the identifier field the revert restores', () => {
    const view = planned(
      record(OLD_ID, RECORD_SET, 'cc-api', { ...SET, SetIdentifier: 'w1' }),
      record(MOVED_ID, RECORD_SET, 'cc-api', SET)
    );
    expect(view.R!.physicalId).toBe(OLD_ID);
  });

  it('keeps the current id when the revert restores no identifier field', () => {
    const view = planned(
      record(OLD_ID, RECORD_SET, 'cc-api', { ...SET, SetIdentifier: 'w1', TTL: '60' }),
      record(MOVED_ID, RECORD_SET, 'cc-api', { ...SET, SetIdentifier: 'w1', TTL: '300' })
    );
    expect(view.R!.physicalId).toBe(MOVED_ID);
  });

  it('builds the id from the copy the revert updates, not the journaled one', () => {
    const view = planned(
      record(OLD_ID, RECORD_SET, 'cc-api', { ...SET, SetIdentifier: 'w1' }),
      record(`${NAME}|Z2|A|`, RECORD_SET, 'cc-api', { ...SET, HostedZoneId: 'Z2' })
    );
    expect(view.R!.physicalId).toBe(`${NAME}|Z2|A|w1`);
  });

  it('compares with the current copy when the attempt was a replacement the old resource never got', () => {
    const prev = record(OLD_ID, RECORD_SET, 'cc-api', { ...SET, SetIdentifier: 'w1' });
    const view = planned(
      prev,
      record(`${NAME}|${ZONE}|A|w3`, RECORD_SET, 'cc-api', { ...SET, SetIdentifier: 'w3' }),
      {
        physicalId: OLD_ID,
        replacementAttempt: {} as never,
        attemptedProperties: { ...SET, SetIdentifier: 'w2' },
      }
    );
    expect(view.R!.physicalId).toBe(OLD_ID);
  });
});
