/**
 * `cdkd diff --fail-on` (AWS CDK CLI parity, aws/aws-cdk-cli#2020 / #2011,
 * go-to-k/cdkd#4429): which kind of change makes the command exit 1, the
 * `--fail` / `--no-fail` aliases, and the refusals of an incompatible or
 * repeated flag. Driven through the real command, since the exit code is what
 * a CI gate observes. Harness: `diff-deploy-refusal-exit.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StackState } from '../../../src/types/state.js';

const mockLoggerError = vi.hoisted(() => vi.fn());
const mockLoggerInfo = vi.hoisted(() => vi.fn());
const mockLoggerWarn = vi.hoisted(() => vi.fn());
const mockCcRouteUnavailableReason = vi.hoisted(() => vi.fn());
const stateForDiff = vi.hoisted(() => ({
  value: null as StackState | null,
  // Per state stack name, for a nested child's record; `value` otherwise.
  byStack: {} as Record<string, StackState>,
  reads: [] as string[],
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: mockLoggerInfo,
    warn: mockLoggerWarn,
    error: mockLoggerError,
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

const mockSynthesize = vi.hoisted(() => vi.fn());
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({
    synthesize: mockSynthesize,
    expandMacrosForStacks: vi.fn(async () => undefined),
  })),
  synthesisStatusMessage: (_app: unknown, msg: string) => msg,
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  // No cdk.json "tags" (go-to-k/cdkd#6886).
  loadCdkJson: vi.fn(() => null),
  resolveApp: vi.fn(() => 'node app.ts'),
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveUpdatePolicy: vi.fn(() => undefined),
  // The default naming (go-to-k/cdkd#7316).
  resolveSkipPrefix: vi.fn(() => true),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ s3: {}, destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  runWithStackAwsClients: vi.fn((_clients: unknown, fn: () => unknown) => fn()),
}));

vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: vi.fn(async (stackName: string) => {
      stateForDiff.reads.push(stackName);
      const state = stateForDiff.byStack[stackName] ?? stateForDiff.value;
      return state ? { state, etag: 'fake' } : null;
    }),
    listStacks: vi.fn(async () => []),
  })),
}));

vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const mockGetProviderFor = vi.hoisted(() => vi.fn((): { provisionedBy: string } => ({ provisionedBy: 'sdk' })));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: vi.fn(),
    getProviderFor: mockGetProviderFor,
    ccRouteUnavailableReason: mockCcRouteUnavailableReason,
  })),
}));

import {
  createDiffCommand,
  parseFailOn,
  resolveFailOn,
} from '../../../src/cli/commands/diff.js';
import { loadCdkJson, resolveUpdatePolicy } from '../../../src/cli/config-loader.js';

async function runDiff(argv: string[]): Promise<{ code: number | undefined; said: string }> {
  let code: number | undefined;
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => {
    code = c;
    throw new Error('__process_exit__');
  }) as never);
  // Commander reports a usage error on stderr before exiting.
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  let usage = '';
  try {
    const cmd = createDiffCommand().exitOverride();
    await cmd.parseAsync(['node', 'cdkd', ...argv]);
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    if (err.message !== '__process_exit__') {
      // `exitOverride` turns a Commander usage error into a throw.
      const commanderCode = (err as { exitCode?: number }).exitCode;
      if (commanderCode === undefined) throw err;
      code = commanderCode;
      usage = err.message;
    }
  } finally {
    exitSpy.mockRestore();
    stderrSpy.mockRestore();
  }
  const said = [usage, ...mockLoggerError.mock.calls.map((c) => String(c[0]))].join('\n');
  return { code, said };
}

const queue = (extra: Record<string, unknown> = {}) => ({
  physicalId: 'q',
  resourceType: 'AWS::SQS::Queue',
  properties: {},
  ...extra,
});

function stateWith(resources: StackState['resources']): StackState {
  return {
    stackName: 'S',
    region: 'us-east-1',
    version: 10,
    resources,
    outputs: {},
    lastModified: 0,
  };
}

function synthTemplate(resources: Record<string, unknown>, outputs?: Record<string, unknown>): void {
  mockSynthesize.mockResolvedValue({
    stacks: [
      {
        stackName: 'S',
        displayName: 'S',
        artifactId: 'S',
        template: { Resources: resources, ...(outputs && { Outputs: outputs }) },
        dependencyNames: [], dependencyIds: [],
        assets: [],
      },
    ],
  });
}

const QUEUE_TEMPLATE = {
  Type: 'AWS::SQS::Queue',
  Metadata: { 'aws:cdk:path': 'S/Queue/Resource' },
};

describe('cdkd diff --fail-on', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stateForDiff.byStack = {};
    stateForDiff.reads = [];
  });

  describe('an addition only (not destructive)', () => {
    beforeEach(() => {
      stateForDiff.value = stateWith({ Q: queue() });
      synthTemplate({ Q: QUEUE_TEMPLATE, R: { Type: 'AWS::SQS::Queue' } });
    });

    it.each([
      [['--fail-on', 'destructive'], undefined],
      [['--fail-on', 'never'], undefined],
      [['--no-fail'], undefined],
      [[], undefined],
      [['--fail-on', 'any-change'], 1],
      [['--fail'], 1],
    ])('%j exits %s', async (flags, expected) => {
      const { code, said } = await runDiff(['S', ...flags]);
      expect(code).toBe(expected);
      expect(said).not.toContain('destructive change(s)');
    }, 30_000);
  });

  describe('a deletion', () => {
    it('fails --fail-on=destructive and lists the destroyed resource', async () => {
      stateForDiff.value = stateWith({ Q: queue(), Gone: queue({ physicalId: 'g' }) });
      synthTemplate({ Q: QUEUE_TEMPLATE });
      const { code, said } = await runDiff(['S', '--fail-on=destructive']);
      expect(code).toBe(1);
      expect(said).toContain(
        '❌  Found 1 destructive change(s) (--fail-on=destructive):\n' +
          '  S: AWS::SQS::Queue Gone will be destroyed'
      );
    }, 30_000);

    it('reports a Retain-policy removal as orphaned', async () => {
      stateForDiff.value = stateWith({
        Q: queue(),
        Kept: queue({ physicalId: 'k', deletionPolicy: 'Retain' }),
      });
      synthTemplate({ Q: QUEUE_TEMPLATE });
      const { code, said } = await runDiff(['S', '--fail-on', 'destructive']);
      expect(code).toBe(1);
      expect(said).toContain('  S: AWS::SQS::Queue Kept will be orphaned');
    }, 30_000);
  });

  it('fails on a Type change (a replacement) and shows the construct path', async () => {
    stateForDiff.value = stateWith({ Q: queue() });
    synthTemplate({
      Q: { Type: 'AWS::SNS::Topic', Metadata: { 'aws:cdk:path': 'S/Queue/Resource' } },
    });
    const { code, said } = await runDiff(['S', '--fail-on', 'destructive']);
    expect(code).toBe(1);
    expect(said).toContain('  S: AWS::SQS::Queue S/Queue Q will be replaced');
  }, 30_000);

  it('walks nested stacks without --recursive, listing a removed child\'s resources', async () => {
    stateForDiff.value = stateWith({
      Q: queue(),
      Child: queue({ physicalId: 'S~Child', resourceType: 'AWS::CloudFormation::Stack' }),
    });
    stateForDiff.byStack = {
      'S~Child': { ...stateWith({ Inner: queue({ physicalId: 'i' }) }), stackName: 'S~Child' },
    };
    synthTemplate({ Q: QUEUE_TEMPLATE });
    const { code, said } = await runDiff(['S', '--fail-on', 'destructive']);
    expect(code).toBe(1);
    expect(said).toContain('  S: AWS::CloudFormation::Stack Child will be destroyed');
    expect(said).toContain('  S~Child: AWS::SQS::Queue Inner will be destroyed');
    expect(stateForDiff.reads).toContain('S~Child');
  }, 30_000);

  it('does not walk nested stacks for any-change without --recursive', async () => {
    stateForDiff.value = stateWith({
      Q: queue(),
      Child: queue({ physicalId: 'S~Child', resourceType: 'AWS::CloudFormation::Stack' }),
    });
    synthTemplate({ Q: QUEUE_TEMPLATE });
    const { code } = await runDiff(['S', '--fail-on', 'any-change']);
    expect(code).toBe(1);
    // The child record was never read.
    expect(stateForDiff.reads).not.toContain('S~Child');
  }, 30_000);

  describe('--allow-change', () => {
    const printed = () => mockLoggerInfo.mock.calls.map(([line]) => String(line)).join('\n');
    const warned = () => mockLoggerWarn.mock.calls.map(([line]) => String(line)).join('\n');

    it('checks the full list of CLI rules instead of cdk.json and keeps the diff visible', async () => {
      vi.mocked(loadCdkJson).mockReturnValue({ allowChange: ['AWS::SQS::Queue'] });
      stateForDiff.value = stateWith({});
      synthTemplate({ Q: QUEUE_TEMPLATE, R: { Type: 'AWS::SQS::Queue' } });
      const result = await runDiff(['S', '--fail', '--allow-change', 'S/Queue', '--allow-change', 'Queue']);
      expect(result.code).toBe(1);
      expect(printed()).toContain('[+] Q (AWS::SQS::Queue) S/Queue');
      expect(printed()).toContain('[+] R (AWS::SQS::Queue)');
      expect(printed()).toContain('1 change(s) allowed by --allow-change (--fail-on=any-change)');
      expect(printed()).toContain("S/Queue (allowed by 'S/Queue')");
      expect(warned()).toContain("'Queue' does not select any resource");
      expect(warned()).toContain('Construct paths start with the stack');
      expect(warned()).not.toContain("'S/Queue' does not select");
    }, 30_000);

    it('counts an unchanged resource as selected and applies configured property rules', async () => {
      vi.mocked(loadCdkJson).mockReturnValue({ allowChange: ['S/Queue#DelaySeconds', 'Other/Queue'] });
      stateForDiff.value = stateWith({ Q: queue({ properties: { DelaySeconds: 1 } }) });
      synthTemplate({ Q: { ...QUEUE_TEMPLATE, Properties: { DelaySeconds: 2 } } });
      expect((await runDiff(['S', '--fail'])).code).toBeUndefined();
      expect(printed()).toContain('S/Queue#DelaySeconds');
      expect(warned()).not.toContain('Other/Queue');
      synthTemplate({ Q: { ...QUEUE_TEMPLATE, Properties: { DelaySeconds: 1 } } });
      await runDiff(['S', '--fail', '--allow-change', 'S/Queue', '--allow-change', 'Unknown']);
      expect(warned()).toContain("'Unknown' does not select");
      expect(warned()).not.toContain("'S/Queue' does not select");
    }, 30_000);

    it.each([
      ['all changed properties allowed', 2, undefined],
      ['an unallowed property on the same resource', 3, 1],
    ] as const)(
      'shows the full any-change diff with %s',
      async (_label, visibility, code) => {
        stateForDiff.value = stateWith({
          Q: queue({ properties: { DelaySeconds: 1, VisibilityTimeout: 2 } }),
        });
        synthTemplate({
          Q: { ...QUEUE_TEMPLATE, Properties: { DelaySeconds: 2, VisibilityTimeout: visibility } },
        });

        const result = await runDiff([
          'S',
          '--fail-on=any-change',
          '--allow-change',
          'S/Queue#DelaySeconds',
          '--allow-change',
          'AWS::SQS::Queue#DelaySeconds',
        ]);

        expect(result.code).toBe(code);
        expect(printed()).toContain('Stack S:');
        expect(printed()).toContain('[~] Q (AWS::SQS::Queue) S/Queue');
        expect(printed()).toContain('0 to create, 1 to update, 0 to delete');
        expect(printed()).toContain('      - DelaySeconds:');
        if (visibility === 3) expect(printed()).toContain('      - VisibilityTimeout:');
        expect(printed().match(/change\(s\) allowed by --allow-change/g)).toHaveLength(1);
        expect(printed()).toContain('1 change(s) allowed by --allow-change (--fail-on=any-change)');
        expect(printed().match(/S\/Queue#DelaySeconds \(allowed by/g)).toHaveLength(1);
      },
      30_000
    );

    it.each([
      ['the pathless deletion only', ['AWS::SNS::Topic'], 1],
      ['both deletions', ['AWS::SNS::Topic', 'S/Resource'], undefined],
    ] as const)(
      'shows both destructive rows while allowing %s',
      async (_label, rules, code) => {
        stateForDiff.value = stateWith({
          Topic: queue({ resourceType: 'AWS::SNS::Topic' }),
          Q: queue({ constructPath: 'S/Resource' }),
        });
        synthTemplate({});

        const result = await runDiff([
          'S',
          '--fail-on=destructive',
          ...rules.flatMap((rule) => ['--allow-change', rule]),
        ]);

        expect(result.code).toBe(code);
        expect(printed().split('\n')).toContain('  [-] Topic (AWS::SNS::Topic)');
        expect(printed()).toContain('[-] Q (AWS::SQS::Queue) S/Resource');
        expect(printed()).toContain('0 to create, 0 to update, 2 to delete');
        expect(printed()).toContain(
          `${rules.length} change(s) allowed by --allow-change (--fail-on=destructive)`
        );
        expect(printed()).toContain("S: AWS::SNS::Topic Topic (allowed by 'AWS::SNS::Topic')");
        if (code === 1) {
          expect(result.said).toContain('Found 1 destructive change(s)');
          expect(result.said).toContain('S: AWS::SQS::Queue S/Resource Q will be destroyed');
          expect(result.said).not.toContain('Topic');
        } else {
          expect(printed()).toContain("S/Resource (allowed by 'S/Resource')");
        }
      },
      30_000
    );

    it('fails any-change with the same full diff when the rule is scoped to destructive', async () => {
      stateForDiff.value = stateWith({ Q: queue({ constructPath: 'S/Queue/Resource' }) });
      synthTemplate({});
      const baseline = await runDiff(['S', '--fail-on=any-change']);
      const baselineDiff = printed();
      mockLoggerInfo.mockClear();
      mockLoggerError.mockClear();

      const result = await runDiff([
        'S',
        '--fail-on=any-change',
        '--allow-change',
        'destructive=S/Queue',
      ]);

      expect(result).toEqual(baseline);
      expect(result.code).toBe(1);
      expect(printed()).toBe(baselineDiff);
      expect(printed()).toContain('[-] Q (AWS::SQS::Queue) S/Queue');
    }, 30_000);

    it.each(['Q', 'Missing'])('keeps unresolved Outputs after allowing a create (Ref %s)', async (ref) => {
      stateForDiff.value = stateWith({});
      synthTemplate({ Q: QUEUE_TEMPLATE }, { Url: { Value: { Ref: ref } }, Literal: { Value: 'new' } });
      expect((await runDiff(['S', '--fail', '--allow-change', 'S/Queue'])).code).toBe(1);
      expect(printed()).toContain('1 change(s) allowed');
    }, 30_000);

    it('keeps an export-only change with the same output key and value', async () => {
      stateForDiff.value = { ...stateWith({}), outputs: { Published: 'same' }, exportNames: [] };
      synthTemplate({ Q: QUEUE_TEMPLATE }, { Published: { Value: 'same', Export: { Name: 'Published' } } });
      const result = await runDiff(['S', '--fail', '--allow-change', 'S/Queue']);
      expect(result.code).toBe(1);
      expect(result.said).toContain('Stack S: Outputs or exports');
    }, 30_000);

    it('leaves an output removal in --fail even when every resource change is allowed', async () => {
      stateForDiff.value = { ...stateWith({}), outputs: { Gone: 'old' } };
      synthTemplate({ Q: QUEUE_TEMPLATE });
      expect((await runDiff(['S', '--fail', '--allow-change', 'S/Queue'])).code).toBe(1);
      expect(printed()).toContain('Gone');
      expect(printed()).toContain('1 change(s) allowed');
    }, 30_000);

    it.each(['destructive', 'any-change'])('keeps old-copy deletes in %s for an allowed live resource', async (check) => {
      stateForDiff.value = {
        ...stateWith({ Q: queue({ constructPath: 'S/Queue/Resource' }) }),
        supersededResources: [{ logicalId: 'Q', supersededAt: 1, state: queue({ physicalId: 'old' }) }],
      };
      synthTemplate({});
      const result = await runDiff(['S', '--fail-on', check, '--allow-change', 'S/Queue']);
      expect(result.code).toBe(1);
      expect(printed()).toContain('1 change(s) allowed');
      if (check === 'destructive') expect(result.said).toContain('the old copy');
    }, 30_000);

    it('matches a deleted child by its recorded path, independently of its parent', async () => {
      stateForDiff.value = stateWith({
        Child: queue({ physicalId: 'S~Child', resourceType: 'AWS::CloudFormation::Stack' }),
      });
      stateForDiff.byStack = {
        'S~Child': { ...stateWith({ Inner: queue({ constructPath: 'S/Child/Q/Resource' }) }), stackName: 'S~Child' },
      };
      synthTemplate({});
      const result = await runDiff(['S', '--fail-on=destructive', '--allow-change', 'S/Child/Q']);
      expect(result.code).toBe(1);
      expect(result.said).toContain('Found 1 destructive change(s)');
      expect(result.said).toContain('Stack Child will be destroyed');
      expect(result.said).not.toContain('Inner');
      expect(printed()).toContain('[-] Inner (AWS::SQS::Queue) S/Child/Q');
      expect(warned()).not.toContain('does not select');
    }, 30_000);

    it('preserves the complete --json payload while allowing the deletion', async () => {
      stateForDiff.value = stateWith({ Gone: queue() });
      synthTemplate({});
      let payload = '';
      const write = process.stdout.write;
      process.stdout.write = (chunk) => { payload += String(chunk); return true; };
      try {
        const result = await runDiff(['S', '--json', '--fail-on=destructive', '--allow-change', 'AWS::SQS::Queue']);
        expect(result.code).toBeUndefined();
      } finally {
        process.stdout.write = write;
      }
      expect(JSON.parse(payload)).toMatchObject([{
        changes: [{ logicalId: 'Gone', changeType: 'DELETE' }],
        destructiveChanges: [{ logicalId: 'Gone', impact: 'WILL_DESTROY' }],
      }]);
      expect(warned()).toContain('1 change(s) allowed');
    }, 30_000);

    it('refuses an applicable CLI rule with --security-only before synthesis', async () => {
      const result = await runDiff(['S', '--security-only', '--fail', '--allow-change', 'S/Queue']);
      expect(result.code).toBe(1);
      expect(result.said).toContain('--allow-change cannot be used with --security-only');
      expect(mockSynthesize).not.toHaveBeenCalled();
    });
  });

  describe('broadening (go-to-k/cdkd#4601)', () => {
    const SG = {
      Type: 'AWS::EC2::SecurityGroup',
      Properties: {
        GroupDescription: 'sg',
        SecurityGroupIngress: [{ CidrIp: '0.0.0.0/0', IpProtocol: 'tcp', FromPort: 22, ToPort: 22 }],
      },
    };

    it('fails on an added ingress rule and prints the security table', async () => {
      stateForDiff.value = stateWith({ Q: queue() });
      synthTemplate({ Q: QUEUE_TEMPLATE, Sg: SG });
      const { code, said } = await runDiff(['S', '--fail-on', 'broadening']);
      expect(code).toBe(1);
      expect(said).toContain('❌  Stack S broadens permissions (--fail-on=broadening):');
      expect(said).toContain('Everyone (IPv4)');
    }, 30_000);

    it('checks only the remaining security changes, retaining the full diff', async () => {
      stateForDiff.value = stateWith({});
      synthTemplate({ Sg: SG });
      const args = ['S', '--fail-on=broadening', '--allow-change', 'broadening=AWS::EC2::SecurityGroup'];
      expect((await runDiff(args)).code).toBeUndefined();
      const printed = mockLoggerInfo.mock.calls.map(([line]) => String(line)).join('\n');
      expect(printed).toContain('[+] Sg (AWS::EC2::SecurityGroup)');
      expect(printed).toContain('Everyone (IPv4)');
      expect(printed).toContain('1 change(s) allowed');
      expect((await runDiff([...args, '--security-only'])).code).toBe(1);
    }, 30_000);

    it('warns and ignores cdk.json rules for --security-only, ignoring unrelated CLI scopes silently', async () => {
      vi.mocked(loadCdkJson).mockReturnValue({ allowChange: ['AWS::EC2::SecurityGroup'] });
      stateForDiff.value = stateWith({});
      synthTemplate({ Sg: SG });
      const args = ['S', '--security-only', '--fail-on=broadening'];
      expect((await runDiff(args)).code).toBe(1);
      expect(mockLoggerWarn).toHaveBeenCalledWith(expect.stringContaining('"allowChange" in cdk.json is not applied'));
      mockLoggerWarn.mockClear();
      const scoped = await runDiff([...args, '--allow-change', 'destructive=AWS::EC2::SecurityGroup']);
      expect(scoped.code).toBe(1);
      expect(scoped.said).not.toContain('cannot be used');
      expect(mockLoggerWarn).not.toHaveBeenCalledWith(expect.stringContaining('allowChange'));
    }, 30_000);

    it('passes a change that broadens nothing, which any-change fails', async () => {
      stateForDiff.value = stateWith({ Q: queue() });
      synthTemplate({ Q: QUEUE_TEMPLATE, R: { Type: 'AWS::SQS::Queue' } });
      expect((await runDiff(['S', '--fail-on', 'broadening'])).code).toBeUndefined();
      expect((await runDiff(['S', '--fail-on', 'any-change'])).code).toBe(1);
    }, 30_000);

    it('explains a permission addition exposed by allowing the matching removal', async () => {
      const properties = {
        Roles: ['ExampleRole'],
        PolicyName: 'Read',
        PolicyDocument: { Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: '*' }] },
      };
      stateForDiff.value = stateWith({
        Old: { physicalId: 'old', resourceType: 'AWS::IAM::Policy', properties, constructPath: 'S/Old/Resource' },
      });
      synthTemplate({ New: { Type: 'AWS::IAM::Policy', Properties: properties } });
      expect((await runDiff(['S', '--fail-on=broadening'])).code).toBeUndefined();
      const result = await runDiff(['S', '--fail-on=broadening', '--allow-change', 'S/Old']);
      expect(result.code).toBe(1);
      expect(result.said).toContain('no longer cancel out');
      expect(result.said).toContain('s3:GetObject');
      expect(result.said).toContain('New');

      // The complete diff now also broadens, but only the unrelated group is
      // visible there. The error must still identify the remaining policy.
      synthTemplate({ New: { Type: 'AWS::IAM::Policy', Properties: properties }, Sg: SG });
      mockLoggerError.mockClear();
      mockLoggerInfo.mockClear();
      const mixed = await runDiff([
        'S', '--fail-on=broadening', '--allow-change', 'S/Old', '--allow-change', 'AWS::EC2::SecurityGroup',
      ]);
      expect(mixed.code).toBe(1);
      expect(mixed.said).toContain('s3:GetObject');
      expect(mixed.said).not.toContain('Everyone (IPv4)');
      expect(mockLoggerInfo).toHaveBeenCalledWith(expect.stringContaining('Everyone (IPv4)'));
    }, 30_000);

    it('passes the removal of a security group, which destructive fails', async () => {
      stateForDiff.value = stateWith({
        Q: queue(),
        Sg: { physicalId: 'sg-1', resourceType: 'AWS::EC2::SecurityGroup', properties: SG.Properties },
      });
      synthTemplate({ Q: QUEUE_TEMPLATE });
      expect((await runDiff(['S', '--fail-on', 'broadening'])).code).toBeUndefined();
      expect((await runDiff(['S', '--fail-on', 'destructive'])).code).toBe(1);
    }, 30_000);

    it('walks nested stacks without --recursive', async () => {
      stateForDiff.value = stateWith({
        Q: queue(),
        Child: queue({ physicalId: 'S~Child', resourceType: 'AWS::CloudFormation::Stack' }),
      });
      stateForDiff.byStack = {
        'S~Child': { ...stateWith({ Inner: queue({ physicalId: 'i' }) }), stackName: 'S~Child' },
      };
      synthTemplate({ Q: QUEUE_TEMPLATE });
      await runDiff(['S', '--fail-on', 'broadening']);
      expect(stateForDiff.reads).toContain('S~Child');
    }, 30_000);
  });

  describe('--security-only (go-to-k/cdkd#4827)', () => {
    const SG = {
      Type: 'AWS::EC2::SecurityGroup',
      Properties: {
        GroupDescription: 'sg',
        SecurityGroupIngress: [{ CidrIp: '0.0.0.0/0', IpProtocol: 'tcp', FromPort: 22, ToPort: 22 }],
      },
    };
    const printed = () => mockLoggerInfo.mock.calls.map((c) => String(c[0])).join('\n');
    const warned = () => mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n');

    it("prints only a broadening stack's security table, with upstream's warning", async () => {
      stateForDiff.value = stateWith({ Q: queue() });
      synthTemplate({ Q: QUEUE_TEMPLATE, Sg: SG, R: { Type: 'AWS::SQS::Queue' } });
      const { code } = await runDiff(['S', '--security-only']);
      expect(code).toBeUndefined();
      expect(warned()).toContain(
        'This deployment will make potentially sensitive changes according to your current security approval level.'
      );
      expect(printed()).toContain('Stack S');
      expect(printed()).toContain('Everyone (IPv4)');
      // The ordinary diff is not printed: the added queue appears nowhere.
      expect(printed()).not.toContain('AWS::SQS::Queue');
    }, 30_000);

    it('counts only broadening stacks for --fail-on=any-change', async () => {
      stateForDiff.value = stateWith({ Q: queue() });
      synthTemplate({ Q: QUEUE_TEMPLATE, R: { Type: 'AWS::SQS::Queue' } });
      const quiet = await runDiff(['S', '--security-only', '--fail-on', 'any-change']);
      expect(quiet.code).toBeUndefined();
      expect(printed()).toContain('✓ No security-broadening changes for stack S');
      expect(warned()).not.toContain('potentially sensitive');

      synthTemplate({ Q: QUEUE_TEMPLATE, Sg: SG });
      expect((await runDiff(['S', '--security-only', '--fail-on', 'any-change'])).code).toBe(1);
    }, 30_000);

    it('fails --fail-on=broadening, reporting the table once', async () => {
      stateForDiff.value = stateWith({ Q: queue() });
      synthTemplate({ Q: QUEUE_TEMPLATE, Sg: SG });
      const { code, said } = await runDiff(['S', '--security-only', '--fail-on', 'broadening']);
      expect(code).toBe(1);
      expect(said).not.toContain('broadens permissions (--fail-on=broadening)');
      expect(printed().split('Everyone (IPv4)')).toHaveLength(2);
    }, 30_000);

    it('walks nested stacks without --recursive', async () => {
      stateForDiff.value = stateWith({
        Q: queue(),
        Child: queue({ physicalId: 'S~Child', resourceType: 'AWS::CloudFormation::Stack' }),
      });
      stateForDiff.byStack = {
        'S~Child': { ...stateWith({ Inner: queue({ physicalId: 'i' }) }), stackName: 'S~Child' },
      };
      synthTemplate({ Q: QUEUE_TEMPLATE });
      await runDiff(['S', '--security-only']);
      expect(stateForDiff.reads).toContain('S~Child');
    }, 30_000);

    it('a broadening only inside a nested stack escalates to its whole tree', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-4827-'));
      try {
        const childTemplate = join(dir, 'child.json');
        writeFileSync(
          childTemplate,
          JSON.stringify({ Resources: { Inner: { Type: 'AWS::SQS::Queue' }, Sg: SG } })
        );
        stateForDiff.value = stateWith({
          Q: queue(),
          Child: queue({ physicalId: 'S~Child', resourceType: 'AWS::CloudFormation::Stack' }),
        });
        stateForDiff.byStack = {
          'S~Child': { ...stateWith({ Inner: queue({ physicalId: 'i' }) }), stackName: 'S~Child' },
        };
        mockSynthesize.mockResolvedValue({
          stacks: [
            {
              stackName: 'S',
              displayName: 'S',
              artifactId: 'S',
              template: {
                Resources: {
                  Q: QUEUE_TEMPLATE,
                  Child: {
                    Type: 'AWS::CloudFormation::Stack',
                    Metadata: { 'aws:asset:path': 'child.json' },
                  },
                },
              },
              nestedTemplates: { Child: childTemplate },
              dependencyNames: [], dependencyIds: [],
              assets: [],
            },
          ],
        });
        const { code } = await runDiff(['S', '--security-only', '--fail-on', 'any-change']);
        expect(code).toBe(1);
        expect(warned()).toContain('potentially sensitive');
        const out = printed();
        // The root changed nothing security-related; its child did.
        expect(out).toMatch(
          /Stack S\nThere were no security-related changes \(limitations: https:\/\/github\.com\/aws\/aws-cdk\/issues\/1299\)/
        );
        expect(out).toContain('Stack S~Child');
        expect(out).toContain('Everyone (IPv4)');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000);

    it('refuses --json', async () => {
      stateForDiff.value = stateWith({ Q: queue() });
      synthTemplate({ Q: QUEUE_TEMPLATE });
      const { code, said } = await runDiff(['S', '--security-only', '--json']);
      expect(code).toBe(1);
      expect(said).toContain('--security-only cannot be used with --json');
      expect(mockSynthesize).not.toHaveBeenCalled();
    });
  });

  it('passes --fail-on=destructive when nothing changed', async () => {
    stateForDiff.value = stateWith({ Q: queue() });
    synthTemplate({ Q: QUEUE_TEMPLATE });
    const { code } = await runDiff(['S', '--fail-on', 'destructive']);
    expect(code).toBeUndefined();
  }, 30_000);

  it('passes the registry its predicate, which alone knows a provider opt-out (#5600)', async () => {
    // A type Cloud Control serves, so only this mock can make the row unroutable.
    stateForDiff.value = stateWith({});
    synthTemplate({ A: { Type: 'AWS::ApiGatewayV2::Api', Properties: { Body: {} } } });
    const printed = (): string =>
      mockLoggerInfo.mock.calls.map(([message]) => String(message)).join('\n');
    await runDiff(['S']);
    expect(printed()).toContain('[via CC API: Body]');
    mockLoggerInfo.mockClear();
    mockCcRouteUnavailableReason.mockReturnValue('opted out');
    try {
      await runDiff(['S']);
      expect(printed()).toContain('[+] A (AWS::ApiGatewayV2::Api)');
      expect(printed()).not.toContain('[via CC API');
    } finally {
      mockCcRouteUnavailableReason.mockReset();
    }
  }, 30_000);

  describe('an AutoScalingReplacingUpdate (go-to-k/cdkd#6437, #6472)', () => {
    // A stack with replacement names: a legacy one blocks instead (exit 3).
    const withInstanceId = (state: StackState): StackState => ({
      ...state,
      stackInstanceId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    });
    beforeEach(() => {
      vi.mocked(resolveUpdatePolicy).mockImplementation((value) => value);
      stateForDiff.value = withInstanceId(stateWith({
        Group: {
          physicalId: 'S-Group-abc',
          resourceType: 'AWS::AutoScaling::AutoScalingGroup',
          properties: {
            MinSize: '1',
            MaxSize: '2',
            LaunchTemplate: { LaunchTemplateId: 'lt-0abc', Version: '1' },
          },
        },
      }));
      synthTemplate({
        Group: {
          Type: 'AWS::AutoScaling::AutoScalingGroup',
          Metadata: { 'aws:cdk:path': 'S/Group/ASG' },
          Properties: {
            MinSize: '1',
            MaxSize: '2',
            LaunchTemplate: { LaunchTemplateId: 'lt-0abc', Version: '2' },
          },
          UpdatePolicy: { AutoScalingReplacingUpdate: { WillReplace: true } },
        },
      });
    });
    afterEach(() => {
      vi.mocked(resolveUpdatePolicy).mockReset();
    });

    it('--update-policy previews the replacement, which --fail-on=destructive fails', async () => {
      const { code, said } = await runDiff(['S', '--update-policy', '--fail-on=destructive']);
      expect(code).toBe(1);
      expect(said).toContain('AWS::AutoScaling::AutoScalingGroup S/Group/ASG Group will be replaced');
    }, 30_000);

    it('exits 3 when the deploy would create the new group through Cloud Control', async () => {
      mockGetProviderFor.mockReturnValueOnce({ provisionedBy: 'cc-api' });
      const { code } = await runDiff(['S', '--update-policy', '--fail', '--allow-change', 'S/Group/ASG']);
      expect(code).toBe(3);
      expect(mockGetProviderFor).toHaveBeenCalledWith(
        expect.objectContaining({ resourceType: 'AWS::AutoScaling::AutoScalingGroup' })
      );
    }, 30_000);

    it('exits 3 when the deploy would refuse the replacement (a legacy stack)', async () => {
      const { ['stackInstanceId']: _id, ...legacy } = stateForDiff.value as StackState & {
        stackInstanceId?: string;
      };
      stateForDiff.value = legacy as StackState;
      const { code } = await runDiff(['S', '--update-policy']);
      expect(code).toBe(3);
    }, 30_000);

    it.each([[[]], [['--no-update-policy']]])(
      '%j previews an in-place update, which --fail-on=destructive passes',
      async (flags) => {
        const { code, said } = await runDiff(['S', ...flags, '--fail-on=destructive']);
        expect(code).toBeUndefined();
        expect(said).not.toContain('will be replaced');
      },
      30_000
    );
  });

  describe('refusals', () => {
    beforeEach(() => {
      stateForDiff.value = stateWith({ Q: queue() });
      synthTemplate({ Q: QUEUE_TEMPLATE });
    });

    it('refuses --fail beside --fail-on, naming the equivalent value', async () => {
      const { code, said } = await runDiff(['S', '--fail', '--fail-on', 'destructive']);
      expect(code).toBe(1);
      expect(said).toContain(
        '--fail cannot be used with --fail-on, use --fail-on=any-change instead of --fail'
      );
      expect(mockSynthesize).not.toHaveBeenCalled();
    });

    it('refuses --no-fail beside --fail-on, naming the equivalent value', async () => {
      const { code, said } = await runDiff(['S', '--no-fail', '--fail-on', 'any-change']);
      expect(code).toBe(1);
      expect(said).toContain(
        '--no-fail cannot be used with --fail-on, use --fail-on=never instead of --no-fail'
      );
      expect(mockSynthesize).not.toHaveBeenCalled();
    });

    it('refuses a repeated --fail-on rather than letting the last one win', async () => {
      const { code, said } = await runDiff([
        'S',
        '--fail-on',
        'destructive',
        '--fail-on',
        'never',
      ]);
      expect(code).toBe(1);
      expect(said).toContain('--fail-on can only be given once, got: destructive, never');
      expect(mockSynthesize).not.toHaveBeenCalled();
    });

    it('refuses a value outside the four', async () => {
      const { code, said } = await runDiff(['S', '--fail-on', 'always']);
      expect(code).toBe(1);
      expect(said).toContain('Allowed choices are never, any-change, broadening, destructive.');
      expect(mockSynthesize).not.toHaveBeenCalled();
    });
  });
});

describe('resolveFailOn / parseFailOn', () => {
  it('maps the aliases and the default', () => {
    expect(resolveFailOn({})).toBe('never');
    expect(resolveFailOn({ fail: true })).toBe('any-change');
    expect(resolveFailOn({ fail: false })).toBe('never');
    expect(resolveFailOn({ failOn: 'destructive' })).toBe('destructive');
  });

  it('accepts each value once', () => {
    expect(parseFailOn('destructive', undefined)).toBe('destructive');
    expect(() => parseFailOn('any-change', 'never')).toThrow(/only be given once/);
  });
});

describe('treeDestructiveChanges / diffTreeToJson', () => {
  it('collects the nested children and carries the classification into --json', async () => {
    const { treeDestructiveChanges, diffTreeToJson } = await import(
      '../../../src/cli/commands/diff-recursive.js'
    );
    const node = (stackName: string, destructive: unknown[], children: unknown[] = []) =>
      ({
        stackName,
        displayName: stackName,
        region: 'us-east-1',
        changes: new Map(),
        ccApiRoutes: new Map(),
        outputChanges: [],
        adoptedOrphans: [],
        blocking: [],
        unreadable: [],
        unreadableContainers: [],
        unreadableOrphans: [],
        destructiveChanges: destructive,
        children,
      }) as never;
    const child = {
      stackName: 'P~C',
      logicalId: 'T',
      resourceType: 'AWS::DynamoDB::Table',
      constructPath: 'P/C/T/Resource',
      impact: 'WILL_ORPHAN',
    };
    const tree = node('P', [], [node('P~C', [child])]);
    expect(treeDestructiveChanges(tree)).toEqual([child]);
    const json = diffTreeToJson(tree);
    expect(json.destructiveChanges).toEqual([]);
    expect(json.children[0]!.destructiveChanges).toEqual([
      {
        logicalId: 'T',
        resourceType: 'AWS::DynamoDB::Table',
        constructPath: 'P/C/T/Resource',
        impact: 'WILL_ORPHAN',
      },
    ]);
  });
});
