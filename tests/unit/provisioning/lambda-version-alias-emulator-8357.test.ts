import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import {
  runWithRealAws,
  setAwsEndpointOverrideSource,
} from '../../../src/utils/aws-client-defaults.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';

const send = vi.fn();
vi.mock('@aws-sdk/client-lambda', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-lambda')>()),
  LambdaClient: function LambdaClient() {
    return { send: (cmd: unknown) => send(cmd), config: { region: async () => 'us-east-1' } };
  },
}));
const shift = vi.fn();
vi.mock('../../../src/provisioning/cloud-control/codedeploy-alias-update.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/cloud-control/codedeploy-alias-update.js')>()),
  shiftAliasThroughCodeDeploy: (...args: unknown[]) => shift(...args),
}));

const VERSION_TYPE = 'AWS::Lambda::Version';
const ALIAS_TYPE = 'AWS::Lambda::Alias';
const FN = 'arn:aws:lambda:us-east-1:000000000000:function:f1';
const VERSION_ARN = `${FN}:3`;
const ALIAS_ARN = `${FN}:live`;
const classes = await loadProviderClasses();

function registry(): ProviderRegistry {
  const reg = new ProviderRegistry();
  registerAllProviders(reg, classes);
  return reg;
}
const versionProvider = () =>
  registry().getProvider(VERSION_TYPE) as InstanceType<typeof classes.EmulatorLambdaVersionProvider>;
const aliasProvider = () =>
  registry().getProvider(ALIAS_TYPE) as InstanceType<typeof classes.EmulatorLambdaAliasProvider>;

let responses: Record<string, unknown>;
const commands = () => send.mock.calls.map(([cmd]) => cmd.constructor.name as string);
const input = (name: string) =>
  send.mock.calls.find(([cmd]) => cmd.constructor.name === name)?.[0].input as Record<string, unknown>;
const failure = (run: Promise<unknown>): Promise<Error> =>
  run.then(
    () => new Error('resolved'),
    (e: unknown) => e as Error
  );
const awsError = (name: string, message: string) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 } });

beforeEach(() => {
  setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' }));
  shift.mockResolvedValue('none');
  responses = {
    PublishVersionCommand: { FunctionArn: VERSION_ARN, Version: '3' },
    GetProvisionedConcurrencyConfigCommand: { Status: 'READY', RequestedProvisionedConcurrentExecutions: 2 },
    CreateAliasCommand: { AliasArn: ALIAS_ARN },
    GetAliasCommand: { AliasArn: ALIAS_ARN, Name: 'live', FunctionVersion: '3', Description: '' },
    GetFunctionConfigurationCommand: {
      FunctionArn: VERSION_ARN,
      FunctionName: 'f1',
      Version: '3',
      Description: 'from the function',
      CodeSha256: 'sha',
    },
  };
  send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    const reply = responses[cmd.constructor.name];
    if (reply instanceof Error) throw reply;
    return reply ?? {};
  });
});
afterEach(() => {
  setAwsEndpointOverrideSource(undefined);
  vi.restoreAllMocks();
});

function warnings(): () => string {
  const spy = vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => undefined);
  return () => spy.mock.calls.map((c) => String(c[0])).join('\n');
}

describe.each([VERSION_TYPE, ALIAS_TYPE])('%s routing (#8357)', (type) => {
  it('selects the SDK route only for a new emulator record; real AWS and recorded CC keep Cloud Control', () => {
    expect(registry().getProviderFor({ resourceType: type }).provisionedBy).toBe('sdk');
    expect(registry().getProviderFor({ resourceType: type, provisionedBy: 'cc-api' }).provisionedBy).toBe('cc-api');
    expect(runWithRealAws(() => registry().getProviderFor({ resourceType: type })).provisionedBy).toBe('cc-api');
    setAwsEndpointOverrideSource(undefined);
    expect(registry().getProviderFor({ resourceType: type }).provisionedBy).toBe('cc-api');
  });
});

describe('AWS Emulator Lambda Version (#8357)', () => {
  it('publishes the version and records its ARN, with Version and FunctionArn for Fn::GetAtt', async () => {
    const result = await versionProvider().create('V', VERSION_TYPE, {
      FunctionName: 'f1',
      Description: 'd',
      CodeSha256: 'sha',
    });
    expect(result).toEqual({ physicalId: VERSION_ARN, attributes: { Version: '3', FunctionArn: VERSION_ARN } });
    expect(commands()).toEqual(['PublishVersionCommand', 'GetFunctionConfigurationCommand']);
    expect(input('PublishVersionCommand')).toEqual({ FunctionName: 'f1', Description: 'd', CodeSha256: 'sha' });
    expect(input('GetFunctionConfigurationCommand')).toEqual({ FunctionName: VERSION_ARN });
  });

  it('waits while the new version is Pending, and fails on a Failed one with its reason', async () => {
    const states = [{ State: 'Pending' }, { State: 'Active' }];
    responses['GetFunctionConfigurationCommand'] = undefined;
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'GetFunctionConfigurationCommand') return states.shift() ?? { State: 'Active' };
      return responses[cmd.constructor.name] ?? {};
    });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const run = versionProvider().create('V', VERSION_TYPE, { FunctionName: 'f1' });
      await vi.advanceTimersByTimeAsync(5_000);
      await run;
    } finally {
      vi.useRealTimers();
    }
    expect(commands().filter((c) => c === 'GetFunctionConfigurationCommand')).toHaveLength(2);
    responses['GetFunctionConfigurationCommand'] = { State: 'Failed', StateReason: 'image gone' };
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => responses[cmd.constructor.name] ?? {});
    expect((await failure(versionProvider().create('V', VERSION_TYPE, { FunctionName: 'f1' }))).message).toMatch(
      /Failed to create V: .*is Failed: image gone/
    );
  });

  it('applies RuntimePolicy, provisioned concurrency (waiting for READY) and scaling to the new version', async () => {
    responses['GetProvisionedConcurrencyConfigCommand'] = { Status: 'READY' };
    await versionProvider().create('V', VERSION_TYPE, {
      FunctionName: 'f1',
      RuntimePolicy: { UpdateRuntimeOn: 'Auto' },
      ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: '2' },
      FunctionScalingConfig: { MinExecutionEnvironments: 1, MaxExecutionEnvironments: 2 },
    });
    expect(commands()).toEqual([
      'PublishVersionCommand',
      'GetFunctionConfigurationCommand',
      'PutRuntimeManagementConfigCommand',
      'PutProvisionedConcurrencyConfigCommand',
      'GetProvisionedConcurrencyConfigCommand',
      'PutFunctionScalingConfigCommand',
      'GetFunctionConfigurationCommand',
    ]);
    expect(input('PutRuntimeManagementConfigCommand')).toEqual({ FunctionName: 'f1', Qualifier: '3', UpdateRuntimeOn: 'Auto' });
    expect(input('PutProvisionedConcurrencyConfigCommand')).toEqual({
      FunctionName: 'f1',
      Qualifier: '3',
      ProvisionedConcurrentExecutions: 2,
    });
    expect(input('PutFunctionScalingConfigCommand')).toEqual({
      FunctionName: 'f1',
      Qualifier: '3',
      FunctionScalingConfig: { MinExecutionEnvironments: 1, MaxExecutionEnvironments: 2 },
    });
  });

  it('fails a create whose provisioned concurrency FAILED, naming the reason, and leaves the version (it may be shared)', async () => {
    responses['GetProvisionedConcurrencyConfigCommand'] = { Status: 'FAILED', StatusReason: 'no capacity' };
    const error = await failure(
      versionProvider().create('V', VERSION_TYPE, {
        FunctionName: 'f1',
        ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: 1 },
      })
    );
    expect(error.message).toMatch(/Failed to create V: .*FAILED: no capacity/);
    expect(commands()).not.toContain('DeleteFunctionCommand');
  });

  it('refuses a malformed block on a template create before any call, and warns and leaves it out on a replay', async () => {
    const bag = { FunctionName: 'f1', ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: 'many' } };
    expect((await failure(versionProvider().create('V', VERSION_TYPE, bag))).message).toMatch(/ProvisionedConcurrentExecutions/);
    expect(commands()).toEqual([]);
    const logged = warnings();
    await versionProvider().create('V', VERSION_TYPE, bag, { replayingState: true });
    expect(commands()).toEqual(['PublishVersionCommand', 'GetFunctionConfigurationCommand']);
    expect(logged()).toMatch(/V: the recorded ProvisionedConcurrencyConfig is unusable/);
  });

  it('updates only FunctionScalingConfig in place, on the version qualifier', async () => {
    const result = await versionProvider().update(
      'V',
      VERSION_ARN,
      VERSION_TYPE,
      { FunctionName: 'f1', FunctionScalingConfig: { MaxExecutionEnvironments: 4 } },
      { FunctionName: 'f1', FunctionScalingConfig: { MaxExecutionEnvironments: 2 } }
    );
    expect(result).toEqual({ physicalId: VERSION_ARN, wasReplaced: false });
    expect(commands()).toEqual(['PutFunctionScalingConfigCommand', 'GetFunctionConfigurationCommand']);
    expect(input('PutFunctionScalingConfigCommand')).toEqual({
      FunctionName: FN,
      Qualifier: '3',
      FunctionScalingConfig: { MaxExecutionEnvironments: 4 },
    });
  });

  it('warns and sends nothing when FunctionScalingConfig is removed, and sends nothing for an unchanged bag', async () => {
    const logged = warnings();
    const removed = await versionProvider().update(
      'V',
      VERSION_ARN,
      VERSION_TYPE,
      { FunctionName: 'f1' },
      { FunctionName: 'f1', FunctionScalingConfig: { MaxExecutionEnvironments: 2 } }
    );
    expect(removed).toEqual({ physicalId: VERSION_ARN, wasReplaced: false, sentNothing: true });
    expect(logged()).toMatch(/V: FunctionScalingConfig was removed/);
    await versionProvider().update('V', VERSION_ARN, VERSION_TYPE, { FunctionName: 'f1' }, { FunctionName: 'f1' });
    expect(commands()).toEqual([]);
  });

  it('deletes the version by its ARN; gone is deleted, a conflict is not', async () => {
    await versionProvider().delete('V', VERSION_ARN, VERSION_TYPE);
    expect(input('DeleteFunctionCommand')).toEqual({ FunctionName: VERSION_ARN });
    responses['DeleteFunctionCommand'] = awsError('ResourceNotFoundException', 'Function not found');
    await versionProvider().delete('V', VERSION_ARN, VERSION_TYPE);
    responses['DeleteFunctionCommand'] = awsError(
      'ResourceConflictException',
      'Unable to delete version because the following aliases reference it: [live]'
    );
    const error = await failure(versionProvider().delete('V', VERSION_ARN, VERSION_TYPE));
    expect(error.message).toMatch(/Failed to delete V: .*aliases reference it/);
    expect(isMarkedNotGone(error)).toBe(true);
  });

  it('refuses to delete an id that is not a version ARN, marked not gone, sending nothing', async () => {
    const error = await failure(versionProvider().delete('V', 'f1', VERSION_TYPE));
    expect(error.message).toMatch(/not a Lambda version ARN/);
    expect(isMarkedNotGone(error)).toBe(true);
    expect(commands()).toEqual([]);
  });

  it('reads the version back: recorded FunctionName, Description only when declared, provisioned concurrency', async () => {
    expect(await versionProvider().readCurrentState(VERSION_ARN, 'V', VERSION_TYPE, { FunctionName: 'f1' })).toEqual({
      FunctionName: 'f1',
      ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: 2 },
    });
    responses['GetProvisionedConcurrencyConfigCommand'] = awsError('ProvisionedConcurrencyConfigNotFoundException', 'none');
    expect(
      await versionProvider().readCurrentState(VERSION_ARN, 'V', VERSION_TYPE, { FunctionName: 'f1', Description: 'd' })
    ).toEqual({ FunctionName: 'f1', Description: 'from the function' });
    responses['GetFunctionConfigurationCommand'] = awsError('ResourceNotFoundException', 'gone');
    expect(await versionProvider().readCurrentState(VERSION_ARN, 'V', VERSION_TYPE, {})).toBe(RESOURCE_NOT_FOUND);
  });

  it('reads absence by the version ARN in the stack region only', async () => {
    expect(await versionProvider().readResourceAbsence(VERSION_ARN, VERSION_TYPE, { expectedRegion: 'us-east-1' })).toBe(false);
    expect(await versionProvider().readResourceAbsence(VERSION_ARN, VERSION_TYPE, { expectedRegion: 'us-west-2' })).toBeUndefined();
    responses['GetFunctionConfigurationCommand'] = awsError('ResourceNotFoundException', 'gone');
    expect(await versionProvider().readResourceAbsence(VERSION_ARN, VERSION_TYPE, { expectedRegion: 'us-east-1' })).toBe(true);
  });

  it('imports a version by its ARN, never by a bare function name', async () => {
    const base = { logicalId: 'V', resourceType: VERSION_TYPE, stackName: 's', region: 'us-east-1', properties: { FunctionName: 'f1' } };
    expect(await versionProvider().import({ ...base, knownPhysicalId: VERSION_ARN })).toEqual({
      physicalId: VERSION_ARN,
      attributes: { Version: '3', FunctionArn: VERSION_ARN },
    });
    expect(await versionProvider().import(base)).toBeNull();
    expect(await versionProvider().import({ ...base, knownPhysicalId: 'f1' })).toBeNull();
  });
});

describe('AWS Emulator Lambda Alias (#8357)', () => {
  const ALIAS = { FunctionName: 'f1', Name: 'live', FunctionVersion: '3' };

  it('creates the alias with its routing as the API map, then provisioned concurrency, and records the alias ARN', async () => {
    const result = await aliasProvider().create('A', ALIAS_TYPE, {
      ...ALIAS,
      Description: 'd',
      RoutingConfig: { AdditionalVersionWeights: [{ FunctionVersion: '2', FunctionWeight: 0.25 }] },
      ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: 1 },
    });
    expect(result).toEqual({ physicalId: ALIAS_ARN, attributes: { AliasArn: ALIAS_ARN } });
    expect(input('CreateAliasCommand')).toEqual({
      FunctionName: 'f1',
      Name: 'live',
      FunctionVersion: '3',
      Description: 'd',
      RoutingConfig: { AdditionalVersionWeights: { '2': 0.25 } },
    });
    expect(input('PutProvisionedConcurrencyConfigCommand')).toEqual({
      FunctionName: 'f1',
      Qualifier: 'live',
      ProvisionedConcurrentExecutions: 1,
    });
  });

  it('deletes the alias it just created when its provisioned concurrency fails, and throws the original error', async () => {
    responses['GetProvisionedConcurrencyConfigCommand'] = { Status: 'FAILED', StatusReason: 'no capacity' };
    const error = await failure(
      aliasProvider().create('A', ALIAS_TYPE, { ...ALIAS, ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: 1 } })
    );
    expect(error.message).toMatch(/Failed to create A: .*no capacity/);
    expect(input('DeleteAliasCommand')).toEqual({ FunctionName: 'f1', Name: 'live' });
  });

  it('deletes nothing when CreateAlias itself fails', async () => {
    responses['CreateAliasCommand'] = awsError('ResourceConflictException', 'Alias already exists');
    await failure(aliasProvider().create('A', ALIAS_TYPE, ALIAS));
    expect(commands()).toEqual(['CreateAliasCommand']);
  });

  it('moves the alias with UpdateAlias, keeps a removed Description, clears a removed RoutingConfig', async () => {
    await aliasProvider().update(
      'A',
      ALIAS_ARN,
      ALIAS_TYPE,
      { ...ALIAS, FunctionVersion: '4' },
      { ...ALIAS, Description: 'd', RoutingConfig: { AdditionalVersionWeights: [{ FunctionVersion: '2', FunctionWeight: 0.5 }] } }
    );
    expect(input('UpdateAliasCommand')).toEqual({
      FunctionName: FN,
      Name: 'live',
      FunctionVersion: '4',
      RoutingConfig: { AdditionalVersionWeights: {} },
    });
  });

  it('puts changed provisioned concurrency and deletes a removed one', async () => {
    await aliasProvider().update(
      'A',
      ALIAS_ARN,
      ALIAS_TYPE,
      { ...ALIAS, ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: 3 } },
      { ...ALIAS, ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: 1 } }
    );
    expect(input('PutProvisionedConcurrencyConfigCommand')).toEqual({
      FunctionName: FN,
      Qualifier: 'live',
      ProvisionedConcurrentExecutions: 3,
    });
    send.mockClear();
    await aliasProvider().update('A', ALIAS_ARN, ALIAS_TYPE, ALIAS, {
      ...ALIAS,
      ProvisionedConcurrencyConfig: { ProvisionedConcurrentExecutions: 1 },
    });
    expect(input('DeleteProvisionedConcurrencyConfigCommand')).toEqual({ FunctionName: FN, Qualifier: 'live' });
    expect(commands()).not.toContain('PutProvisionedConcurrencyConfigCommand');
  });

  it('lets CodeDeploy own a FunctionVersion change under --update-policy, as the Cloud Control route does', async () => {
    shift.mockResolvedValue('shifted');
    const updatePolicy = { CodeDeployLambdaAliasUpdate: { ApplicationName: 'app', DeploymentGroupName: 'dg' } };
    await aliasProvider().update('A', ALIAS_ARN, ALIAS_TYPE, { ...ALIAS, FunctionVersion: '4' }, ALIAS, { updatePolicy });
    expect(shift).toHaveBeenCalledTimes(1);
    const [host, shiftInput] = shift.mock.calls[0]!;
    expect(shiftInput).toMatchObject({
      logicalId: 'A',
      physicalId: ALIAS_ARN,
      resourceType: ALIAS_TYPE,
      properties: { FunctionVersion: '4' },
      previousProperties: { FunctionVersion: '3' },
      context: { updatePolicy },
    });
    expect((host as { startedAliasDeployments: unknown }).startedAliasDeployments).toBeInstanceOf(Map);
    expect(input('UpdateAliasCommand')).toEqual({ FunctionName: FN, Name: 'live' });
  });

  it('deletes the alias addressed from its ARN; gone is deleted', async () => {
    await aliasProvider().delete('A', ALIAS_ARN, ALIAS_TYPE);
    expect(input('DeleteAliasCommand')).toEqual({ FunctionName: FN, Name: 'live' });
    responses['DeleteAliasCommand'] = awsError('ResourceNotFoundException', 'gone');
    await aliasProvider().delete('A', ALIAS_ARN, ALIAS_TYPE);
    responses['DeleteAliasCommand'] = awsError('ServiceException', 'boom');
    expect(isMarkedNotGone(await failure(aliasProvider().delete('A', ALIAS_ARN, ALIAS_TYPE)))).toBe(true);
  });

  it('reads the alias back in the CloudFormation shape', async () => {
    responses['GetAliasCommand'] = {
      AliasArn: ALIAS_ARN,
      Name: 'live',
      FunctionVersion: '3',
      Description: '',
      RoutingConfig: { AdditionalVersionWeights: { '2': 0.25 } },
    };
    responses['GetProvisionedConcurrencyConfigCommand'] = awsError('ProvisionedConcurrencyConfigNotFoundException', 'none');
    expect(await aliasProvider().readCurrentState(ALIAS_ARN, 'A', ALIAS_TYPE, ALIAS)).toEqual({
      ...ALIAS,
      RoutingConfig: { AdditionalVersionWeights: [{ FunctionVersion: '2', FunctionWeight: 0.25 }] },
    });
    expect(
      await aliasProvider().readCurrentState(ALIAS_ARN, 'A', ALIAS_TYPE, { ...ALIAS, Description: '' })
    ).toMatchObject({ Description: '' });
    responses['GetAliasCommand'] = awsError('ResourceNotFoundException', 'gone');
    expect(await aliasProvider().readCurrentState(ALIAS_ARN, 'A', ALIAS_TYPE, ALIAS)).toBe(RESOURCE_NOT_FOUND);
  });

  it('imports an alias by its ARN or by the template FunctionName and Name', async () => {
    const base = { logicalId: 'A', resourceType: ALIAS_TYPE, stackName: 's', region: 'us-east-1', properties: ALIAS };
    expect(await aliasProvider().import(base)).toEqual({ physicalId: ALIAS_ARN, attributes: { AliasArn: ALIAS_ARN } });
    expect(input('GetAliasCommand')).toEqual({ FunctionName: 'f1', Name: 'live' });
    send.mockClear();
    await aliasProvider().import({ ...base, knownPhysicalId: ALIAS_ARN });
    expect(input('GetAliasCommand')).toEqual({ FunctionName: FN, Name: 'live' });
    expect(await aliasProvider().import({ ...base, knownPhysicalId: 'live' })).toBeNull();
  });

  it('reads absence by the alias ARN in the stack region only', async () => {
    expect(await aliasProvider().readResourceAbsence(ALIAS_ARN, ALIAS_TYPE, { expectedRegion: 'us-east-1' })).toBe(false);
    expect(await aliasProvider().readResourceAbsence(ALIAS_ARN, ALIAS_TYPE, { expectedRegion: 'eu-west-1' })).toBeUndefined();
    responses['GetAliasCommand'] = awsError('ResourceNotFoundException', 'gone');
    expect(await aliasProvider().readResourceAbsence(ALIAS_ARN, ALIAS_TYPE, { expectedRegion: 'us-east-1' })).toBe(true);
  });
});

describe('cdkd export identifies both types when the emulator registry has no primaryIdentifier (#8357)', () => {
  it.each([
    [VERSION_TYPE, 'FunctionArn'],
    [ALIAS_TYPE, 'AliasArn'],
  ])('%s -> %s', async (type, field) => {
    const { fetchPrimaryIdentifier } = await import('../../../src/cli/commands/export.js');
    // AWS Emulator 1.0.1237 answers DescribeType for both with a schema that
    // lists only the read-only properties, and no primaryIdentifier.
    const registry = {
      async send() {
        return { Schema: JSON.stringify({ typeName: type, properties: { [field]: { type: 'string' } } }) };
      },
    };
    expect(await fetchPrimaryIdentifier(type, registry as never)).toEqual({
      fields: [field],
      importSupport: 'unknown',
    });
  });
});
