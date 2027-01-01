import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
const synth = vi.hoisted(() => ({
  synthesize: vi.fn(),
  expandMacrosForStacks: vi.fn(),
  preSynthesized: false,
}));
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: class {
    synthesize = synth.synthesize;
    expandMacrosForStacks = synth.expandMacrosForStacks;
  },
  synthesisStatusMessage: (_app: unknown, msg: string) => msg,
  isPreSynthesizedAssembly: () => synth.preSynthesized,
}));

const resolveBucket = vi.hoisted(() => vi.fn());
vi.mock('../../../src/cli/config-loader.js', () => ({
  loadCdkJson: () => null,
  resolveApp: () => 'node app.ts',
  resolveStateBucketWithDefault: resolveBucket,
  resolveUpdatePolicy: () => undefined,
  resolveSkipPrefix: () => true,
  resolveUseCdkBootstrapAssets: () => false,
}));

const inCloudFormation = vi.hoisted(() => new Set<string>());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: class {
    s3 = {};
    cloudFormation = {
      send: async ({ input }: { input: { StackName: string } }) => {
        if (inCloudFormation.has(input.StackName)) {
          return { Stacks: [{ StackStatus: 'CREATE_COMPLETE' }] };
        }
        throw Object.assign(new Error('Stack does not exist'), { name: 'ValidationError' });
      },
    };
    destroy(): void {}
  },
  setAwsClients: () => {},
  getAwsClients: () => ({ destroy: () => {} }),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
}));
vi.mock('../../../src/utils/role-arn.js', () => ({ applyRoleArnIfSet: async () => undefined }));

const states = vi.hoisted(() => ({ getState: vi.fn(), stateExistsOwnedBy: vi.fn() }));
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: class {
    getState = states.getState;
    stateExistsOwnedBy = states.stateExistsOwnedBy;
    listStacks = async () => [];
    destroyClient(): void {}
  },
}));

vi.mock('../../../src/provisioning/describe-type.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/describe-type.js')>()),
  describeTypeWithThrottleRetry: async () => {
    throw new Error('no registry in this test');
  },
}));

import { getLogger } from '../../../src/utils/logger.js';
import { createValidateCommand } from '../../../src/cli/commands/validate.js';
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';

await loadProviderClasses();

const QUEUE = { Type: 'AWS::SQS::Queue', Properties: { VisibilityTimeout: 30 } };
const BAD_SHAPE = { Type: 'AWS::SQS::Queue', Properties: { Tags: { Key: 'k' } } };

const stack = (stackName: string, resources: object, extra: object = {}) => ({
  stackName,
  displayName: stackName,
  artifactId: stackName,
  region: 'us-east-1',
  template: { Resources: resources },
  dependencyNames: [], dependencyIds: [],
  ...extra,
});

describe('cdkd validate', () => {
  let assemblyDir: string;

  beforeEach(() => {
    logged.lines = [];
    inCloudFormation.clear();
    for (const method of ['info', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((line: string) => void logged.lines.push(line));
    }
    synth.preSynthesized = false;
    assemblyDir = mkdtempSync(join(tmpdir(), 'cdkd-validate-'));
    resolveBucket.mockResolvedValue('test-bucket');
    states.getState.mockResolvedValue(null);
    states.stateExistsOwnedBy.mockResolvedValue(false);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterEach(() => rmSync(assemblyDir, { recursive: true, force: true }));

  const app = (...stacks: object[]): void => {
    synth.synthesize.mockResolvedValue({ stacks, assemblyDir, failedLookups: [] });
  };
  const pluginReport = (constructPath: string): void =>
    writeFileSync(
      join(assemblyDir, 'validation-report.json'),
      JSON.stringify({
        pluginReports: [
          {
            pluginName: 'Guard',
            conclusion: 'failure',
            violations: [
              {
                ruleName: 'R1',
                description: 'first line\nsecond \u001b[2Kline',
                severity: 'error',
                suggestedFix: 'do this',
                violatingConstructs: [{ constructPath }],
              },
            ],
          },
        ],
      })
    );
  const run = async (...argv: string[]): Promise<{ code: number; said: string }> => {
    let code = 0;
    const exit = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => {
      code = c ?? 0;
      throw new Error('__exit__');
    }) as never);
    try {
      await createValidateCommand().parseAsync(['--output', assemblyDir, ...argv], {
        from: 'user',
      });
    } catch (error) {
      if ((error as Error).message !== '__exit__') throw error;
    } finally {
      exit.mockRestore();
    }
    // eslint-disable-next-line no-control-regex
    return { code, said: logged.lines.join('\n').replace(/\u001b\[\d+m/g, '') };
  };

  it('passes a valid app and covers every stack by default', async () => {
    app(stack('A', { Q: QUEUE }), stack('B', { Q: QUEUE }));
    const { code, said } = await run();
    expect(code).toBe(0);
    expect(said).toContain('Validation found no problems in 2 stack(s).');
    expect(states.getState.mock.calls.map(([name]) => name)).toEqual(
      expect.arrayContaining(['A', 'B'])
    );
  });

  it('tells aws-cdk-lib to report validation errors without failing, over a -c that says so', async () => {
    app(stack('A', { Q: QUEUE }));
    await run('-c', '@aws-cdk/core:failSynthOnValidationErrors=true', '-c', 'k=v');
    expect(synth.synthesize.mock.calls[0]![0].context).toEqual({
      k: 'v',
      '@aws-cdk/core:failSynthOnValidationErrors': 'false',
    });
  });

  it('reports the plugin, annotation and deploy findings of every stack in one run', async () => {
    app(
      stack('A', { Q: BAD_SHAPE }),
      stack(
        'B',
        { Q: BAD_SHAPE },
        {
          messages: [
            { level: 'error', path: '/B/Q', message: 'annotated error' },
            { level: 'warning', path: '/B/Q', message: 'annotated warning' },
          ],
        }
      )
    );
    synth.preSynthesized = true;
    pluginReport('A/Q');
    const { code, said } = await run();
    expect(code).toBe(1);
    expect(said).toContain('✗ Guard R1: first line');
    expect(said).toContain('      second line');
    expect(said).toContain('      at A/Q');
    expect(said).toContain('      fix: do this');
    expect(said).toContain('✗ B/Q: annotated error');
    expect(said).toContain('⚠ B/Q: annotated warning');
    expect(said).toMatch(/✗ A: .*Tags/);
    expect(said).toMatch(/✗ B: .*Tags/);
    expect(said).toContain('Validation failed: 6 error(s) and 1 warning(s) in 2 stack(s).');
  });

  it('limits every section to the selected stacks', async () => {
    app(
      stack('A', { Q: QUEUE }),
      stack(
        'B',
        { Q: BAD_SHAPE },
        { messages: [{ level: 'error', path: '/B', message: 'annotated error' }] }
      )
    );
    const { code, said } = await run('A');
    expect(code).toBe(0);
    expect(said).not.toContain('annotated error');
    expect(said).not.toContain('Tags');
  });

  it('also checks the stacks a selected one depends on, as its deploy runs them', async () => {
    app(
      stack('Main', { Q: QUEUE }, { dependencyNames: ['Mid'], dependencyIds: ['Mid'] }),
      stack('Mid', { Q: QUEUE }, { dependencyNames: ['Leaf'], dependencyIds: ['Leaf'] }),
      stack('Leaf', { Q: BAD_SHAPE }),
      stack('Other', { Q: BAD_SHAPE })
    );
    const all = await run('Main');
    expect(all.code).toBe(1);
    expect(all.said).toContain('Validating 3 of 4 stack(s)');
    const alone = await run('Main', '-e');
    expect(alone.code).toBe(0);
    expect(alone.said).toContain('Validating 1 of 4 stack(s)');
  });

  it('leaves out a dependency CloudFormation manages, as the deploy does', async () => {
    app(
      stack('Main', { Q: QUEUE }, { dependencyNames: ['Mid'], dependencyIds: ['Mid'] }),
      stack('Mid', { Q: BAD_SHAPE }, { dependencyNames: ['Leaf'], dependencyIds: ['Leaf'] }),
      stack('Leaf', { Q: BAD_SHAPE })
    );
    inCloudFormation.add('Mid');
    const { code, said } = await run('Main');
    expect(code).toBe(0);
    expect(said).toContain('Validating 1 of 3 stack(s)');
    expect(said).toContain('Mid (us-east-1) stays with CloudFormation');
    expect((await run('Main', '--no-cfn-fallback')).code).toBe(1);
  });

  it('without a state bucket still checks the dependencies it can, and says why the rest failed', async () => {
    app(
      stack('Main', { Q: QUEUE }, { dependencyNames: ['Mid'], dependencyIds: ['Mid'] }),
      stack('Mid', { Q: QUEUE }, { messages: [{ level: 'error', path: '/Mid', message: 'broken' }] })
    );
    resolveBucket.mockRejectedValue(new Error('no bucket'));
    resolveBucket.mockClear();
    const { code, said } = await run('Main');
    expect(code).toBe(1);
    expect(said).toContain('Validating 2 of 2 stack(s)');
    expect(said).toContain('broken');
    expect(said).toContain('no bucket');
    expect(resolveBucket).toHaveBeenCalledTimes(1);
  });

  it('exits 0 on a warning, and 1 with --strict', async () => {
    const warned = stack(
      'A',
      { Q: QUEUE },
      { messages: [{ level: 'warning', path: '/A', message: 'careful' }] }
    );
    app(warned);
    expect((await run()).code).toBe(0);
    const strict = await run('--strict');
    expect(strict.code).toBe(1);
    expect(strict.said).toContain('--strict is set.');
  });

  it('does not fail --strict on a note', async () => {
    app(
      stack('A', { Q: QUEUE }, { messages: [{ level: 'info', path: '/A', message: 'a note' }] })
    );
    const { code, said } = await run('--strict');
    expect(code).toBe(0);
    expect(said).toContain('ℹ A: a note');
  });

  it('reports a stack it cannot read as an error and still checks the others', async () => {
    app(stack('A', { Q: QUEUE }), stack('B', { Q: BAD_SHAPE }));
    states.getState.mockImplementation(async (name: string) => {
      if (name === 'A') throw new Error('access denied');
      return null;
    });
    const { code, said } = await run();
    expect(code).toBe(1);
    expect(said).toContain('✗ A: Could not be checked: access denied');
    expect(said).toMatch(/✗ B: .*Tags/);
  });

  it('still prints the other sections when there is no state bucket', async () => {
    app(
      stack('A', { Q: QUEUE }, { messages: [{ level: 'warning', path: '/A', message: 'careful' }] })
    );
    resolveBucket.mockRejectedValue(new Error('no bucket; run cdkd bootstrap'));
    const { code, said } = await run();
    expect(code).toBe(1);
    expect(said).toContain('⚠ A: careful');
    expect(said).toContain('✗ The deploy checks could not run: no bucket; run cdkd bootstrap');
  });

  it('warns about a stack with a macro instead of expanding it', async () => {
    app(
      stack('A', { Q: BAD_SHAPE }, { template: { Transform: 'X', Resources: { Q: BAD_SHAPE } } })
    );
    const { code, said } = await run();
    expect(code).toBe(0);
    expect(said).toContain('⚠ A: Not checked: the stack uses CloudFormation macros');
    expect(synth.expandMacrosForStacks).not.toHaveBeenCalled();
    expect(states.getState).not.toHaveBeenCalled();
  });

  it('reports a stack tag CloudFormation refuses, as the deploy refuses it (#9296)', async () => {
    app(stack('A', {}, { tags: { 'aws:bad': '1' } }), stack('B', {}, { tags: { ok: '1' } }));
    const { code, said } = await run();
    expect(code).toBe(1);
    expect(said).toContain('✗ A: Stack');
    expect(said).toContain('starts with "aws:"');
    expect(said).not.toContain('✗ B:');
  });

  it('reports a failed context lookup as an error', async () => {
    app(stack('A', { Q: QUEUE }));
    synth.synthesize.mockResolvedValue({
      stacks: [stack('A', { Q: QUEUE })],
      assemblyDir,
      failedLookups: [{ key: 'vpc', error: 'not allowed' }],
    });
    const { code, said } = await run();
    expect(code).toBe(1);
    expect(said).toContain('✗ Context lookup failed: vpc: not allowed');
  });

  const NESTED = {
    Type: 'AWS::CloudFormation::Stack',
    Properties: { TemplateURL: 'https://example.com/child.json' },
  };
  const withNested = (child: object): object => {
    const file = join(assemblyDir, 'child.nested.template.json');
    writeFileSync(file, JSON.stringify(child));
    return stack('A', { Child: NESTED }, { nestedTemplates: { Child: file } });
  };

  it('reports a refusal inside a nested stack', async () => {
    app(withNested({ Resources: { Q: BAD_SHAPE } }));
    const { code, said } = await run();
    expect(code).toBe(1);
    expect(said).toMatch(/✗ .*Child.*Tags/);
  });

  it('warns about a macro inside a nested stack, without needing a state bucket', async () => {
    app(withNested({ Transform: 'X', Resources: { Q: BAD_SHAPE } }));
    resolveBucket.mockRejectedValue(new Error('no bucket'));
    const { code, said } = await run();
    expect(code).toBe(0);
    expect(said).toContain('⚠ A: Not checked: the stack uses CloudFormation macros');
  });

  it('collects a refusal that rests on an unsettled condition as a warning', async () => {
    const template = {
      Parameters: { Flag: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/missing' } },
      Conditions: { Gate: { 'Fn::Equals': [{ Ref: 'Flag' }, 'on'] } },
      Resources: { Q: { ...BAD_SHAPE, Condition: 'Gate' } },
    };
    app(stack('A', {}, { template }));
    const { code, said } = await run();
    expect(said).toMatch(/⚠ A: If condition Gate holds on deploy: .*Tags/);
    expect(said).toMatch(/⚠ A: .*parameter Flag could not be read/);
    expect(code).toBe(0);
    expect((await run('--strict')).code).toBe(1);
  });

  it('reports two stacks sharing a name and region', async () => {
    app(
      stack('A', { Q: QUEUE }, { displayName: 'S1/A' }),
      stack('A', { Q: QUEUE }, { displayName: 'S2/A' })
    );
    const { code, said } = await run();
    expect(code).toBe(1);
    expect(said).toContain('share the physical stack name');
  });

  it('reports a name an unselected stack shares, as a deploy of the selected one does', async () => {
    app(
      stack('A', { Q: QUEUE }, { displayName: 'S1/A' }),
      stack('A', { Q: QUEUE }, { displayName: 'S2/A' })
    );
    const { code, said } = await run('S1/A');
    expect(code).toBe(1);
    expect(said.match(/share the physical stack name/g)).toHaveLength(1);
  });

  it('reports a name that a stack the selected one depends on shares', async () => {
    app(
      stack('Main', { Q: QUEUE }, { dependencyNames: ['A'], dependencyIds: ['A'] }),
      stack('A', { Q: QUEUE }, { displayName: 'S1/A' }),
      stack('A', { Q: QUEUE }, { displayName: 'S2/A' })
    );
    expect((await run('Main')).said).toContain('share the physical stack name');
  });

  it('ignores a shared name that a deploy of the selection does not reach', async () => {
    const other = (displayName: string, region: string | undefined) =>
      stack('A', { Q: QUEUE }, { displayName, region });
    app(
      other('S1/A', 'us-west-2'),
      other('S2/A', 'us-east-1'),
      other('S3/A', 'us-east-1'),
      other('S4/A', undefined)
    );
    const { code, said } = await run('S1/A', '--region', 'us-west-2');
    expect(said).not.toContain('share the physical');
    expect(code).toBe(0);
  });

  it('resolves the region of a shared name when every selected stack has a macro', async () => {
    const template = { Transform: 'X', Resources: { Q: QUEUE } };
    app(
      stack('A', {}, { displayName: 'S1/A', region: undefined, template }),
      stack('A', {}, { displayName: 'S2/A', region: 'us-west-2', template })
    );
    const { code, said } = await run('--region', 'us-west-2');
    expect(code).toBe(1);
    expect(said).toContain('share the physical stack name');
    expect(states.getState).not.toHaveBeenCalled();
  });

  it('checks the other stacks when the region of a shared name cannot be resolved', async () => {
    vi.stubEnv('AWS_REGION', undefined);
    vi.stubEnv('AWS_DEFAULT_REGION', 'us-west-2');
    states.stateExistsOwnedBy.mockImplementation(async (name: string, region: string) => {
      if (name === 'A') throw new Error('unreadable record');
      return name === 'C' && region === 'us-west-2';
    });
    app(
      stack('A', { Q: QUEUE }, { displayName: 'S1/A', region: undefined }),
      stack('A', { Q: QUEUE }, { displayName: 'S2/A', region: 'us-west-2' }),
      stack('C', { Q: QUEUE }, { displayName: 'S1/C', region: undefined }),
      stack('C', { Q: QUEUE }, { displayName: 'S2/C', region: 'us-west-2' }),
      stack('D', { Q: QUEUE }, { displayName: 'S1/D' }),
      stack('D', { Q: QUEUE }, { displayName: 'S2/D' }),
      stack('B', { Q: BAD_SHAPE })
    );
    const { code, said } = await run();
    expect(code).toBe(1);
    expect(said).toMatch(/✗ A: .*could not be checked: unreadable record/);
    // C by its resolved region, D by its declared one.
    expect(said.match(/share the physical stack name/g)).toHaveLength(2);
    expect(said).toMatch(/✗ B: .*Tags/);
  });

  it('reports a shared name once the region of an env-agnostic stack is known', async () => {
    app(
      stack('A', { Q: QUEUE }, { displayName: 'S1/A', region: undefined }),
      stack('A', { Q: QUEUE }, { displayName: 'S2/A', region: 'us-west-2' })
    );
    expect((await run('--region', 'us-west-2')).said).toContain('share the physical stack name');
    logged.lines = [];
    expect((await run('--region', 'us-east-1')).said).not.toContain('share the physical');
  });

  it('shows a warning about the preview itself as a note', async () => {
    app(stack('A', { Q: QUEUE }));
    resolveBucket.mockImplementation(async () => {
      getLogger().warn('Using legacy state bucket name');
      return 'test-bucket';
    });
    const { code, said } = await run('--strict');
    expect(code).toBe(0);
    expect(said).toContain('ℹ Using legacy state bucket name');
  });

  it('reports a nested stack whose template is not in the assembly', async () => {
    app(stack('A', { Child: NESTED }), stack('B', { Q: BAD_SHAPE }));
    const { code, said } = await run();
    expect(code).toBe(1);
    expect(said).toMatch(/✗ A: .*Child/);
    expect(said).toMatch(/✗ B: .*Tags/);
  });

  it('names the nested stack a possible refusal concerns', async () => {
    app(
      withNested({
        Parameters: { Flag: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/missing' } },
        Conditions: { Gate: { 'Fn::Equals': [{ Ref: 'Flag' }, 'on'] } },
        Resources: { Q: { ...BAD_SHAPE, Condition: 'Gate' } },
      })
    );
    expect((await run()).said).toMatch(/⚠ A~Child: If condition Gate holds on deploy: /);
  });

  it('ignores a report left by an earlier synthesis and reads one this run writes', async () => {
    const only = stack('A', { Q: QUEUE });
    app(only);
    pluginReport('A/Q');
    expect((await run()).code).toBe(0);
    synth.synthesize.mockImplementation(async () => {
      rmSync(join(assemblyDir, 'validation-report.json'));
      writeFileSync(join(assemblyDir, 'other'), '');
      pluginReport('A/Queue');
      return { stacks: [only], assemblyDir, failedLookups: [] };
    });
    expect((await run()).code).toBe(1);
  });

  it('fails when no stack matches', async () => {
    app(stack('A', { Q: QUEUE }));
    expect((await run('Nope')).code).toBe(1);
  });

  it('counts a refusal that only a deploy flag lifts as an error', async () => {
    app(stack('A', { X: { Type: 'Vendor::Unknown::Thing', Properties: {} } }));
    const { code, said } = await run();
    expect(code).toBe(1);
    expect(said).toMatch(/✗ A: .*--allow-unsupported-types/);
  });

  it('counts a stateful replacement of a deployed resource as an error', async () => {
    const table = (key: string) => ({
      TableName: 'tbl',
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [{ AttributeName: key, AttributeType: 'S' }],
      KeySchema: [{ AttributeName: key, KeyType: 'HASH' }],
    });
    app(stack('A', { T: { Type: 'AWS::DynamoDB::Table', Properties: table('b') } }));
    states.getState.mockImplementation(async () => ({
      etag: 'e',
      state: {
        stackName: 'A',
        region: 'us-east-1',
        version: 10,
        resources: {
          T: {
            physicalId: 'tbl',
            resourceType: 'AWS::DynamoDB::Table',
            properties: table('a'),
            attributes: {},
          },
        },
        outputs: {},
        lastModified: 0,
      } as unknown as StackState,
    }));
    const { code, said } = await run();
    expect(code).toBe(1);
    expect(said).toMatch(/✗ A: /);
    expect(said).toContain('--force-stateful-recreation');
  });
});
