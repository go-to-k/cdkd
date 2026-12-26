/**
 * go-to-k/cdkd#9350: an SDK read spells an unset property as a placeholder (an EventBus with no
 * dead-letter queue reads `DeadLetterConfig: { Arn: '' }`). A deploy removing the property must not
 * record that read as a removal it still showed, so `drift --revert` reverts an out-of-band change.
 * Only the provider that writes the placeholder can say it means unset (`readUnsetSpellings`): an
 * empty-valued map is configuration (`{ FLAG: '' }`), so nothing else is read as unset.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import fc from 'fast-check';
import { isDeepStrictEqual } from 'node:util';
import { DescribeEventBusCommand } from '@aws-sdk/client-eventbridge';
import {
  UpdateFunctionConfigurationCommand,
  GetFunctionCommand,
  GetFunctionRecursionConfigCommand,
  GetRuntimeManagementConfigCommand,
} from '@aws-sdk/client-lambda';

const mockEventBridgeSend = vi.fn();
const mockLambdaSend = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    eventBridge: {
      send: mockEventBridgeSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    lambda: { send: mockLambdaSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

const { EventBridgeBusProvider } = await import(
  '../../../src/provisioning/providers/eventbridge-bus-provider.js'
);
const { LambdaFunctionProvider } = await import(
  '../../../src/provisioning/providers/lambda-function-provider.js'
);
const { sanitizeDeadLetterConfig } = await import(
  '../../../src/provisioning/providers/eventbridge-bus-dlq.js'
);
const { stampRemovalShownKeys, stampSdkRemovalShownKeys } = await import(
  '../../../src/deployment/deploy-engine/removal-shown-keys.js'
);
const { buildReadCurrentStateContext, compareDriftReadback } = await import(
  '../../../src/cli/commands/drift/compare.js'
);
const { deploySentKeys, sentUnshownDriftKeys } = await import(
  '../../../src/cli/commands/drift/revert-deploy-sent.js'
);
import type { DriftedOutcome } from '../../../src/cli/commands/drift/outcome.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const BUS = 'AWS::Events::EventBus';
const QUEUE = 'arn:aws:sqs:us-east-1:123456789012:dlq';
const NAME = 'bus';

function busRecord(over: Partial<ResourceState>): ResourceState {
  return { physicalId: NAME, resourceType: BUS, properties: { Name: NAME }, ...over };
}

function outcomeOf(
  record: ResourceState,
  changes: DriftedOutcome['changes'],
  aws: Record<string, unknown>
): DriftedOutcome {
  return {
    kind: 'drifted',
    logicalId: 'Bus',
    resourceType: record.resourceType,
    changes,
    awsProperties: aws,
    secrets: new Map(),
    maskedPaths: new Set(),
    uncertifiedPaths: [],
    secretsIncomplete: false,
    notComparedCause: undefined,
  } as DriftedOutcome;
}

describe('an EventBus read after its DeadLetterConfig removal (go-to-k/cdkd#9350)', () => {
  beforeEach(() => {
    mockEventBridgeSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeEventBusCommand) return { Name: NAME };
      return { Tags: [] };
    });
  });

  async function readUnsetBus(): Promise<Record<string, unknown>> {
    const read = await new EventBridgeBusProvider().readCurrentState(NAME, 'Bus', BUS, { Name: NAME }, {
      afterOwnWrite: true,
    } as never);
    return read as Record<string, unknown>;
  }

  it('declares exactly what its read spells for no queue, a value the API reads as no queue', async () => {
    const provider = new EventBridgeBusProvider();
    const declared = provider.readUnsetSpellings();
    const read = await readUnsetBus();
    expect(read['DeadLetterConfig']).toEqual(declared['DeadLetterConfig']);
    expect(sanitizeDeadLetterConfig(declared['DeadLetterConfig'])).toBeUndefined();
  });

  it('records no removal its read still showed when the read spells it unset', async () => {
    const observed = await readUnsetBus();
    const prior = busRecord({ properties: { Name: NAME, DeadLetterConfig: { Arn: QUEUE } } });
    const target = busRecord({ observedProperties: observed });
    stampSdkRemovalShownKeys(target, prior, observed, new EventBridgeBusProvider());
    expect(target.sdkRemovalShownKeys).toBeUndefined();
    // Without the provider's word the placeholder is read as a value, and refuses.
    stampSdkRemovalShownKeys(target, prior, observed, undefined);
    expect(target.sdkRemovalShownKeys).toEqual(['DeadLetterConfig']);
  });

  it('still records it when the read shows the removed queue', () => {
    const prior = busRecord({ properties: { Name: NAME, DeadLetterConfig: { Arn: QUEUE } } });
    const observed = { Name: NAME, DeadLetterConfig: { Arn: QUEUE } };
    const target = busRecord({ observedProperties: observed });
    stampSdkRemovalShownKeys(target, prior, observed, new EventBridgeBusProvider());
    expect(target.sdkRemovalShownKeys).toEqual(['DeadLetterConfig']);
  });

  it('then reverts a queue attached out of band', async () => {
    const observed = await readUnsetBus();
    const prior = busRecord({ properties: { Name: NAME, DeadLetterConfig: { Arn: QUEUE } } });
    const record = busRecord({ observedProperties: observed });
    stampSdkRemovalShownKeys(record, prior, observed, new EventBridgeBusProvider());
    const aws = { ...observed, DeadLetterConfig: { Arn: QUEUE } };
    const changes = [
      { path: 'DeadLetterConfig.Arn', stateValue: '', awsValue: QUEUE },
    ] as DriftedOutcome['changes'];
    const outcome = outcomeOf(record, changes, aws);
    expect(sentUnshownDriftKeys(record, outcome)).toEqual([]);
    expect(await deploySentKeys(record, outcome, {} as ResourceProvider)).toEqual([]);
  });
});

describe('an empty-valued map a provider does not declare (go-to-k/cdkd#9350)', () => {
  it('keeps a lagged read of a removed map whose values are empty: its keys are the configuration', () => {
    const lambda = 'AWS::Lambda::Function';
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ FLAG: '' }, { Variables: { FLAG: '' } }],
      // Variables GetFunction could not return.
      [{ FLAG: '' }, { Variables: {}, Error: { ErrorCode: 'KMSAccessDeniedException' } }],
      // The other entry left out of band before the deploy.
      [{ FLAG: '', OTHER: 'x' }, { Variables: { FLAG: '' } }],
      // The value changed to '' out of band before the deploy.
      [{ FLAG: 'x' }, { Variables: { FLAG: '' } }],
    ];
    for (const [variables, read] of cases) {
      const prior: ResourceState = {
        physicalId: 'fn',
        resourceType: lambda,
        properties: { Environment: { Variables: variables } },
      };
      const observed = { Environment: read };
      const target: ResourceState = { physicalId: 'fn', resourceType: lambda, properties: {} };
      stampSdkRemovalShownKeys(target, prior, observed, new LambdaFunctionProvider());
      expect(target.sdkRemovalShownKeys).toEqual(['Environment']);
    }
  });
});

const TYPE = 'Custom::Unmodelled';
const scalar = fc.constantFrom<unknown>('', 'x', 'y', null, 0, false);
const tree = fc.letrec<{ node: unknown }>((tie) => ({
  node: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    scalar,
    fc.array(tie('node'), { maxLength: 2 }),
    fc.dictionary(fc.constantFrom('Arn', 'FLAG', 'Items'), tie('node'), { maxKeys: 2 })
  ),
})).node;
const removed = tree.filter((v) => v !== null && v !== undefined);

function shallowHolds(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

describe('removal notes over generated reads and declared spellings (go-to-k/cdkd#9350)', () => {
  it('both routes note a read that holds anything, unless it is exactly the declared spelling', () => {
    fc.assert(
      fc.property(
        removed,
        tree,
        fc.option(tree, { nil: undefined }),
        fc.boolean(),
        fc.boolean(),
        (prior, other, declared, echo, cc) => {
          const read = echo && declared !== undefined ? structuredClone(declared) : other;
          const reader = declared === undefined ? undefined : { readUnsetSpellings: () => ({ K: declared }) };
          const before: ResourceState = { physicalId: 'r', resourceType: TYPE, properties: { K: prior } };
          const target: ResourceState = {
            physicalId: 'r',
            resourceType: TYPE,
            properties: {},
            ...(cc && { provisionedBy: 'cc-api' as const }),
          };
          if (cc) stampRemovalShownKeys(target, before, { K: read }, reader);
          else stampSdkRemovalShownKeys(target, before, { K: read }, reader);
          const listed = (cc ? target.ccRemovalShownKeys : target.sdkRemovalShownKeys) ?? [];
          const spelledUnset = declared !== undefined && isDeepStrictEqual(read, declared);
          expect(listed.includes('K')).toBe(shallowHolds(read) && !spelledUnset);
        }
      ),
      { numRuns: 1000 }
    );
  });

  it('a spelling declared for another type or key reads nothing as unset', () => {
    fc.assert(
      fc.property(removed, tree, fc.boolean(), (prior, read, cc) => {
        const reader = {
          readUnsetSpellings: (type: string) => (type === TYPE ? { Other: read } : { K: read }),
        };
        const before: ResourceState = { physicalId: 'r', resourceType: TYPE, properties: { K: prior } };
        const target: ResourceState = {
          physicalId: 'r',
          resourceType: TYPE,
          properties: {},
          ...(cc && { provisionedBy: 'cc-api' as const }),
        };
        if (cc) stampRemovalShownKeys(target, before, { K: read }, reader);
        else stampSdkRemovalShownKeys(target, before, { K: read }, reader);
        const listed = (cc ? target.ccRemovalShownKeys : target.sdkRemovalShownKeys) ?? [];
        expect(listed.includes('K')).toBe(shallowHolds(read));
      }),
      { numRuns: 500 }
    );
  });
});

const LAMBDA = 'AWS::Lambda::Function';
const FN = 'fn';

function lambdaRecord(over: Partial<ResourceState>): ResourceState {
  return { physicalId: FN, resourceType: LAMBDA, properties: {}, ...over };
}

async function readFunction(
  configuration: Record<string, unknown>,
  unreadKeys?: Set<string>
): Promise<Record<string, unknown>> {
  mockLambdaSend.mockImplementation(async (command: unknown) => {
    if (command instanceof GetFunctionCommand) {
      return { Configuration: { FunctionName: FN, ...configuration }, Tags: {} };
    }
    if (command instanceof GetFunctionRecursionConfigCommand) return { RecursiveLoop: 'Terminate' };
    if (command instanceof GetRuntimeManagementConfigCommand) return { UpdateRuntimeOn: 'Auto' };
    return {};
  });
  return (await new LambdaFunctionProvider().readCurrentState(FN, 'Fn', LAMBDA, {}, {
    ...(unreadKeys && { unreadKeys }),
  })) as Record<string, unknown>;
}

/** What GetFunction reports once every removal a Lambda update sends has applied. */
const RESET_FUNCTION = {
  Timeout: 3,
  MemorySize: 128,
  Description: '',
  Architectures: ['x86_64'],
  TracingConfig: { Mode: 'PassThrough' },
  EphemeralStorage: { Size: 512 },
  SnapStart: { ApplyOn: 'None', OptimizationStatus: 'Off' },
  LoggingConfig: { LogFormat: 'Text', LogGroup: `/aws/lambda/${FN}` },
  VpcConfig: { SubnetIds: [], SecurityGroupIds: [], VpcId: '' },
};

describe('a Lambda read after its Environment removal (go-to-k/cdkd#9359)', () => {
  const prior = lambdaRecord({ properties: { Environment: { Variables: { A: '1' } } } });

  it('records no removal for a function with no environment, and the revert goes ahead', async () => {
    const unread = new Set<string>();
    const observed = await readFunction({}, unread);
    expect(unread.size).toBe(0);
    const record = lambdaRecord({ observedProperties: observed });
    stampSdkRemovalShownKeys(record, prior, observed, new LambdaFunctionProvider());
    expect(record.sdkRemovalShownKeys).toBeUndefined();
    const aws = { ...observed, Environment: { Variables: { OOB: 'x' } } };
    const changes = [
      { path: 'Environment.Variables.OOB', stateValue: undefined, awsValue: 'x' },
    ] as DriftedOutcome['changes'];
    const outcome = outcomeOf(record, changes, aws);
    expect(sentUnshownDriftKeys(record, outcome)).toEqual([]);
  });

  it('still records it when GetFunction could not return the variables', async () => {
    const unread = new Set<string>();
    const observed = await readFunction(
      { Environment: { Error: { ErrorCode: 'KMSAccessDeniedException', Message: 'denied' } } },
      unread
    );
    // Drift then compares Environment as not read, so no revert sends what it could not see.
    expect([...unread]).toEqual(['Environment']);
    expect(observed['Environment']).toEqual({
      Variables: {},
      Error: { ErrorCode: 'KMSAccessDeniedException' },
    });
    const record = lambdaRecord({ observedProperties: observed });
    stampSdkRemovalShownKeys(record, prior, observed, new LambdaFunctionProvider());
    expect(record.sdkRemovalShownKeys).toEqual(['Environment']);
    const aws = { ...observed, Environment: { Variables: { OOB: 'x' } } };
    const changes = [
      { path: 'Environment.Variables.OOB', stateValue: undefined, awsValue: 'x' },
    ] as DriftedOutcome['changes'];
    expect(sentUnshownDriftKeys(record, outcomeOf(record, changes, aws))).toEqual(['Environment']);
  });

  it('leaves an environment GetFunction could not return out of a later drift and its revert', async () => {
    const baseline = await readFunction({});
    const record = lambdaRecord({
      properties: { FunctionName: FN },
      observedProperties: baseline,
    });
    const readContext = buildReadCurrentStateContext({ resources: { Fn: record } }, 'Fn');
    const aws = (await new LambdaFunctionProvider().readCurrentState(FN, 'Fn', LAMBDA, {}, readContext)) as Record<string, unknown>;
    expect(aws['Environment']).toEqual({ Variables: {} });
    mockLambdaSend.mockImplementation(async (command: unknown) => {
      if (command instanceof GetFunctionCommand) {
        return {
          Configuration: { FunctionName: FN, Environment: { Error: { ErrorCode: 'KMSAccessDeniedException' } } },
          Tags: {},
        };
      }
      if (command instanceof GetFunctionRecursionConfigCommand) return { RecursiveLoop: 'Terminate' };
      return {};
    });
    const failedContext = buildReadCurrentStateContext({ resources: { Fn: record } }, 'Fn');
    const failed = (await new LambdaFunctionProvider().readCurrentState(FN, 'Fn', LAMBDA, {}, failedContext)) as Record<string, unknown>;
    const outcomes: Array<Record<string, unknown>> = [];
    await compareDriftReadback({
      region: 'us-east-1',
      resolvePrincipalUniqueId: async () => undefined,
      outcomes,
      logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      secretResolvers: {},
      producerRegions: new Map(),
      stackSecretNames: new Map(),
      logicalId: 'Fn',
      resource: record,
      provider: new LambdaFunctionProvider(),
      secrets: new Map(),
      printing: new Map(),
      aws: failed,
      readContext: failedContext,
    } as unknown as Parameters<typeof compareDriftReadback>[0]);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ notComparedCause: 'propertyNotRead', unreadKeys: ['Environment'] });
    const changes = (outcomes[0]!['changes'] ?? []) as Array<{ path: string }>;
    expect(changes.filter((change) => change.path.startsWith('Environment'))).toEqual([]);
  });

  it('a revert of another drifted key leaves an unchanged environment out of the call', async () => {
    mockLambdaSend.mockImplementation(async () => ({
      Configuration: { FunctionName: FN, State: 'Active', LastUpdateStatus: 'Successful' },
      Tags: {},
    }));
    const live = { FunctionName: FN, Timeout: 30, Environment: { Variables: {} } };
    const sent = async (desired: Record<string, unknown>, context: Record<string, unknown>) => {
      mockLambdaSend.mockClear();
      await new LambdaFunctionProvider().update('Fn', FN, LAMBDA, desired, live, context as never);
      const call = mockLambdaSend.mock.calls.find(
        ([command]) => command instanceof UpdateFunctionConfigurationCommand
      );
      return (call?.[0] as UpdateFunctionConfigurationCommand | undefined)?.input;
    };
    const revert = await sent({ ...live, Timeout: 3 }, { desiredFromAwsReadback: true });
    expect(revert?.Timeout).toBe(3);
    expect(revert).not.toHaveProperty('Environment', expect.anything());
    const reverted = await sent(
      { ...live, Environment: { Variables: { A: '1' } } },
      { desiredFromAwsReadback: true }
    );
    expect(reverted?.Environment).toEqual({ Variables: { A: '1' } });
    const unreadable = { ...live, Environment: { Variables: {}, Error: { ErrorCode: 'KMSAccessDeniedException' } } };
    mockLambdaSend.mockClear();
    await new LambdaFunctionProvider().update(
      'Fn',
      FN,
      LAMBDA,
      { ...live, Timeout: 3 },
      unreadable,
      { desiredFromAwsReadback: true } as never
    );
    const overUnread = mockLambdaSend.mock.calls.find(
      ([command]) => command instanceof UpdateFunctionConfigurationCommand
    )?.[0] as UpdateFunctionConfigurationCommand | undefined;
    expect(overUnread?.input).not.toHaveProperty('Environment', expect.anything());
    const deployed = await sent({ ...live, Timeout: 3 }, {});
    expect(deployed?.Environment).toEqual({ Variables: {} });
  });

  it('notes a removed environment exactly when the read holds a variable or an error', async () => {
    const name = fc.constantFrom('A', 'B', 'FLAG');
    const response = fc.record(
      {
        Variables: fc.dictionary(name, fc.constantFrom('', 'x'), { maxKeys: 2 }),
        Error: fc.record(
          { ErrorCode: fc.constantFrom('', 'KMSAccessDeniedException'), Message: fc.string() },
          { requiredKeys: [] }
        ),
      },
      { requiredKeys: [] }
    );
    await fc.assert(
      fc.asyncProperty(response, async (environment) => {
        const observed = await readFunction({ Environment: environment });
        const record = lambdaRecord({ observedProperties: observed });
        stampSdkRemovalShownKeys(record, prior, observed, new LambdaFunctionProvider());
        const shown =
          environment.Error !== undefined || Object.keys(environment.Variables ?? {}).length > 0;
        expect(record.sdkRemovalShownKeys ?? []).toEqual(shown ? ['Environment'] : []);
      }),
      { numRuns: 300 }
    );
  });

  it('declares exactly what its read spells for every key once its removal applied', async () => {
    const observed = await readFunction(RESET_FUNCTION);
    const provider = new LambdaFunctionProvider();
    const declared = provider.readUnsetSpellings(LAMBDA, observed);
    expect(Object.keys(declared).sort()).toEqual(
      [
        ...provider.removalDefaults.get(LAMBDA)!.keys(),
        'VpcConfig',
        'Architectures',
        'RuntimeManagementConfig',
      ].sort()
    );
    expect(provider.readUnsetSpellings('AWS::Other::Type', observed)).toEqual({});
    for (const [key, spelling] of Object.entries(declared)) {
      if (Object.hasOwn(observed, key)) expect([key, observed[key]]).toEqual([key, spelling]);
    }
    const removed = Object.fromEntries(
      Object.keys(declared).map((key) => [key, { stale: true }])
    );
    const record = lambdaRecord({ observedProperties: observed });
    stampSdkRemovalShownKeys(
      record,
      lambdaRecord({ properties: removed }),
      observed,
      new LambdaFunctionProvider()
    );
    expect(record.sdkRemovalShownKeys).toBeUndefined();
  });

  it('keeps a removed log group or VPC the read still shows', async () => {
    const observed = await readFunction({
      ...RESET_FUNCTION,
      LoggingConfig: { LogFormat: 'Text', LogGroup: '/custom/group' },
      VpcConfig: { SubnetIds: ['subnet-1'], SecurityGroupIds: ['sg-1'] },
    });
    const record = lambdaRecord({ observedProperties: observed });
    stampSdkRemovalShownKeys(
      record,
      lambdaRecord({ properties: { LoggingConfig: { LogGroup: '/custom/group' }, VpcConfig: {} } }),
      observed,
      new LambdaFunctionProvider()
    );
    expect(record.sdkRemovalShownKeys).toEqual(['LoggingConfig', 'VpcConfig']);
  });
});
