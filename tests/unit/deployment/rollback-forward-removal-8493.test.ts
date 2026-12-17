/**
 * go-to-k/cdkd#8493: a Cloud Control rollback revert re-adding a property the
 * forward update REMOVED names it unsettled for that revert, so the Cloud
 * Control update re-sends and confirms it (#8098's late-apply confirmation):
 * #7099's detector leaves a removal out, so a lagging removal is recorded
 * applied, the re-add is a handler no-op, and the removal lands after it.
 * Both revert arms are driven; the confirmation itself is pinned in
 * `tests/unit/provisioning/cloud-control-unsettled-removal-8464.test.ts`.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { withForwardRemovals } from '../../../src/deployment/rollback-executor/forward-removals.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { UpdateContext } from '../../../src/types/resource.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const TYPE = 'AWS::KinesisFirehose::DeliveryStream';
const ENC = 'DeliveryStreamEncryptionConfigurationInput';

function res(overrides: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId: 'phys',
    resourceType: TYPE,
    properties: { DeliveryStreamName: 'phys' },
    attributes: {},
    dependencies: [],
    ...overrides,
  };
}

const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => silentLogger,
} as unknown as RollbackExecutorContext['logger'];

function ctxWith(
  update: unknown,
  hooks: Record<string, unknown> = {},
  provisionedBy = 'cc-api'
): RollbackExecutorContext {
  return {
    region: 'us-east-1',
    logger: silentLogger,
    providerRegistry: {
      getProviderFor: () => ({ provider: { update, ...hooks }, provisionedBy }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: vi.fn(),
  };
}

type Bag = Record<string, unknown>;

const BASE: Bag = { DeliveryStreamName: 'phys' };
const WITH: Bag = { ...BASE, Note: 'a' };

/** The context the revert's update() got. */
function capture() {
  const seen: { context?: UpdateContext } = {};
  const update = vi.fn(async (...args: unknown[]) => {
    seen.context = args[5] as UpdateContext;
    return { physicalId: 'phys', wasReplaced: false };
  });
  return { seen, update };
}

describe('a Cloud Control revert of a forward removal confirms the re-add (go-to-k/cdkd#8493)', () => {
  it.each([
    ['cc-api', ['Note']],
    ['sdk', undefined],
  ])('revert of a completed UPDATE routed %s', async (via, expected) => {
    const { seen, update } = capture();
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({ properties: { ...WITH } }),
      } as unknown as CompletedOperation,
    ];
    const state = { S: res({ properties: { ...BASE } }) };
    await replayRollback(ops, state, 'stack', ctxWith(update, {}, via));
    expect(update).toHaveBeenCalledOnce();
    expect(seen.context?.unsettledProperties === undefined ? undefined : [...seen.context.unsettledProperties]).toEqual(expected);
  });

  it.each([
    ['cc-api', ['Note']],
    ['sdk', undefined],
  ])('--revert-failed routed %s reads the forward side from the attempted bag', async (via, expected) => {
    const { seen, update } = capture();
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({ properties: { ...WITH } }),
        // The failed record kept its old values; the attempted bag removed Note.
        attemptedProperties: { ...BASE },
      } as unknown as FailedOperation,
    ];
    const state = { S: res({ properties: { ...WITH } }) };
    await replayFailedOperations(ops, state, 'stack', ctxWith(update, {}, via));
    expect(update).toHaveBeenCalledOnce();
    expect(seen.context?.unsettledProperties === undefined ? undefined : [...seen.context.unsettledProperties]).toEqual(expected);
  });

  it("a name the record already names unsettled keeps its items beside the forward removal", async () => {
    const { seen, update } = capture();
    const ops = [
      {
        logicalId: 'S',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'phys',
        previousState: res({ properties: { ...WITH, Other: 'x' }, unsettledProperties: ['Other'] }),
      } as unknown as CompletedOperation,
    ];
    const state = { S: res({ properties: { ...BASE, Other: 'y' } }) };
    await replayRollback(ops, state, 'stack', ctxWith(update));
    expect([...(seen.context?.unsettledProperties ?? [])].sort()).toEqual(['Note', 'Other']);
  });
});

describe('withForwardRemovals (go-to-k/cdkd#8493)', () => {
  it('adds each name the restored record declares and the forward bag omits, Cloud Control only', () => {
    expect(withForwardRemovals({}, WITH, BASE, 'cc-api').unsettledProperties).toEqual(new Set(['Note']));
    expect(withForwardRemovals({}, WITH, BASE, 'sdk')).toEqual({});
    expect(withForwardRemovals({}, WITH, BASE, undefined)).toEqual({});
  });

  it('leaves Tags (merge semantics), a null on either side read as absent, and missing bags', () => {
    expect(withForwardRemovals({}, { ...BASE, Tags: [{ Key: 'k', Value: 'v' }] }, BASE, 'cc-api')).toEqual({});
    expect(withForwardRemovals({}, { ...BASE, Note: null }, BASE, 'cc-api')).toEqual({});
    expect(withForwardRemovals({}, WITH, { ...BASE, Note: null }, 'cc-api').unsettledProperties).toEqual(new Set(['Note']));
    expect(withForwardRemovals({}, undefined, BASE, 'cc-api')).toEqual({});
    expect(withForwardRemovals({}, WITH, undefined, 'cc-api')).toEqual({});
  });

  it('keeps the context as it is when nothing was removed, and unions with what it names', () => {
    const context = { unsettledProperties: new Set(['X']) };
    expect(withForwardRemovals(context, BASE, BASE, 'cc-api')).toBe(context);
    expect(withForwardRemovals(context, WITH, BASE, 'cc-api').unsettledProperties).toEqual(new Set(['X', 'Note']));
  });
});
