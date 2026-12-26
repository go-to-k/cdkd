/**
 * go-to-k/cdkd#9386: when a revert's first update (sending the value AWS held before the failed
 * deploy) is refused and its second update replaces the resource inside `update()`, the record the
 * re-point saves before the old delete is the one that second update sent, with the kept value.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import { guardReadRetryDelays } from '../../../src/deployment/guard-read-retry.js';
import type { UpdateContext } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { driver } from './_replay-kill-driver.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
vi.mock('../../../src/provisioning/settle-after-own-write.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/settle-after-own-write.js')>()),
  OWN_WRITE_REREAD_DELAYS_MS: [0, 0, 0],
}));
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>();
  return {
    ...actual,
    getCreateOnlyPropertyPaths: vi.fn(
      async (type: string) => (await actual.cachedCreateOnlyPropertyPaths(type)) ?? []
    ),
  };
});

guardReadRetryDelays.sleep = async () => undefined;

const ENI = 'AWS::EC2::NetworkInterface';
const OLD = 'eni-old';
const COPY = 'eni-copy';

const base = (properties: Record<string, unknown>, observed: Record<string, unknown>) =>
  ({
    physicalId: OLD,
    resourceType: ENI,
    provisionedBy: 'cc-api',
    properties,
    observedProperties: observed,
    attributes: {},
    dependencies: [],
  }) as ResourceState;

describe("a replacing revert's second update re-points from the record it sent (#9386)", () => {
  it('the saved re-point keeps the value AWS kept, not the restored one', async () => {
    const siblings = { SubnetId: 'subnet-1' };
    const previousState = base(siblings, { ...siblings, SourceDestCheck: true });
    const forward = { ...siblings, SourceDestCheck: false };
    const live = new Set([OLD]);
    const held: Record<string, unknown> = { ...forward };
    const d = driver(live, { R: base(forward, forward) });
    const registry = d.ctx.providerRegistry as unknown as { getProviderFor: unknown };
    registry.getProviderFor = () => ({ provider: d.provider, provisionedBy: 'cc-api' });
    const provider = d.provider as unknown as Record<string, unknown>;
    provider.readCurrentState = vi.fn(async () => structuredClone(held));
    let calls = 0;
    provider.update = vi.fn(
      async (
        logicalId: string,
        physicalId: string,
        _type: string,
        desired: Record<string, unknown>,
        _previous: Record<string, unknown>,
        context?: UpdateContext
      ) => {
        calls++;
        if (calls === 1) {
          throw new CloudControlOperationFailedError(
            'failed: InvalidRequest',
            ENI,
            logicalId,
            physicalId,
            'InvalidRequest',
            'UPDATE'
          );
        }
        await context?.beforeReplace?.('create-first');
        live.add(COPY);
        const made = { physicalId: COPY, attributes: {} };
        await context?.beforeOldDelete?.(made);
        await d.provider.delete(logicalId, physicalId);
        void desired;
        return { ...made, wasReplaced: true };
      }
    );
    const op: CompletedOperation = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: ENI,
      provisionedBy: 'cc-api',
      physicalId: OLD,
      properties: forward,
      oldResourceRetained: false,
      previousState,
    };
    await d.run([op]);
    expect(calls).toBe(2);
    const before = d.kills.find((k) => k.at === `before deleting ${OLD}`)!;
    expect(before.saved.resources['R']?.physicalId).toBe(COPY);
    expect(before.saved.resources['R']?.properties).toEqual(forward);
    expect(supersededResourcesOf(before.saved).map((e) => e.state.physicalId)).toEqual([OLD]);
  });
});
