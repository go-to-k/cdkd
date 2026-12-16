/**
 * go-to-k/cdkd#8382: a bare `--assume-role` under `--from-cfn-stack` falls
 * back to the deployed resource's own role when neither the template nor the
 * state record carries an ARN (a CloudFormation listing names the role but
 * carries no `Arn` attribute), as cdk-local does:
 *
 *   - `local invoke-agentcore`: `resolveAgentCoreRuntimeRoleArn`
 *     (`GetAgentRuntime`), read by `primeDeployedRuntimeRoleArn` at container
 *     boot, before the synchronous `resolveAssumeRoleArn` is asked;
 *   - `local invoke`: `resolveLambdaExecutionRoleArn`
 *     (`GetFunctionConfiguration.Role`), read while the provider is alive.
 *
 * Both are `--from-cfn-stack` reads, made by cdk-local's provider as the
 * caller (fenced in tests/unit/local/local-role-arn-from-cfn-stack.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('cdk-local/internal', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  takeAwsEmulatorStateSourceHint: () => undefined,
}));
const stateSource = vi.hoisted(() => ({ createLocalStateProvider: vi.fn() }));
vi.mock('../../../src/cli/commands/local-state-source.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createLocalStateProvider: stateSource.createLocalStateProvider,
}));
// `bootAgentCoreContainer` stops at its first step after the prime.
const image = vi.hoisted(() => ({ resolveFromS3BucketIntrinsic: vi.fn() }));
vi.mock('../../../src/cli/commands/local-invoke-agentcore/image.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveFromS3BucketIntrinsic: image.resolveFromS3BucketIntrinsic,
}));

import {
  primeDeployedRuntimeRoleArn,
  resolveAssumeRoleArn,
} from '../../../src/cli/commands/local-invoke-agentcore/env.js';
import { bootAgentCoreContainer } from '../../../src/cli/commands/local-invoke-agentcore/container.js';
import { resolveInvokeTemplateEnv } from '../../../src/cli/commands/local-invoke/command.js';
import { resolveBareAssumeRoleFromState } from '../../../src/cli/commands/local-invoke/execution-role.js';
import { getLogger } from '../../../src/utils/logger.js';
import { setActiveWorkloadAwsWiring, setAwsEmulatorServiceRouting } from 'cdk-local/internal';
import type { StackState } from '../../../src/types/state.js';

const LIVE = 'arn:aws:iam::111111111111:role/S-RuntimeRole-8382';
const LITERAL = 'arn:aws:iam::111111111111:role/literal-8382';

let warn: ReturnType<typeof vi.spyOn>;
let info: ReturnType<typeof vi.spyOn>;
const text = (spy: ReturnType<typeof vi.spyOn>): string =>
  (spy.mock.calls as unknown[][]).map((c) => String(c[0])).join('\n');
beforeEach(() => {
  warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
  info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
  vi.spyOn(getLogger(), 'debug').mockImplementation(() => undefined);
});
afterEach(() => {
  setActiveWorkloadAwsWiring(undefined);
  setAwsEmulatorServiceRouting(undefined);
  vi.restoreAllMocks();
  stateSource.createLocalStateProvider.mockReset();
  image.resolveFromS3BucketIntrinsic.mockReset();
});

/** What `ListStackResources` gives: the runtime's id, the role's NAME, no `Arn`. */
const AGENT_STATE = {
  region: 'us-east-1',
  outputs: {},
  resources: {
    Runtime: { physicalId: 'rt-8382', resourceType: 'AWS::BedrockAgentCore::Runtime', properties: {} },
    RuntimeRole: { physicalId: 'S-RuntimeRole-8382', resourceType: 'AWS::IAM::Role', properties: {} },
  },
};

describe('local invoke-agentcore bare --assume-role (#8382)', () => {
  const resolved = () => ({ logicalId: 'Runtime', roleArn: undefined }) as never;
  const options = { assumeRole: true } as never;

  it("falls back to the deployed runtime's role", async () => {
    const r = resolved();
    const provider = { resolveAgentCoreRuntimeRoleArn: vi.fn(async () => LIVE) };
    await primeDeployedRuntimeRoleArn(options, r, AGENT_STATE as never, provider);
    expect(provider.resolveAgentCoreRuntimeRoleArn).toHaveBeenCalledExactlyOnceWith('rt-8382');
    expect(resolveAssumeRoleArn(options, r, AGENT_STATE as never)).toBe(LIVE);
    expect(text(info)).toContain('GetAgentRuntime');
    expect(text(warn)).toBe('');
  });

  it('control: a provider without the read still falls back to shell credentials', async () => {
    const r = resolved();
    await primeDeployedRuntimeRoleArn(options, r, AGENT_STATE as never, {});
    expect(resolveAssumeRoleArn(options, r, AGENT_STATE as never)).toBeUndefined();
    expect(text(warn)).toContain("Falling back to the developer's shell credentials");
  });

  it('a literal template RoleArn needs no read', async () => {
    const r = { logicalId: 'Runtime', roleArn: LITERAL } as never;
    const provider = { resolveAgentCoreRuntimeRoleArn: vi.fn(async () => LIVE) };
    await primeDeployedRuntimeRoleArn(options, r, AGENT_STATE as never, provider);
    expect(provider.resolveAgentCoreRuntimeRoleArn).not.toHaveBeenCalled();
    expect(resolveAssumeRoleArn(options, r, AGENT_STATE as never)).toBe(LITERAL);
  });

  it('an explicit --assume-role <arn> or no flag needs no read', async () => {
    const provider = { resolveAgentCoreRuntimeRoleArn: vi.fn(async () => LIVE) };
    await primeDeployedRuntimeRoleArn({ assumeRole: LITERAL } as never, resolved(), AGENT_STATE as never, provider);
    await primeDeployedRuntimeRoleArn({} as never, resolved(), AGENT_STATE as never, provider);
    expect(provider.resolveAgentCoreRuntimeRoleArn).not.toHaveBeenCalled();
  });

  it('a value that is not an IAM role ARN is ignored with a warning', async () => {
    const r = resolved();
    const provider = { resolveAgentCoreRuntimeRoleArn: vi.fn(async () => 'not-an-arn') };
    await primeDeployedRuntimeRoleArn(options, r, AGENT_STATE as never, provider);
    expect(resolveAssumeRoleArn(options, r, AGENT_STATE as never)).toBeUndefined();
    expect(text(warn)).toContain('not a well-formed IAM role ARN');
  });

  it('bootAgentCoreContainer reads the role before anything asks for it', async () => {
    const r = resolved();
    const provider = { resolveAgentCoreRuntimeRoleArn: vi.fn(async () => LIVE) };
    image.resolveFromS3BucketIntrinsic.mockRejectedValue(new Error('stop-8382'));
    await expect(
      bootAgentCoreContainer({
        resolved: r,
        options,
        loadedState: AGENT_STATE as never,
        stateProvider: provider as never,
      } as never)
    ).rejects.toThrow('stop-8382');
    expect(provider.resolveAgentCoreRuntimeRoleArn).toHaveBeenCalledExactlyOnceWith('rt-8382');
    expect(resolveAssumeRoleArn(options, r, AGENT_STATE as never)).toBe(LIVE);
  });
});

describe('local invoke bare --assume-role (#8382)', () => {
  const FN_STATE = {
    region: 'us-east-1',
    outputs: {},
    resources: {
      Fn: { physicalId: 'S-Fn-8382', resourceType: 'AWS::Lambda::Function', properties: {} },
    },
  };
  const stack = {
    stackName: 'S',
    displayName: 'S',
    region: 'us-east-1',
    template: { Resources: {} },
  };
  const invoke = (assumeRole: unknown) =>
    resolveInvokeTemplateEnv(
      {
        logicalId: 'Fn',
        resource: { Type: 'AWS::Lambda::Function', Properties: {} },
        stack,
      } as never,
      { fromState: false, fromCfnStack: true, statePrefix: 'cdkd', assumeRole } as never
    );
  const provider = (arn: string | undefined) => ({
    label: '--from-cfn-stack',
    load: vi.fn(async () => FN_STATE),
    buildCrossStackResolver: vi.fn(async () => undefined),
    dispose: vi.fn(),
    resolveLambdaExecutionRoleArn: vi.fn(async () => arn),
  });

  it("reads the deployed function's role for a bare --assume-role, and it is used", async () => {
    const p = provider(LIVE);
    stateSource.createLocalStateProvider.mockReturnValue(p);
    const out = await invoke(true);
    expect(p.resolveLambdaExecutionRoleArn).toHaveBeenCalledExactlyOnceWith('S-Fn-8382');
    expect(out.deployedRoleArn).toBe(LIVE);
    expect(resolveBareAssumeRoleFromState(out.stateForRoleHint!, 'Fn', out.deployedRoleArn)).toBe(
      LIVE
    );
    expect(text(info)).toContain('GetFunctionConfiguration');
  });

  it('a record that names the role ARN needs no read', async () => {
    const p = provider(LIVE);
    p.load.mockResolvedValue({
      ...FN_STATE,
      resources: {
        Fn: { ...FN_STATE.resources.Fn, properties: { Role: LITERAL } },
      },
    } as never);
    stateSource.createLocalStateProvider.mockReturnValue(p);
    expect((await invoke(true)).deployedRoleArn).toBeUndefined();
    expect(p.resolveLambdaExecutionRoleArn).not.toHaveBeenCalled();
  });

  it('a read value that is not an IAM role ARN is ignored with a warning', async () => {
    stateSource.createLocalStateProvider.mockReturnValue(provider('arn:aws:s3:::not-a-role'));
    expect((await invoke(true)).deployedRoleArn).toBeUndefined();
    expect(text(warn)).toContain('not a well-formed IAM role ARN');
  });

  it('no read without a bare --assume-role', async () => {
    const p = provider(LIVE);
    stateSource.createLocalStateProvider.mockReturnValue(p);
    expect((await invoke(undefined)).deployedRoleArn).toBeUndefined();
    expect(p.resolveLambdaExecutionRoleArn).not.toHaveBeenCalled();
  });

  it('a record that names the ARN wins, with no read', () => {
    const state = {
      resources: {
        Fn: {
          physicalId: 'fn',
          resourceType: 'AWS::Lambda::Function',
          properties: { Role: LITERAL },
        },
      },
    } as unknown as StackState;
    expect(resolveBareAssumeRoleFromState(state, 'Fn', LIVE)).toBe(LITERAL);
  });

  it('control: no deployed role still warns and falls back', () => {
    expect(
      resolveBareAssumeRoleFromState(FN_STATE as unknown as StackState, 'Fn', undefined)
    ).toBeUndefined();
    expect(text(warn)).toContain("Falling back to the developer's shell credentials");
  });
});

/** AWS Emulator mixed mode with `realServices` excepted (as local-assume-role-mixed-mode.test.ts). */
function mixedWiring(realServices: string[]): Parameters<typeof setActiveWorkloadAwsWiring>[0] {
  const url = 'https://127.0.0.1:9297';
  setAwsEmulatorServiceRouting({
    realServices,
    override: { endpoint: url },
    envOverrides: undefined,
  } as unknown as Parameters<typeof setAwsEmulatorServiceRouting>[0]);
  return {
    mode: 'forward',
    env: { AWS_ENDPOINT_URL: 'https://127.0.0.1:47297' },
    scrubEnvKeys: [],
    mounts: [],
    loopbackPorts: [9297, 47297],
    probeHealth: true,
    mixed: {
      realServices,
      emulatorEndpoint: { url, hostname: '127.0.0.1', port: 9297, loopback: true },
      resignPort: 47297,
      resignEndpoint: 'https://127.0.0.1:47297',
      emulatorCredentials: { accessKeyId: 'emulator-key', secretAccessKey: 'emulator-secret' },
      region: 'us-east-1',
      resignConfigHostPath: '/tmp/cdkd-unit-resign/resign.json',
      emulatorClientOverride: {
        endpoint: url,
        credentials: { accessKeyId: 'emulator-key', secretAccessKey: 'emulator-secret' },
      },
    },
    dispose: () => {},
  } as unknown as Parameters<typeof setActiveWorkloadAwsWiring>[0];
}

/**
 * In mixed mode the role is assumed in REAL AWS, but the provider may be the
 * emulator's alone (cdk-local hands it back when only another workload has an
 * exception), so a role it reads may be an emulator ARN. No provenance check
 * exists, so no read is made, whichever services are excepted.
 */
describe.each([
  ['IAM on the emulator side', ['DYNAMODB']],
  ['IAM excepted under Parameters', ['DYNAMODB', 'IAM']],
])('AWS Emulator mixed mode, %s: no deployed role is read (#8382)', (_name, services) => {
  const EMULATOR_ARN = 'arn:aws:iam::000000000000:role/S-RuntimeRole-emu';
  beforeEach(() => {
    setActiveWorkloadAwsWiring(mixedWiring(services));
  });

  it('local invoke-agentcore', async () => {
    const r = { logicalId: 'Runtime', roleArn: undefined } as never;
    const provider = { resolveAgentCoreRuntimeRoleArn: vi.fn(async () => EMULATOR_ARN) };
    await primeDeployedRuntimeRoleArn({ assumeRole: true } as never, r, AGENT_STATE as never, provider);
    expect(provider.resolveAgentCoreRuntimeRoleArn).not.toHaveBeenCalled();
    expect(resolveAssumeRoleArn({ assumeRole: true } as never, r, AGENT_STATE as never)).toBeUndefined();
    expect(text(warn)).toContain('mixed mode');
    expect(text(warn)).toContain("Falling back to the developer's shell credentials");
  });

  it('local invoke', async () => {
    const resolveLambdaExecutionRoleArn = vi.fn(async () => EMULATOR_ARN);
    stateSource.createLocalStateProvider.mockReturnValue({
      label: '--from-cfn-stack',
      load: vi.fn(async () => ({
        region: 'us-east-1',
        outputs: {},
        resources: {
          Fn: { physicalId: 'S-Fn-emu', resourceType: 'AWS::Lambda::Function', properties: {} },
        },
      })),
      buildCrossStackResolver: vi.fn(async () => undefined),
      dispose: vi.fn(),
      resolveLambdaExecutionRoleArn,
    });
    const out = await resolveInvokeTemplateEnv(
      {
        logicalId: 'Fn',
        resource: { Type: 'AWS::Lambda::Function', Properties: {} },
        stack: { stackName: 'S', displayName: 'S', region: 'us-east-1', template: { Resources: {} } },
      } as never,
      { fromState: false, fromCfnStack: true, statePrefix: 'cdkd', assumeRole: true } as never
    );
    expect(resolveLambdaExecutionRoleArn).not.toHaveBeenCalled();
    expect(out.deployedRoleArn).toBeUndefined();
    expect(resolveBareAssumeRoleFromState(out.stateForRoleHint!, 'Fn', out.deployedRoleArn)).toBeUndefined();
    expect(text(warn)).toContain('mixed mode');
  });
});

describe("the state record's provenance reaches the role lookups (#8382)", () => {
  const record = {
    region: 'us-east-1',
    outputs: {},
    resources: {
      Fn: { physicalId: 'S-Fn', resourceType: 'AWS::Lambda::Function', properties: {} },
    },
    realSideLogicalIds: ['Fn'],
  };
  const provider = () => ({
    label: '--from-cfn-stack',
    load: vi.fn(async () => record),
    buildCrossStackResolver: vi.fn(async () => undefined),
    dispose: vi.fn(),
  });

  it('local invoke: the state the role is read from carries it', async () => {
    stateSource.createLocalStateProvider.mockReturnValue(provider());
    const out = await resolveInvokeTemplateEnv(
      {
        logicalId: 'Fn',
        resource: { Type: 'AWS::Lambda::Function', Properties: {} },
        stack: { stackName: 'S', displayName: 'S', region: 'us-east-1', template: { Resources: {} } },
      } as never,
      { fromState: false, fromCfnStack: true, statePrefix: 'cdkd', assumeRole: true } as never
    );
    expect(out.stateForRoleHint?.realSideLogicalIds).toEqual(['Fn']);
  });

  it('local start-api: the stack bundle carries it', async () => {
    stateSource.createLocalStateProvider.mockReturnValue(provider());
    const { loadStateForRoutedStacks } = await import(
      '../../../src/cli/commands/local-start-api/state.js'
    );
    const stack = {
      stackName: 'S',
      displayName: 'S',
      region: 'us-east-1',
      template: { Resources: { Fn: { Type: 'AWS::Lambda::Function', Properties: {} } } },
    };
    const bundles = await loadStateForRoutedStacks(
      [stack as never],
      [{ lambdaLogicalId: 'Fn', apiStackName: 'S' } as never],
      [],
      { fromState: false, fromCfnStack: true } as never
    );
    expect(bundles.get('S')?.state.realSideLogicalIds).toEqual(['Fn']);
  });
});

/**
 * go-to-k/cdkd#8382 with go-to-k/cdkd#8374: under `--from-state` in mixed mode,
 * cdk-local merges cdkd's real and emulator copies and marks which records came
 * from real AWS (`realSideLogicalIds`). With IAM excepted, the bare flag reads
 * the REAL role again, and never the emulator copy's.
 */
describe('AWS Emulator mixed mode, IAM excepted, merged --from-state records (#8382, #8374)', () => {
  const REAL_ARN = 'arn:aws:iam::111111111111:role/S-FnRole-real';
  const EMU_ARN = 'arn:aws:iam::000000000000:role/S-FnRole-emu';
  const side = (arn: string, physical: string) => ({
    label: '--from-state',
    load: vi.fn(async () => ({
      region: 'us-east-1',
      outputs: {},
      resources: {
        Fn: {
          physicalId: physical,
          resourceType: 'AWS::Lambda::Function',
          properties: { Role: { 'Fn::GetAtt': ['FnRole', 'Arn'] } },
        },
        FnRole: {
          physicalId: physical + '-role',
          resourceType: 'AWS::IAM::Role',
          properties: {},
          attributes: { Arn: arn },
        },
      },
    })),
    buildCrossStackResolver: vi.fn(async () => undefined),
    dispose: vi.fn(),
  });

  it('the bare --assume-role resolves the real role off the real record', async () => {
    setActiveWorkloadAwsWiring(mixedWiring(['DYNAMODB', 'IAM']));
    const { createMixedModeStateProvider } = await import('cdk-local/internal');
    stateSource.createLocalStateProvider.mockReturnValue(
      createMixedModeStateProvider({
        real: side(REAL_ARN, 'S-Fn-real') as never,
        emulator: side(EMU_ARN, 'S-Fn-emu') as never,
        realServices: ['DYNAMODB', 'IAM'],
      })
    );
    const out = await resolveInvokeTemplateEnv(
      {
        logicalId: 'Fn',
        resource: { Type: 'AWS::Lambda::Function', Properties: {} },
        stack: { stackName: 'S', displayName: 'S', region: 'us-east-1', template: { Resources: {} } },
      } as never,
      { fromState: true, statePrefix: 'cdkd', assumeRole: true } as never
    );
    expect(out.stateForRoleHint?.realSideLogicalIds).toContain('FnRole');
    expect(resolveBareAssumeRoleFromState(out.stateForRoleHint!, 'Fn', out.deployedRoleArn)).toBe(
      REAL_ARN
    );
    expect(text(warn)).not.toContain('mixed mode');
  });
});

/**
 * Only a record of the expected type hands its physical id to a readback: the
 * provider names that id in its warning on a failed lookup, and a Lambda
 * function's or an AgentCore runtime's id holds no secret.
 */
describe('the readbacks read only records of their own type (#8377, #8382)', () => {
  it('local invoke-agentcore: a runtime record of another type is not read', async () => {
    const provider = { resolveAgentCoreRuntimeRoleArn: vi.fn(async () => LIVE) };
    const state = {
      ...AGENT_STATE,
      resources: {
        ...AGENT_STATE.resources,
        Runtime: { physicalId: 'rt-8382', resourceType: 'Custom::Runtime', properties: {} },
      },
    };
    await primeDeployedRuntimeRoleArn(
      { assumeRole: true } as never,
      { logicalId: 'Runtime', roleArn: undefined } as never,
      state as never,
      provider
    );
    expect(provider.resolveAgentCoreRuntimeRoleArn).not.toHaveBeenCalled();
  });

  it('local invoke: a function record of another type reads neither the role nor the env', async () => {
    const resolveLambdaExecutionRoleArn = vi.fn(async () => LIVE);
    const resolveDeployedFunctionEnv = vi.fn(async () => ({ X: 'y' }));
    stateSource.createLocalStateProvider.mockReturnValue({
      label: '--from-cfn-stack',
      load: vi.fn(async () => ({
        region: 'us-east-1',
        outputs: {},
        resources: { Fn: { physicalId: 'secret-ish', resourceType: 'Custom::Fn', properties: {} } },
      })),
      buildCrossStackResolver: vi.fn(async () => undefined),
      dispose: vi.fn(),
      resolveLambdaExecutionRoleArn,
      resolveDeployedFunctionEnv,
    });
    await resolveInvokeTemplateEnv(
      {
        logicalId: 'Fn',
        resource: {
          Type: 'AWS::Lambda::Function',
          Properties: { Environment: { Variables: { X: { 'Fn::GetAtt': ['Other', 'Arn'] } } } },
        },
        stack: { stackName: 'S', displayName: 'S', region: 'us-east-1', template: { Resources: {} } },
      } as never,
      { fromState: false, fromCfnStack: true, statePrefix: 'cdkd', assumeRole: true } as never
    );
    expect(resolveLambdaExecutionRoleArn).not.toHaveBeenCalled();
    expect(resolveDeployedFunctionEnv).not.toHaveBeenCalled();
  });

  it('physicalIdOfType', async () => {
    const { physicalIdOfType } = await import('../../../src/local/deployed-env-fill.js');
    const resources = {
      Fn: { physicalId: 'fn', resourceType: 'AWS::Lambda::Function' },
      Key: { physicalId: 'key', resourceType: 'AWS::AppSync::ApiKey' },
    };
    expect(physicalIdOfType(resources, 'Fn', 'AWS::Lambda::Function')).toBe('fn');
    expect(physicalIdOfType(resources, 'Key', 'AWS::Lambda::Function')).toBeUndefined();
    expect(physicalIdOfType(resources, 'Missing', 'AWS::Lambda::Function')).toBeUndefined();
  });
});
