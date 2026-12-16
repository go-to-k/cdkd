/**
 * go-to-k/cdkd#8377: cdkd's own `local invoke` and `local start-api` fill a
 * `--from-cfn-stack` env value static substitution cannot resolve (an
 * `Fn::GetAtt`: `ListStackResources` returns no attributes) from the deployed
 * function's own `Environment.Variables`, as cdk-local's copies of the two
 * commands do. EVERY filled value stays off the `docker run` argv (nothing
 * proves a deployed value is not a secret: the template judged would be
 * today's, not the deployed one's), and every filled value is plaintext,
 * never re-scanned for a `{{resolve:...}}` token.
 *
 * The provider is a fake standing for `--from-cfn-stack` (its readback is
 * `resolveDeployedFunctionEnv`); the substitution, the env resolver and
 * cdk-local's helpers run unmocked. Which identity the real provider reads as
 * is fenced in tests/unit/local/local-role-arn-from-cfn-stack.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
// finch on macOS / Windows without the opt-in: what `finchSecretArgvRefusal`
// answers (the opt-in itself is fenced with that function).
const finch = vi.hoisted(() => ({ refuses: false }));
vi.mock('../../../src/utils/docker-cmd.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/docker-cmd.js')>();
  return {
    ...actual,
    finchSecretArgvRefusal: (names: readonly string[], subject: string) =>
      finch.refuses ? 'finch-refusal' : actual.finchSecretArgvRefusal(names, subject),
  };
});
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
import { createMixedModeStateProvider } from 'cdk-local/internal';
import { getLogger } from '../../../src/utils/logger.js';

const TABLE_ARN = 'arn:aws:dynamodb:us-east-1:111111111111:table/S-Table-8377';
const SECRET = 'deployed-secret-8377';
const FN_PHYSICAL_ID = 'S-Fn-8377';

/** The template env: a Ref (static), a GetAtt (read back), a literal. */
const ENV: Record<string, unknown> = {
  TABLE_NAME: { Ref: 'Table' },
  TABLE_ARN: { 'Fn::GetAtt': ['Table', 'Arn'] },
  GREETING: 'hi',
};

function fn(env: Record<string, unknown>, path = 'S/Fn/Resource') {
  return {
    Type: 'AWS::Lambda::Function',
    Properties: {
      Runtime: 'nodejs20.x',
      Handler: 'index.handler',
      Code: { ZipFile: 'exports.handler = async () => ({});' },
      Environment: { Variables: env },
    },
    Metadata: { 'aws:cdk:path': path },
  };
}

function stack(env: Record<string, unknown> = ENV, name = 'S'): StackInfo {
  return {
    stackName: name,
    displayName: name,
    artifactId: name,
    region: 'us-east-1',
    dependencyNames: [],
    template: {
      Resources: {
        Table: { Type: 'AWS::DynamoDB::Table', Properties: {} },
        Key: { Type: 'AWS::IAM::AccessKey', Properties: {} },
        StreamKey: { Type: 'AWS::IVS::StreamKey', Properties: {} },
        Fn: fn(env, `${name}/Fn/Resource`),
        // Not routed: its configuration is never read.
        Other: fn({ OTHER_ARN: { 'Fn::GetAtt': ['Table', 'Arn'] } }, `${name}/Other/Resource`),
      },
    },
  } as unknown as StackInfo;
}

/** What `ListStackResources` gives: physical IDs, no attributes. */
const RESOURCES = {
  Table: { physicalId: 'S-Table-8377', resourceType: 'AWS::DynamoDB::Table', properties: {} },
  Key: { physicalId: 'AKIA8377', resourceType: 'AWS::IAM::AccessKey', properties: {} },
  StreamKey: {
    physicalId: 'arn:aws:ivs:us-east-1:111111111111:stream-key/k8377',
    resourceType: 'AWS::IVS::StreamKey',
    properties: {},
  },
  Other: { physicalId: 'S-Other-8377', resourceType: 'AWS::Lambda::Function', properties: {} },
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
  finch.refuses = false;
  vi.restoreAllMocks();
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

  it('fills an Fn::GetAtt env value from the deployed function, off the argv like every fill', async () => {
    const p = provider({ TABLE_NAME: 'S-Table-8377', TABLE_ARN: TABLE_ARN, GREETING: 'hi' });
    stateSource.createLocalStateProvider.mockReturnValue(p);
    const out = await invoke();
    expect(out.env).toEqual({ TABLE_NAME: 'S-Table-8377', TABLE_ARN: TABLE_ARN, GREETING: 'hi' });
    // The function's own physical ID, from the state record.
    expect(p.resolveDeployedFunctionEnv).toHaveBeenCalledExactlyOnceWith(FN_PHYSICAL_ID);
    // Even an ARN: what the deployed key holds is not provable from today's template.
    expect([...out.sensitiveEnvKeys]).toEqual(['TABLE_ARN']);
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

  it("a credential attribute cdkd's table names (IVS StreamKey.Value) is kept off the docker argv", async () => {
    stateSource.createLocalStateProvider.mockReturnValue(provider({ STREAM_KEY: SECRET }));
    const out = await invoke({ STREAM_KEY: { 'Fn::GetAtt': ['StreamKey', 'Value'] } });
    expect(out.env).toEqual({ STREAM_KEY: SECRET });
    expect([...out.sensitiveEnvKeys]).toEqual(['STREAM_KEY']);
  });

  it('a reused key: a secret deployed under a key the template now declares harmless stays off the argv', async () => {
    // Deployed when CONFIG read the access key's secret; today's template reads a table ARN.
    stateSource.createLocalStateProvider.mockReturnValue(provider({ CONFIG: SECRET }));
    const out = await invoke({ CONFIG: { 'Fn::GetAtt': ['Table', 'Arn'] } });
    expect(out.env).toEqual({ CONFIG: SECRET });
    expect([...out.sensitiveEnvKeys]).toEqual(['CONFIG']);
  });

  it('a key an --env-vars override replaces is neither read back nor sensitive', async () => {
    const p = provider({ KEY_SECRET: SECRET });
    stateSource.createLocalStateProvider.mockReturnValue(p);
    const file = join(workDir, 'env.json');
    writeFileSync(file, JSON.stringify({ Fn: { KEY_SECRET: 'local-value' } }));
    const s = stack({ KEY_SECRET: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] } });
    const out = await resolveInvokeTemplateEnv(
      { logicalId: 'Fn', resource: s.template.Resources!['Fn'], stack: s } as never,
      { fromState: false, fromCfnStack: true, statePrefix: 'cdkd', envVars: file } as never
    );
    expect(out.env).toEqual({ KEY_SECRET: 'local-value' });
    expect([...out.sensitiveEnvKeys]).toEqual([]);
    expect(p.resolveDeployedFunctionEnv).not.toHaveBeenCalled();
  });

  it('mixed mode (current upstream limit): the emulator function env is read, and only exact physical ids are swapped', async () => {
    // DynamoDB is "real-aws" for this workload: TABLE_NAME (a Ref) takes the
    // REAL table's name, while TABLE_ARN, read back from the EMULATOR
    // function's env, keeps the emulator table's ARN, since cdk-local's merged
    // provider swaps only values equal to an excepted physical id.
    const emuArn = 'arn:aws:dynamodb:us-east-1:000000000000:table/S-Table-emu';
    const emulator = {
      label: '--from-cfn-stack',
      load: vi.fn(async () => ({
        region: 'us-east-1',
        outputs: {},
        resources: {
          Table: { physicalId: 'S-Table-emu', resourceType: 'AWS::DynamoDB::Table', properties: {} },
          Fn: { physicalId: 'S-Fn-emu', resourceType: 'AWS::Lambda::Function', properties: {} },
        },
      })),
      buildCrossStackResolver: vi.fn(async () => undefined),
      dispose: vi.fn(),
      resolveDeployedFunctionEnv: vi.fn(async () => ({ TABLE_ARN: emuArn })),
    };
    const real = {
      label: '--from-cfn-stack',
      load: vi.fn(async () => ({ region: 'us-east-1', outputs: {}, resources: RESOURCES })),
      buildCrossStackResolver: vi.fn(async () => undefined),
      dispose: vi.fn(),
    };
    stateSource.createLocalStateProvider.mockReturnValue(
      createMixedModeStateProvider({
        emulator: emulator as never,
        real: real as never,
        realServices: ['DYNAMODB'],
      })
    );
    const out = await invoke();
    // The function's own id is the emulator's (Lambda is not excepted).
    expect(emulator.resolveDeployedFunctionEnv).toHaveBeenCalledExactlyOnceWith('S-Fn-emu');
    expect(out.env['TABLE_NAME']).toBe('S-Table-8377');
    expect(out.env['TABLE_ARN']).toBe(emuArn);
  });

  it.each([
    ['names differ: the emulator has no such function, the read misses, the key drops', undefined],
    ["names match (a fixed functionName): the EMULATOR function's value arrives", 'emulator-value'],
  ])('mixed mode, Lambda excepted (current upstream limit): %s', async (_name, emulatorValue) => {
    // The merged record holds the REAL function's id, and the readback still
    // goes to the emulator, asking for the function of that name.
    const emulator = {
      label: '--from-cfn-stack',
      load: vi.fn(async () => ({
        region: 'us-east-1',
        outputs: {},
        resources: {
          Table: { physicalId: 'S-Table-8377', resourceType: 'AWS::DynamoDB::Table', properties: {} },
          Fn: { physicalId: 'S-Fn-emu', resourceType: 'AWS::Lambda::Function', properties: {} },
        },
      })),
      buildCrossStackResolver: vi.fn(async () => undefined),
      dispose: vi.fn(),
      resolveDeployedFunctionEnv: vi.fn(async () =>
        emulatorValue === undefined ? undefined : { TABLE_ARN: emulatorValue }
      ),
    };
    const real = {
      label: '--from-cfn-stack',
      load: vi.fn(async () => ({ region: 'us-east-1', outputs: {}, resources: RESOURCES })),
      buildCrossStackResolver: vi.fn(async () => undefined),
      dispose: vi.fn(),
    };
    stateSource.createLocalStateProvider.mockReturnValue(
      createMixedModeStateProvider({
        emulator: emulator as never,
        real: real as never,
        realServices: ['LAMBDA'],
      })
    );
    const out = await invoke();
    expect(emulator.resolveDeployedFunctionEnv).toHaveBeenCalledExactlyOnceWith(FN_PHYSICAL_ID);
    if (emulatorValue === undefined) expect(out.env).not.toHaveProperty('TABLE_ARN');
    else expect(out.env['TABLE_ARN']).toBe(emulatorValue);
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

  it('the bundle carries the deployed env, and the container spec fills the GetAtt off the argv', async () => {
    const p = provider({ TABLE_ARN: TABLE_ARN });
    stateSource.createLocalStateProvider.mockReturnValue(p);
    const { bundles, built } = await spec();
    expect(p.resolveDeployedFunctionEnv).toHaveBeenCalledExactlyOnceWith(FN_PHYSICAL_ID);
    expect(bundles.get('S')?.deployedEnvByLambda?.get('Fn')).toEqual({ TABLE_ARN: TABLE_ARN });
    expect(built.env['TABLE_ARN']).toBe(TABLE_ARN);
    expect(built.env['TABLE_NAME']).toBe('S-Table-8377');
    // A statically resolved Ref stays inline; the fill does not.
    expect([...(built.sensitiveEnvKeys ?? [])]).toEqual(['TABLE_ARN']);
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

  it('a function record of another type is not read back', async () => {
    const p = provider({ TABLE_ARN: TABLE_ARN });
    p.load.mockResolvedValue({
      region: 'us-east-1',
      outputs: {},
      resources: { ...RESOURCES, Fn: { ...RESOURCES.Fn, resourceType: 'Custom::Fn' } },
    } as never);
    stateSource.createLocalStateProvider.mockReturnValue(p);
    await spec();
    expect(p.resolveDeployedFunctionEnv).not.toHaveBeenCalled();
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

  it("a credential attribute cdkd's table names (IVS StreamKey.Value) is kept off the docker argv", async () => {
    stateSource.createLocalStateProvider.mockReturnValue(provider({ STREAM_KEY: SECRET }));
    const { built } = await spec({ STREAM_KEY: { 'Fn::GetAtt': ['StreamKey', 'Value'] } });
    expect(built.env['STREAM_KEY']).toBe(SECRET);
    expect([...(built.sensitiveEnvKeys ?? [])]).toEqual(['STREAM_KEY']);
  });

  it('a WebSocket-only Lambda reads its deployed env too', async () => {
    const p = provider({ TABLE_ARN: TABLE_ARN });
    stateSource.createLocalStateProvider.mockReturnValue(p);
    const ws = [{ routes: [{ lambdaStackName: 'S', targetLambdaLogicalId: 'Fn' }] }] as never;
    const bundles = await loadStateForRoutedStacks(
      [stack()],
      [],
      [],
      { fromState: false, fromCfnStack: true } as never,
      ws
    );
    expect(p.resolveDeployedFunctionEnv).toHaveBeenCalledExactlyOnceWith(FN_PHYSICAL_ID);
    expect(bundles.get('S')?.deployedEnvByLambda?.get('Fn')).toEqual({ TABLE_ARN: TABLE_ARN });
    // Its intrinsic env gates the stack's pseudo-parameter bag too.
    expect(bundles.get('S')?.pseudoParameters).toBeDefined();
  });

  it('only routed functions are read: an unrouted sibling and an unrouted stack are not', async () => {
    const providers: Array<ReturnType<typeof provider>> = [];
    stateSource.createLocalStateProvider.mockImplementation(() => {
      const p = provider({ TABLE_ARN: TABLE_ARN });
      providers.push(p);
      return p;
    });
    await loadStateForRoutedStacks([stack(), stack(ENV, 'T')], [route], [], {
      fromState: false,
      fromCfnStack: true,
    } as never);
    const reads = providers.flatMap((p) => p.resolveDeployedFunctionEnv!.mock.calls);
    expect(reads).toEqual([[FN_PHYSICAL_ID]]);
  });

  it("two stacks sharing a logical id: each record reads only ITS routed function", async () => {
    // S routes Other, T routes Fn; both stacks declare both functions. S's
    // unrouted Fn shares T's routed id and must not be read off S's record.
    const reads: string[] = [];
    stateSource.createLocalStateProvider.mockImplementation(
      (_o: unknown, stackName: string) => ({
        label: '--from-cfn-stack',
        load: vi.fn(async () => ({
          region: 'us-east-1',
          outputs: {},
          resources: {
            Fn: { physicalId: `${stackName}-Fn`, resourceType: 'AWS::Lambda::Function', properties: {} },
            Other: { physicalId: `${stackName}-Other`, resourceType: 'AWS::Lambda::Function', properties: {} },
          },
        })),
        buildCrossStackResolver: vi.fn(async () => undefined),
        dispose: vi.fn(),
        resolveDeployedFunctionEnv: vi.fn(async (id: string) => {
          reads.push(id);
          return {};
        }),
      })
    );
    await loadStateForRoutedStacks(
      [stack(ENV, 'S'), stack(ENV, 'T')],
      [
        { lambdaLogicalId: 'Other', apiStackName: 'S' } as unknown as DiscoveredRoute,
        { lambdaLogicalId: 'Fn', apiStackName: 'T' } as unknown as DiscoveredRoute,
      ],
      [],
      { fromState: false, fromCfnStack: true } as never
    );
    expect(reads.sort()).toEqual(['S-Other', 'T-Fn']);
  });

  it('a key an --env-vars override replaces is neither read back nor sensitive', async () => {
    const p = provider({ KEY_SECRET: SECRET });
    stateSource.createLocalStateProvider.mockReturnValue(p);
    const env = { KEY_SECRET: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] } };
    const overrides = { Fn: { KEY_SECRET: 'local-value' } } as never;
    const bundles = await loadStateForRoutedStacks(
      [stack(env)],
      [route],
      [],
      { fromState: false, fromCfnStack: true } as never,
      [],
      overrides
    );
    expect(p.resolveDeployedFunctionEnv).not.toHaveBeenCalled();
    // Even a bundle that carries the deployed value never fills an overridden key.
    const withDeployed = new Map(bundles);
    withDeployed.set('S', {
      ...bundles.get('S')!,
      deployedEnvByLambda: new Map([['Fn', { KEY_SECRET: SECRET }]]),
    });
    const built = await buildContainerSpec({
      logicalId: 'Fn',
      stacks: [stack(env)],
      overrides,
      assumeRole: undefined,
      containerHost: '127.0.0.1',
      stsRegion: undefined,
      inlineTmpDirs: new Set([workDir]),
      layerTmpDirs: new Set(),
      stateByStack: withDeployed,
      skipPull: true,
    });
    expect(built.env['KEY_SECRET']).toBe('local-value');
    expect(built.sensitiveEnvKeys).toBeUndefined();
  });
});

describe('finch on macOS / Windows (#8377)', () => {
  const route = { lambdaLogicalId: 'Fn', apiStackName: 'S' } as unknown as DiscoveredRoute;
  const warnings = () => {
    const spy = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    return () => (spy.mock.calls as unknown[][]).map((c) => String(c[0])).join('\n');
  };
  const invoke = () => {
    const s = stack();
    return resolveInvokeTemplateEnv(
      { logicalId: 'Fn', resource: s.template.Resources!['Fn'], stack: s } as never,
      { fromState: false, fromCfnStack: true, statePrefix: 'cdkd' } as never
    );
  };
  const startApi = async () => {
    const bundles = await loadStateForRoutedStacks([stack()], [route], [], {
      fromState: false,
      fromCfnStack: true,
    } as never);
    return buildContainerSpec({
      logicalId: 'Fn',
      stacks: [stack()],
      overrides: undefined,
      assumeRole: undefined,
      containerHost: '127.0.0.1',
      stsRegion: undefined,
      inlineTmpDirs: new Set([workDir]),
      layerTmpDirs: new Set(),
      stateByStack: bundles,
      skipPull: true,
    });
  };

  it('without the opt-in, local invoke reads nothing back, drops the key, and the run goes ahead', async () => {
    finch.refuses = true;
    const text = warnings();
    const p = provider({ TABLE_ARN: TABLE_ARN });
    stateSource.createLocalStateProvider.mockReturnValue(p);
    const out = await invoke();
    expect(p.resolveDeployedFunctionEnv).not.toHaveBeenCalled();
    expect(out.env).toEqual({ TABLE_NAME: 'S-Table-8377', GREETING: 'hi' });
    expect([...out.sensitiveEnvKeys]).toEqual([]);
    expect(text()).toContain('CDKD_ALLOW_SECRETS_ON_ARGV=1');
    expect(text()).toContain('TABLE_ARN');
    // One warning for the key: no per-key "could not substitute" line.
    expect(text()).not.toContain('could not substitute env var TABLE_ARN');
  });

  it('without the opt-in, local start-api reads nothing back and drops the key with the same warning', async () => {
    finch.refuses = true;
    const text = warnings();
    const p = provider({ TABLE_ARN: TABLE_ARN });
    stateSource.createLocalStateProvider.mockReturnValue(p);
    const built = await startApi();
    expect(p.resolveDeployedFunctionEnv).not.toHaveBeenCalled();
    expect(built.env).not.toHaveProperty('TABLE_ARN');
    expect(built.sensitiveEnvKeys).toBeUndefined();
    expect(text()).toContain('CDKD_ALLOW_SECRETS_ON_ARGV=1');
    expect(text()).not.toContain('could not substitute env var TABLE_ARN');
  });

  it('with the opt-in (or another client), both fill, off the argv', async () => {
    finch.refuses = false;
    stateSource.createLocalStateProvider.mockReturnValue(provider({ TABLE_ARN: TABLE_ARN }));
    expect([...(await invoke()).sensitiveEnvKeys]).toEqual(['TABLE_ARN']);
    stateSource.createLocalStateProvider.mockReturnValue(provider({ TABLE_ARN: TABLE_ARN }));
    expect([...((await startApi()).sensitiveEnvKeys ?? [])]).toEqual(['TABLE_ARN']);
  });
});
