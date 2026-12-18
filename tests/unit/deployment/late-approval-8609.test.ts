/**
 * go-to-k/cdkd#8609: the readers a late replacement then replaces are
 * previewed only when its question is actually asked: the preview may read
 * schemas (DescribeType), so a deploy that asks nothing makes no such call.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { lateReplacementApproval } from '../../../src/deployment/deploy-engine/update/late-approval.js';
import type { PropertyChange, ResourceChange } from '../../../src/types/state.js';

const change: ResourceChange = {
  logicalId: 'R',
  changeType: 'UPDATE',
  resourceType: 'AWS::SNS::Topic',
  propertyChanges: [],
};
const row: PropertyChange = { path: 'TopicName', oldValue: 'a', newValue: 'b', requiresReplacement: true };
const reader: ResourceChange = {
  logicalId: 'Reader',
  changeType: 'UPDATE',
  resourceType: 'AWS::SSM::Parameter',
  propertyChanges: [{ path: 'Name', oldValue: 'x', newValue: 'y', requiresReplacement: true }],
};

function approval(options: Record<string, unknown>) {
  const engine = {
    options,
    logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    generatedNameGuard: undefined,
  } as never;
  return lateReplacementApproval(engine, {
    stackName: 'S',
    change,
    stateResources: {},
    template: { Resources: {} },
    counts: undefined,
  });
}

describe('the late question previews the cascade only when it asks (go-to-k/cdkd#8609)', () => {
  it('--require-approval never: no question, no preview', async () => {
    const preview = vi.fn(async () => [reader]);
    expect(await approval({ requireApproval: 'never' }).approve([row], preview)).toBe(true);
    expect(preview).not.toHaveBeenCalled();
  });

  it('a resource replaced anyway: no question, no preview', async () => {
    const preview = vi.fn(async () => [reader]);
    const late = approval({ requireApproval: 'destructive', approveDeployment: vi.fn(async () => true) });
    late.replacedAnyway = true;
    expect(await late.approve([row], preview)).toBe(true);
    expect(preview).not.toHaveBeenCalled();
  });

  it('asked once: the preview runs once, its readers are named, and the cached answer runs none', async () => {
    const approveDeployment = vi.fn(async () => true);
    const late = approval({ requireApproval: 'destructive', approveDeployment });
    const first = vi.fn(async () => [reader]);
    const second = vi.fn(async () => [reader]);
    expect(await late.approve([row], first)).toBe(true);
    expect(await late.approve([row], second)).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(approveDeployment).toHaveBeenCalledTimes(1);
    const named = (
      (approveDeployment.mock.calls[0] as unknown[])[0] as {
        destructiveChanges: Array<{ logicalId: string }>;
      }
    ).destructiveChanges.map((d) => d.logicalId);
    expect(named.sort()).toEqual(['R', 'Reader']);
  });
});
