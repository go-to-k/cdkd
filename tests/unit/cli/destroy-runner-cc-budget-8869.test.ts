import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { LockManager } from '../../../src/state/lock-manager.js';
import type { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { StackState } from '../../../src/types/state.js';

/**
 * go-to-k/cdkd#8869, destroy side: a Cloud Control delete gets the budget its
 * handler states, a nested stack's row has no default deadline, and an explicit
 * `--resource-timeout` still ends both.
 */

const log = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  for (const k of ['debug', 'info', 'warn', 'error']) l[k] = vi.fn();
  l['child'] = () => l;
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => log }));
vi.mock('../../../src/utils/live-renderer.js', () => ({
  getLiveRenderer: () => ({
    start: vi.fn(),
    stop: vi.fn(),
    addTask: vi.fn(),
    removeTask: vi.fn(),
    updateTaskLabel: vi.fn(),
    printAbove: (fn: () => void) => fn(),
  }),
}));

import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { enclosingDeadlineRemainingMs } from '../../../src/deployment/resource-deadline.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';

await loadProviderClasses();

const MIN = 60_000;
let left: number | undefined;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  });
  left = undefined;
});
afterEach(() => {
  clearResolvedResourceTimeouts();
  vi.useRealTimers();
});

async function destroy(
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api',
  minutes: number,
  limits: { bare?: number; perType?: number } = {}
) {
  const provider = {
    delete: vi.fn(() => {
      left = enclosingDeadlineRemainingMs() / MIN;
      return new Promise((resolve) => setTimeout(resolve, minutes * MIN));
    }),
  };
  const state: StackState = {
    version: 7,
    stackName: 'S',
    region: 'us-east-1',
    resources: {
      R: {
        physicalId:
          resourceType === 'AWS::CloudFormation::Stack'
            ? 'arn:cdkd-local:us-east-1:123456789012:nested-stack/S/R'
            : 'r-1',
        resourceType,
        properties: {},
        attributes: {},
        dependencies: [],
        provisionedBy,
      },
    },
    outputs: {},
    lastModified: 0,
  };
  const globalMs = limits.bare === undefined ? undefined : limits.bare * MIN;
  const perTypeMs =
    limits.perType === undefined ? undefined : { [resourceType]: limits.perType * MIN };
  setResolvedResourceTimeouts(
    globalMs === undefined && perTypeMs === undefined
      ? undefined
      : { ...(globalMs !== undefined && { globalMs }), ...(perTypeMs && { perTypeMs }) }
  );
  let settled = false;
  const done = runDestroyForStack('S', state, {
    stateBackend: {
      deleteState: vi.fn(async () => undefined),
      getState: vi.fn(async () => ({ state, etag: 'e' })),
      loadCreateTokenLedger: vi.fn(async () => null),
    } as unknown as S3StateBackend,
    lockManager: {
      acquireLock: vi.fn(async () => true),
      releaseLock: vi.fn(async () => undefined),
    } as unknown as LockManager,
    providerRegistry: {
      getProvider: () => provider,
      getProviderFor: () => ({ provider, provisionedBy }),
    } as unknown as ProviderRegistry,
    baseAwsClients: {} as unknown as AwsClients,
    baseRegion: 'us-east-1',
    stateBucket: 'state-bucket',
    skipConfirmation: true,
    ...(globalMs !== undefined && { resourceTimeoutMs: globalMs }),
    ...(perTypeMs && { resourceTimeoutByType: perTypeMs }),
  }).finally(() => (settled = true));
  for (let i = 0; i < 2400 && !settled; i++) {
    await vi.dynamicImportSettled();
    for (let j = 0; j < 5; j++) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(MIN / 4);
  }
  expect(settled, 'the destroy never settled').toBe(true);
  return done;
}

describe('destroy deadlines (#8869)', () => {
  it('a Cloud Control delete past 30 minutes finishes at default settings', async () => {
    const result = await destroy('AWS::MWAA::Environment', 'cc-api', 40);
    expect(result.deletedCount).toBe(1);
    expect(left).toBe(135);
  });

  it('an SDK-routed delete keeps the 30-minute default', async () => {
    const result = await destroy('AWS::SNS::Topic', 'sdk', 1);
    expect(result.deletedCount).toBe(1);
    expect(left).toBe(30);
  });

  it.each([{ bare: 20 }, { perType: 20 }])('%j still ends a Cloud Control delete', async (limits) => {
    const result = await destroy('AWS::MWAA::Environment', 'cc-api', 40, limits);
    expect(left).toBe(20);
    expect([result.deletedCount, result.errorCount]).toEqual([0, 1]);
  });

  it('a nested stack that takes hours to delete finishes at default settings', async () => {
    const result = await destroy('AWS::CloudFormation::Stack', 'sdk', 300);
    expect(result.deletedCount).toBe(1);
    expect(left).toBe(Number.POSITIVE_INFINITY);
  });

  it.each([{ bare: 30 }, { perType: 45 }])('%j bounds the nested stack row', async (limits) => {
    const result = await destroy('AWS::CloudFormation::Stack', 'sdk', 300, limits);
    expect(left).toBe(limits.bare ?? limits.perType);
    expect([result.deletedCount, result.errorCount]).toEqual([0, 1]);
  });
});
