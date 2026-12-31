import { describe, expect, it } from 'vite-plus/test';
import { applyPlanToPreview } from '../../../src/cli/commands/rollback/preview.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const record = (physicalId: string, resourceType: string, attributes: Record<string, unknown> = {}) =>
  ({ physicalId, resourceType, properties: { P: 1 }, attributes }) as ResourceState;

const revertOn = (op: Partial<CompletedOperation>, current: ResourceState): ResourceState => {
  const state: Record<string, ResourceState> = { T: current };
  applyPlanToPreview([{ op: { logicalId: 'T', changeType: 'UPDATE', ...op }, action: 'revert' } as never], state, false);
  return state['T']!;
};

describe('the preview record of a revert matches the run (#9445)', () => {
  it('a record on another copy than the op keeps that copy and its identity', () => {
    const role = 'AWS::IAM::Role';
    const reverted = revertOn(
      { resourceType: role, physicalId: 'd', previousState: record('d', role, { RoleId: 'AROA0' }) },
      { ...record('d2', role, { RoleId: 'AROA1' }), properties: { P: 2 } }
    );
    expect(reverted.physicalId).toBe('d2');
    expect(reverted.attributes?.['RoleId']).toBe('AROA1');
    expect(reverted.properties).toEqual({ P: 1 });
  });

  it('a custom resource whose forward left the old id live stays on the record id', () => {
    const cr = 'Custom::Thing';
    const reverted = revertOn(
      {
        resourceType: cr,
        physicalId: 'new',
        wasReplaced: true,
        oldPhysicalIdLeftForCleanup: true,
        previousState: record('old', cr),
      },
      record('new', cr)
    );
    expect(reverted.physicalId).toBe('new');
  });
});
