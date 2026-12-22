/** The automatic rollback tells the provider what the failed update sent, beside the record. */
import { expect, it, vi } from 'vite-plus/test';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::ElasticLoadBalancingV2::TargetGroup';
const KEY = 'TargetGroupAttributes';
const level = { Key: 'level', Value: 'a' };

it.each([true, false])(
  'names the attribute a failed update added (own marks of the run: %s)',
  async (automatic) => {
    const update = vi
      .fn()
      .mockResolvedValue({ physicalId: 'tg', wasReplaced: false, confirmedLists: [KEY] });
    const previousState: ResourceState = {
      physicalId: 'tg',
      resourceType: TYPE,
      provisionedBy: 'cc-api',
      properties: { [KEY]: [level] },
      attributes: {},
      dependencies: [],
    };
    const attemptedProperties = { [KEY]: [level, { Key: 'idle', Value: '90' }] };
    // AWS shows the attempted value until the rollback's own update, then the default.
    const readCurrentState = vi.fn(() =>
      Promise.resolve(update.mock.calls.length > 0
          ? { [KEY]: [level, { Key: 'idle', Value: '60' }] }
          : attemptedProperties)
    );
    const provider = { update, readCurrentState };
    const op: FailedOperation = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: TYPE,
      provisionedBy: 'cc-api',
      physicalId: 'tg',
      previousState,
      attemptedProperties,
    };
    const ctx = {
      region: 'us-east-1',
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }),
        getCloudControlProvider: () => provider,
      },
      recordEvent: vi.fn(),
    } as unknown as RollbackExecutorContext;
    const names = new Set([KEY]);
    const current = { ...previousState, unsettledProperties: [KEY] };
    await replayFailedOperations([op], { R: current }, 'S', ctx, {
      ...(automatic && {
        previousFromRecord: new Map([['R', { names, items: new Map(), lateSuccess: false }]]),
      }),
    });
    expect(vi.mocked(ctx.logger.warn).mock.calls).toEqual([]);
    expect(update).toHaveBeenCalledTimes(1);
    const context = update.mock.calls[0]![5];
    const told = automatic ? context.unsettledForwardValues : context.unsettledRecordedValues;
    expect(told).toEqual(attemptedProperties);
  }
);

it.each([true, false])(
  'takes the word of a provider that confirmed the list in a completed revert (%s)',
  async (confirmed) => {
    const live = { [KEY]: [level, { Key: 'idle', Value: '60' }] };
    const result = { physicalId: 'tg', wasReplaced: false, ...(confirmed && { confirmedLists: [KEY] }) };
    const provider = {
      update: vi.fn().mockResolvedValue(result),
      readCurrentState: vi.fn().mockResolvedValue(live),
    };
    const previousState: ResourceState = {
      physicalId: 'tg',
      resourceType: TYPE,
      provisionedBy: 'cc-api',
      properties: { [KEY]: [level] },
      attributes: {},
      dependencies: [],
    };
    const op = {
      ...{ logicalId: 'R', changeType: 'UPDATE', resourceType: TYPE, physicalId: 'tg' },
      ...{ previousState, properties: previousState.properties, provisionedBy: 'cc-api' },
    } as unknown as CompletedOperation;
    const state = { R: { ...previousState, unsettledProperties: [KEY] } };
    const ctx = {
      region: 'us-east-1',
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }) },
      recordEvent: vi.fn(),
    } as unknown as RollbackExecutorContext;
    await replayRollback([op], state, 'S', ctx);
    expect(provider.update).toHaveBeenCalledTimes(1);
    expect(state.R.unsettledProperties ?? []).toEqual(confirmed ? [] : [KEY]);
  }
);
