/**
 * go-to-k/cdkd#7376: a create or update whose resolved properties name a
 * Lambda function this deploy left `Pending` waits for it to turn `Active`,
 * unless its type is measured to accept a `Pending` function. Driven through
 * `DeployEngine.deploy` with the REAL `DiffCalculator`, `DagBuilder` and
 * resolver, so the wait is proven at both engine sites (create, update), on
 * the values the resolver hands the provider.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import {
  notePendingLambdaFunction,
  resetPendingLambdaFunctionsForTest,
} from '../../../src/provisioning/lambda-pending-functions.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const order = vi.hoisted(() => [] as string[]);

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        ),
    },
    sts: { send: () => Promise.resolve({ Account: '123456789012' }) },
  }),
}));

vi.mock('p-limit', () => ({ default: () => <T>(fn: () => T) => fn() }));

vi.mock('../../../src/provisioning/providers/custom-resource/lambda-waiter.js', () => ({
  waitForLambdaFunctionActive: vi.fn(async (_client: unknown, arn: string) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    order.push(`active ${arn}`);
  }),
}));

const STACK = 'lambda-pending-stack';
const REGION = 'us-east-1';
const FN_NAME = 'vpc-fn';
const FN_ARN = `arn:aws:lambda:${REGION}:123456789012:function:${FN_NAME}`;

const template = (): CloudFormationTemplate => ({
  Resources: {
    Fn: {
      Type: 'AWS::Lambda::Function',
      Properties: { FunctionName: FN_NAME, Role: 'arn:aws:iam::123456789012:role/r' },
    },
    Version: { Type: 'AWS::Lambda::Version', Properties: { FunctionName: { Ref: 'Fn' } } },
    Filter: {
      Type: 'AWS::Logs::SubscriptionFilter',
      Properties: {
        LogGroupName: '/lg',
        FilterPattern: '',
        DestinationArn: { 'Fn::GetAtt': ['Fn', 'Arn'] },
      },
    },
    Perm: {
      Type: 'AWS::Lambda::Permission',
      Properties: {
        FunctionName: { 'Fn::GetAtt': ['Fn', 'Arn'] },
        Action: 'lambda:InvokeFunction',
        Principal: 'logs.amazonaws.com',
      },
    },
    Param: {
      Type: 'AWS::SSM::Parameter',
      Properties: { Type: 'String', Value: { 'Fn::GetAtt': ['Fn', 'Arn'] } },
    },
  },
});

function priorState(): StackState {
  const paramProps = { Type: 'String', Value: 'old' };
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: {
      Param: {
        physicalId: 'param-1',
        resourceType: 'AWS::SSM::Parameter',
        properties: paramProps,
        observedProperties: paramProps,
        attributes: {},
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
  };
}

describe('DeployEngine - consumers of a Lambda function left Pending (#7376)', () => {
  let provider: {
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    getAttribute: ReturnType<typeof vi.fn>;
    readCurrentState: ReturnType<typeof vi.fn>;
  };
  let stateBackend: { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };
  let leavePending = true;

  beforeEach(() => {
    order.length = 0;
    leavePending = true;
    resetPendingLambdaFunctionsForTest();
    provider = {
      create: vi.fn(async (logicalId: string) => {
        if (logicalId === 'Fn') {
          // What LambdaFunctionProvider.create does on a `Pending` answer.
          if (leavePending) notePendingLambdaFunction({} as never, 'Fn', FN_NAME, FN_ARN);
          order.push('created Fn');
          return { physicalId: FN_NAME, attributes: { Arn: FN_ARN } };
        }
        order.push(`created ${logicalId}`);
        return { physicalId: `${logicalId}-id`, attributes: {} };
      }),
      update: vi.fn(async (logicalId: string, physicalId: string) => {
        order.push(`updated ${logicalId}`);
        return { physicalId, wasReplaced: false };
      }),
      delete: vi.fn(),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn(() => Promise.resolve(undefined)),
    };
    stateBackend = {
      getState: vi.fn(() => Promise.resolve({ state: priorState(), etag: 'etag-old' })),
      saveState: vi.fn(() => Promise.resolve('etag-new')),
    };
  });

  function makeEngine(): DeployEngine {
    return new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: () => Promise.resolve(true),
        releaseLock: () => Promise.resolve(undefined),
      } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: () => provider,
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: () => [],
        validateResourceTypes: () => undefined,
        validateResourceProperties: () => undefined,
      } as never,
      { dryRun: false },
      REGION,
      {
        updateForStack: () => Promise.resolve(undefined),
        prefetch: () => Promise.resolve(undefined),
        lookup: () => Promise.resolve(null),
        loadCount: 1,
        patchEntry: () => Promise.resolve(undefined),
      } as never
    );
  }

  const at = (entry: string): number => {
    const index = order.indexOf(entry);
    expect(index, `${entry} in ${JSON.stringify(order)}`).toBeGreaterThanOrEqual(0);
    return index;
  };

  it('a Version create (by name) and a SubscriptionFilter create (by ARN) wait for Active', async () => {
    await makeEngine().deploy(STACK, template());
    const active = at(`active ${FN_ARN}`);
    expect(at('created Version')).toBeGreaterThan(active);
    expect(at('created Filter')).toBeGreaterThan(active);
  });

  it('an update of an existing resource re-pointed at the function waits too', async () => {
    await makeEngine().deploy(STACK, template());
    expect(at('updated Param')).toBeGreaterThan(at(`active ${FN_ARN}`));
  });

  it('a type measured to accept a Pending function does not wait', async () => {
    await makeEngine().deploy(STACK, template());
    expect(at('created Perm')).toBeLessThan(at(`active ${FN_ARN}`));
  });

  it('one wait serves every consumer of the function', async () => {
    const { waitForLambdaFunctionActive } = await import(
      '../../../src/provisioning/providers/custom-resource/lambda-waiter.js'
    );
    await makeEngine().deploy(STACK, template());
    expect(waitForLambdaFunctionActive).toHaveBeenCalledTimes(1);
  });

  it('a function created Active is never waited for', async () => {
    leavePending = false;
    await makeEngine().deploy(STACK, template());
    expect(order.some((entry) => entry.startsWith('active '))).toBe(false);
    expect(at('created Version')).toBeGreaterThan(at('created Fn'));
  });
});
