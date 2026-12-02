/**
 * go-to-k/cdkd#7535: a recurrence of #7377. A function's revert is walled off
 * from its role policy's revert by the reversal of a layer it names (the
 * function must leave the new layer version before the reversal deletes it),
 * so #7377's forward move never ran and the policy reverted last. The
 * function's event invoke config was then restored to its SQS destination
 * against the NEW policy, which only allowed SNS, and AWS refused it. The
 * policy's revert now goes ahead instead, as CloudFormation's
 * `UPDATE_ROLLBACK` reverts it first.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { planRollback, replaySteps } from '../../../src/deployment/rollback-executor/plan.js';
import type { ResourceState } from '../../../src/types/state.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const QUEUE = 'AWS::SQS::Queue';

function rec(
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = []
): ResourceState {
  return { physicalId, resourceType, properties, attributes: {}, dependencies, provisionedBy: 'sdk' };
}

function op(
  logicalId: string,
  resourceType: string,
  deps: string[],
  replaced = false
): CompletedOperation {
  return {
    logicalId,
    changeType: 'UPDATE',
    resourceType,
    provisionedBy: 'sdk',
    physicalId: replaced ? `${logicalId}-new` : logicalId,
    previousState: rec(logicalId, resourceType, { v: 'old' }, deps),
    properties: { v: 'new' },
    oldResourceRetained: false,
  };
}

// The measured deploy (hunt r020110442): the policy and the layer's
// replacement completed first, then the function, then its URL, event invoke
// config and alias.
const lambdaStack = () => {
  const policy = op('Policy', 'AWS::IAM::Policy', ['Role', 'Queue']);
  const layer = op('Layer', 'AWS::Lambda::LayerVersion', [], true);
  const fn = op('Fn', 'AWS::Lambda::Function', ['Role', 'Policy', 'Layer']);
  const url = op('Url', 'AWS::Lambda::Url', ['Fn']);
  const eic = op('Eic', 'AWS::Lambda::EventInvokeConfig', ['Fn', 'Queue']);
  const alias = op('Alias', 'AWS::Lambda::Alias', ['Fn']);
  const state: Record<string, ResourceState> = {
    Role: rec('role', 'AWS::IAM::Role', {}),
    Queue: rec('queue', QUEUE, {}),
    Topic: rec('topic', 'AWS::SNS::Topic', {}),
    Policy: rec('Policy', 'AWS::IAM::Policy', { v: 'new' }, ['Role', 'Topic']),
    Layer: rec('Layer-new', 'AWS::Lambda::LayerVersion', { v: 'new' }),
    Fn: rec('Fn', 'AWS::Lambda::Function', { v: 'new' }, ['Role', 'Policy', 'Layer']),
    Url: rec('Url', 'AWS::Lambda::Url', { v: 'new' }, ['Fn']),
    Eic: rec('Eic', 'AWS::Lambda::EventInvokeConfig', { v: 'new' }, ['Fn', 'Topic']),
    Alias: rec('Alias', 'AWS::Lambda::Alias', { v: 'new' }, ['Fn']),
  };
  return { completed: [policy, layer, fn, url, eic, alias], state };
};

describe('a dependency walled off from its dependent reverts ahead of it (#7535)', () => {
  let calls: string[];
  let ctx: RollbackExecutorContext;

  beforeEach(() => {
    calls = [];
    let policyReverted = false;
    const provider = {
      create: vi.fn(async (logicalId: string) => {
        calls.push(`create ${logicalId}`);
        return { physicalId: logicalId, attributes: {} };
      }),
      update: vi.fn(async (logicalId: string, physicalId: string) => {
        calls.push(`update ${logicalId}`);
        if (logicalId === 'Policy') policyReverted = true;
        // AWS refuses an SQS destination the function role cannot send to.
        if (logicalId === 'Eic' && !policyReverted) {
          throw new Error(
            'InvalidParameterValueException: The function execution role does not have permissions to call SendMessage on SQS'
          );
        }
        return { physicalId, wasReplaced: false, attributes: {} };
      }),
      delete: vi.fn(async (logicalId: string) => {
        calls.push(`delete ${logicalId}`);
      }),
    };
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getProvider: () => provider,
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  it('the replay restores the event invoke config after the role policy', async () => {
    const { completed, state } = lambdaStack();
    const result = await replayRollback(completed, state, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls.indexOf('update Policy')).toBeLessThan(calls.indexOf('update Eic'));
    expect(calls.indexOf('update Fn')).toBeLessThan(calls.indexOf('delete Layer'));
  });

  it('reverts the role policy before the function and its event invoke config', () => {
    const { completed, state } = lambdaStack();
    const order = replaySteps(completed, state).map((st) => `${st.op.logicalId}:${st.part}`);
    const at = (id: string) => order.findIndex((step) => step.startsWith(`${id}:`));
    expect(at('Policy')).toBeLessThan(at('Fn'));
    expect(at('Policy')).toBeLessThan(at('Eic'));
    expect(at('Fn')).toBeLessThan(at('Eic'));
    // The old layer is back before the function names it, and the function
    // leaves the new layer before the reversal deletes it.
    expect(order.indexOf('Layer:recreate')).toBeLessThan(at('Fn'));
    expect(at('Fn')).toBeLessThan(order.indexOf('Layer:delete-new'));
  });

  it('reverts the shared role policy first when a sibling function using it is replaced too', () => {
    // Review of #7535: Fn2 shares the role's default policy and was replaced.
    // Since #7556 its old copy, which needs the old policy too, is re-created
    // after the policy's revert.
    const { completed, state } = lambdaStack();
    const fn2 = op('Fn2', 'AWS::Lambda::Function', ['Role', 'Policy'], true);
    state['Fn2'] = rec('Fn2-new', 'AWS::Lambda::Function', { v: 'new' }, ['Role', 'Policy']);
    for (const forward of [
      [completed[0]!, fn2, completed[1]!, ...completed.slice(2)],
      [completed[0]!, completed[1]!, fn2, ...completed.slice(2)],
    ]) {
      const order = replaySteps(forward, state).map((st) => `${st.op.logicalId}:${st.part}`);
      const at = (id: string) => order.findIndex((step) => step.startsWith(`${id}:`));
      expect(at('Policy'), order.join(',')).toBeLessThan(at('Fn'));
      expect(at('Policy'), order.join(',')).toBeLessThan(at('Fn2'));
      expect(at('Fn'), order.join(',')).toBeLessThan(at('Eic'));
      expect(at('Fn'), order.join(',')).toBeLessThan(order.indexOf('Layer:delete-new'));
    }
  });

  it('re-creates a replacement after the dependency it reads, ahead of its reader (#7556)', () => {
    // R is replaced and reads D; X reads both.
    const d = op('D', QUEUE, []);
    const r = op('R', QUEUE, ['D'], true);
    const x = op('X', QUEUE, ['R', 'D']);
    const state: Record<string, ResourceState> = {
      D: rec('D', QUEUE, { v: 'new' }),
      R: rec('R-new', QUEUE, { v: 'new' }, ['D']),
      X: rec('X', QUEUE, { v: 'new' }, ['R', 'D']),
    };
    const steps = replaySteps([d, r, x], state).map((st) => `${st.op.logicalId}:${st.part}`);
    expect(steps).toEqual(['D:all', 'R:recreate', 'X:all', 'R:delete-new']);
  });

  it('never moves a standalone inline policy ahead', () => {
    const { completed, state } = lambdaStack();
    completed[0] = op('Policy', 'AWS::IAM::RolePolicy', ['Role', 'Queue']);
    state['Policy'] = rec('Policy', 'AWS::IAM::RolePolicy', { v: 'new' }, ['Role', 'Topic']);
    const order = planRollback(completed, state).map((i) => i.op.logicalId);
    expect(order[order.length - 1]).toBe('Policy');
  });
});
