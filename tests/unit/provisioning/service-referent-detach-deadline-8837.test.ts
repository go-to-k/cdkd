/**
 * go-to-k/cdkd#8837 round 2: a deadline stop while the kept ECS services are
 * detached from a target group ends the target group's delete. Before, the
 * catch warned "Could not detach" and returned 0, so the delete went on after
 * the deadline.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const detach = vi.hoisted(() => ({ fn: vi.fn() }));

vi.mock('../../../src/provisioning/providers/ecs/service-referent-detach.js', () => ({
  detachStackServices: (...args: unknown[]) => detach.fn(...args),
}));

vi.mock('../../../src/deployment/stack-records-scope.js', async (orig) => ({
  ...(await orig<typeof import('../../../src/deployment/stack-records-scope.js')>()),
  getStackRecords: () => ({
    survivors: () => [
      [
        'Svc',
        {
          resourceType: 'AWS::ECS::Service',
          physicalId: 'svc',
          properties: {},
          observedProperties: { LoadBalancers: [{ TargetGroupArn: TG }] },
        },
      ],
    ],
  }),
}));

const TG = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg/abc';

import { detachKeptServiceHolders } from '../../../src/provisioning/providers/ecs/service-removal-keep.js';
import {
  ResourceDeadlineStoppedError,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';

const client = { config: { region: () => Promise.resolve('us-east-1') } };

describe('detachKeptServiceHolders under --resource-timeout (#8837)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rethrows a deadline stop instead of warning and letting the delete go on', async () => {
    detach.fn.mockImplementation(
      () => new Promise((_, reject) => setTimeout(() => reject(new ResourceDeadlineStoppedError()), 5_000))
    );
    const warn = vi.fn();
    let inner!: Promise<unknown>;
    const outer = withResourceDeadline(
      () => {
        inner = detachKeptServiceHolders({ kind: 'target-group', arn: TG }, client, { warn }).then(
          (n) => n,
          (e: unknown) => e
        );
        return inner;
      },
      { warnAfterMs: 100, timeoutMs: 1_000, onTimeout: () => new Error('deadline fired') }
    ).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    await outer;
    expect(detach.fn).toHaveBeenCalledTimes(1);
    expect(await inner).toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(warn).not.toHaveBeenCalled();
  });

  it('still warns and goes on for a detach failure before any deadline', async () => {
    detach.fn.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    const warn = vi.fn();
    await expect(
      detachKeptServiceHolders({ kind: 'target-group', arn: TG }, client, { warn })
    ).resolves.toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
