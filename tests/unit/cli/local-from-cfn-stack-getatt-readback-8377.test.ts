/**
 * go-to-k/cdkd#8377: cdkd's own `local invoke` and `local start-api` fill a
 * `--from-cfn-stack` env value static substitution cannot resolve (an
 * `Fn::GetAtt`: `ListStackResources` returns no attributes) from the deployed
 * function's own `Environment.Variables`, as cdk-local's copies of the two
 * commands do. A filled value the template says may be a secret stays off the
 * `docker run` argv; every filled value is plaintext, never re-scanned for a
 * `{{resolve:...}}` token.
 *
 * The provider is a fake standing for `--from-cfn-stack` (its readback is
 * `resolveDeployedFunctionEnv`); the substitution, the env resolver and
 * cdk-local's helpers run unmocked. Which identity the real provider reads as
 * is fenced in tests/unit/local/local-role-arn-from-cfn-stack.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({
  smSend: vi.fn(),
  ssmSend: vi.fn(),
  destroy: vi.fn(),
  profiles: [] as Array<string | undefined>,
  workloads: [] as unknown[],
}));

vi.mock('cdk-local/internal', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  takeAwsEmulatorStateSourceHint: () => undefined,
}));
vi.mock('../../../src/local/dynamic-reference.js', async () =>
  (await import('../_caller-resolver-double.js')).callerResolverModule(h)
);
// An intrinsic env asks STS for `${AWS::AccountId}`.
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: async () => ({ Account: '111111111111' }),
    destroy: () => undefined,
  })),
  GetCallerIdentityCommand: vi.fn((input: unknown) => ({ input })),
}));
const stateSource = vi.hoisted(() => ({ createLocalStateProvider: vi.fn() }));
vi.mock('../../../src/cli/commands/local-state-source.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createLocalStateProvider: stateSource.createLocalStateProvider,
}));

import { resolveInvokeTemplateEnv } from '../../../src/cli/commands/local-invoke/command.js';
import {
  buildContainerSpec,
  loadStateForRoutedStacks,
} from '../../../src/cli/commands/local-start-api.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { DiscoveredRoute } from '../../../src/local/route-discovery.js';

const TABLE_ARN = 'arn:aws:dynamodb:us-east-1:111111111111:table/S-Table-8377';
const SECRET = 'deployed-secret-8377';
const FN_PHYSICAL_ID = 'S-Fn-8377';

/** The template env: a Ref (static), a GetAtt (read back), a literal. */
const ENV: Record<string, unknown> = {
  TABLE_NAME: { Ref: 'Table' },
  TABLE_ARN: { 'Fn::GetAtt': ['Table', 'Arn'] },
  GREETING: 'hi',
};

function stack(env: Record<string, unknown> = ENV): StackInfo {
  return {
    stackName: 'S',
    displayName: 'S',
    artifactId: 'S',
    region: 'us-east-1',
    dependencyNames: [],
    template: {
      Resources: {
        Table: { Type: 'AWS::DynamoDB::Table', Properties: {} },
        Key: { Type: 'AWS::IAM::AccessKey', Properties: {} },
        Fn: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            Runtime: 'nodejs20.x',
            Handler: 'index.handler',
            Code: { ZipFile: 'exports.handler = async () => ({});' },
            Environment: { Variables: env },
          },
          Metadata: { 'aws:cdk:path': 'S/Fn/Resource' },
        },
      },
    },
  } as unknown as StackInfo;
}

/** What `ListStackResources` gives: physical IDs, no attributes. */
const RESOURCES = {
  Table: { physicalId: 'S-Table-8377', resourceType: 'AWS::DynamoDB::Table', properties: {} },
  Key: { physicalId: 'AKIA8377', resourceType: 'AWS::IAM::AccessKey', properties: {} },
  Fn: { physicalId: FN_PHYSICAL_ID, resourceType: 'AWS::Lambda::Function', properties: {} },
};

/**
 * A `--from-cfn-stack` provider whose deployed function env is `deployed`;
 * `readback: false` stands for one without the readback (`--from-state`).
 */
function provider(deployed: Record<string, string> | undefined, readback = true) {
  const resolveDeployedFunctionEnv = vi.fn(async () => deployed);
  return {
    label: '--from-cfn-stack',
    load: vi.fn(async () => ({ region: 'us-east-1', outputs: {}, resources: RESOURCES })),
    buildCrossStackResolver: vi.fn(async () => undefined),
    dispose: vi.fn(),
    ...(readback && { resolveDeployedFunctionEnv }),
  };
}

let workDir: string;
beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'cdkd-8377-'));
  h.ssmSend.mockReset();
  h.smSend.mockReset();
});
afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
  stateSource.createLocalStateProvider.mockReset();
});

describe('local invoke --from-cfn-stack (#8377)', () => {
  const invoke = (env?: Record<string, unknown>) => {
    const s = stack(env);
    return resolveInvokeTemplateEnv(
      { logicalId: 'Fn', resource: s.template.Resources!['Fn'], stack: s } as never,
      { fromState: false, fromCfnStack: true, statePrefix: 'cdkd' } as never
    );
  };

  it('fills an Fn::GetAtt env value from the deployed function, inline on the argv', async () => {
    const p = provider({ TABLE_NAME: 'S-Table-8377', TABLE_ARN: TABLE_ARN, GREETING: 'hi' });
    stateSource.createLocalStateProvider.mockReturnValue(p);
    const out = await invoke();
    expect(out.env).toEqual({ TABLE_NAME: 'S-Table-8377', TABLE_ARN: TABLE_ARN, GREETING: 'hi' });
    // The function's own physical ID, from the state record.
    expect(p.resolveDeployedFunctionEnv).toHaveBeenCalledExactlyOnceWith(FN_PHYSICAL_ID);
    // An ARN is configuration: not a sensitive key.
    expect([...out.sensitiveEnvKeys]).toEqual([]);
  });

  it('a filled value that may be a secret is kept off the docker argv', async () => {
    stateSource.createLocalStateProvider.mockReturnValue(provider({ KEY_SECRET: SECRET }));
    const out = await invoke({ KEY_SECRET: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] } });
    expect(out.env).toEqual({ KEY_SECRET: SECRET });
    expect([...out.sensitiveEnvKeys]).toEqual(['KEY_SECRET']);
  });

  it('a filled value is plaintext: never re-scanned for a {{resolve:...}} token', async () => {
    stateSource.createLocalStateProvider.mockReturnValue(
      provider({ TABLE_ARN: '{{resolve:ssm:/not/a/reference}}' })
    );
    const out = await invoke({ TABLE_ARN: { 'Fn::GetAtt': ['Table', 'Arn'] } });
    expect(out.env).toEqual({ TABLE_ARN: '{{resolve:ssm:/not/a/reference}}' });
    expect(h.ssmSend).not.toHaveBeenCalled();
  });

  it('a key the deployed env does not carry is still dropped', async () => {
    stateSource.createLocalStateProvider.mockReturnValue(provider({ OTHER: 'x' }));
    expect((await invoke()).env).toEqual({ TABLE_NAME: 'S-Table-8377', GREETING: 'hi' });
  });

  it('a failed readback (undefined) drops the key', async () => {
    stateSource.createLocalStateProvider.mockReturnValue(provider(undefined));
    expect((await invoke()).env).toEqual({ TABLE_NAME: 'S-Table-8377', GREETING: 'hi' });
  });

  it('no read when static substitution resolved every key', async () => {
    const p = provider({});
    stateSource.createLocalStateProvider.mockReturnValue(p);
    await invoke({ TABLE_NAME: { Ref: 'Table' } });
    expect(p.resolveDeployedFunctionEnv).not.toHaveBeenCalled();
  });

  it('control: a provider without the readback still drops the GetAtt', async () => {
    stateSource.createLocalStateProvider.mockReturnValue(provider({ TABLE_ARN: TABLE_ARN }, false));
    expect((await invoke()).env).toEqual({ TABLE_NAME: 'S-Table-8377', GREETING: 'hi' });
  });
});

describe('local start-api --from-cfn-stack (#8377)', () => {
  const route = { lambdaLogicalId: 'Fn', apiStackName: 'S' } as unknown as DiscoveredRoute;
  const spec = async (env?: Record<string, unknown>) => {
    const bundles = await loadStateForRoutedStacks([stack(env)], [route], [], {
      fromState: false,
      fromCfnStack: true,
    } as never);
    const built = await buildContainerSpec({
      logicalId: 'Fn',
      stacks: [stack(env)],
      overrides: undefined,
      assumeRole: undefined,
      containerHost: '127.0.0.1',
      stsRegion: undefined,
      inlineTmpDirs: new Set([workDir]),
      layerTmpDirs: new Set(),
      stateByStack: bundles,
      skipPull: true,
    });
    return { bundles, built };
  };

  it('the bundle carries the deployed env, and the container spec fills the GetAtt inline', async () => {
    const p = provider({ TABLE_ARN: TABLE_ARN });
    stateSource.createLocalStateProvider.mockReturnValue(p);
    const { bundles, built } = await spec();
    expect(p.resolveDeployedFunctionEnv).toHaveBeenCalledExactlyOnceWith(FN_PHYSICAL_ID);
    expect(bundles.get('S')?.deployedEnvByLambda?.get('Fn')).toEqual({ TABLE_ARN: TABLE_ARN });
    expect(built.env['TABLE_ARN']).toBe(TABLE_ARN);
    expect(built.env['TABLE_NAME']).toBe('S-Table-8377');
    expect(built.sensitiveEnvKeys).toBeUndefined();
  });

  it('a filled value that may be a secret is kept off the docker argv', async () => {
    stateSource.createLocalStateProvider.mockReturnValue(provider({ KEY_SECRET: SECRET }));
    const { built } = await spec({ KEY_SECRET: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] } });
    expect(built.env['KEY_SECRET']).toBe(SECRET);
    expect([...(built.sensitiveEnvKeys ?? [])]).toEqual(['KEY_SECRET']);
  });

  it('a filled value is plaintext: never re-scanned for a {{resolve:...}} token', async () => {
    stateSource.createLocalStateProvider.mockReturnValue(
      provider({ TABLE_ARN: '{{resolve:ssm:/not/a/reference}}' })
    );
    const { built } = await spec({ TABLE_ARN: { 'Fn::GetAtt': ['Table', 'Arn'] } });
    expect(built.env['TABLE_ARN']).toBe('{{resolve:ssm:/not/a/reference}}');
    expect(h.ssmSend).not.toHaveBeenCalled();
  });

  it('a key the deployed env does not carry is still dropped', async () => {
    stateSource.createLocalStateProvider.mockReturnValue(provider({ OTHER: 'x' }));
    const { built } = await spec();
    expect(built.env).not.toHaveProperty('TABLE_ARN');
    expect(built.env).not.toHaveProperty('OTHER');
  });

  it('a literal-only env reads no deployed env', async () => {
    const p = provider({});
    stateSource.createLocalStateProvider.mockReturnValue(p);
    await spec({ GREETING: 'hi' });
    expect(p.resolveDeployedFunctionEnv).not.toHaveBeenCalled();
  });

  it('control: a provider without the readback still drops the GetAtt', async () => {
    stateSource.createLocalStateProvider.mockReturnValue(provider({ TABLE_ARN: TABLE_ARN }, false));
    const { bundles, built } = await spec();
    expect(bundles.get('S')?.deployedEnvByLambda).toBeUndefined();
    expect(built.env).not.toHaveProperty('TABLE_ARN');
  });
});
