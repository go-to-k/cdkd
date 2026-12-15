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
