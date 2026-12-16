import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8431, through the real `local run-task` command: the
 * `--from-cfn-stack` attribute read-back reads only the TARGET task
 * definition, never a key an `--env-vars` override replaces, never a
 * secret-capable argv element, and every sink a read-back secret reaches keeps
 * cdk-local's rule (Environment value-less, argv / `Host.SourcePath` refused,
 * `ValueFrom` only as a Secrets Manager or SSM ARN), with the value in no log
 * line or error text.
 *
 * Mocked: synthesis, the state provider (a fake with `resolveAttribute`), STS,
 * Docker and the runner (which receives the resolved task).
 */
const h = vi.hoisted(() => ({
  runEcsTask: vi.fn(),
  template: {} as Record<string, unknown>,
  provider: undefined as unknown,
}));

vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  STSClient: vi.fn(() => ({
    send: vi.fn(async () => ({ Account: '111111111111' })),
    destroy: vi.fn(),
  })),
}));
vi.mock('../../../src/local/local-aws-wiring.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  activateLocalAwsAndRoleArn: vi.fn(async () => undefined),
}));
vi.mock('../../../src/local/docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureDockerAvailable: vi.fn(async () => undefined),
}));
vi.mock('../../../src/local/docker-version.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveHostGatewayExtraHosts: vi.fn(async () => []),
}));
vi.mock('../../../src/utils/role-arn.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));
vi.mock('../../../src/cli/config-loader.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveApp: vi.fn(() => 'node app.js'),
}));
vi.mock('../../../src/synthesis/synthesizer.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Synthesizer: vi.fn(() => ({
    synthesize: vi.fn(async () => ({
      stacks: [
        {
          stackName: 'S',
          displayName: 'S',
          artifactId: 'S',
          region: 'us-east-1',
          template: h.template,
          dependencyNames: [],
        },
      ],
    })),
  })),
}));
vi.mock('../../../src/cli/commands/local-state-source.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createLocalStateProvider: vi.fn(() => h.provider),
}));
vi.mock('../../../src/cli/commands/local-state-loader.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadBootstrapContainerRepo: vi.fn(async () => undefined),
}));
vi.mock('../../../src/local/ecs-task-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createEcsRunState: vi.fn(() => ({ containers: [], entries: new Map() })),
  cleanupEcsRun: vi.fn(async () => undefined),
  runEcsTask: h.runEcsTask,
}));

const { createLocalRunTaskCommand } = await import('../../../src/cli/commands/local-run-task.js');
const { getLogger } = await import('../../../src/utils/logger.js');

const QUEUE_ARN = 'arn:aws:sqs:us-east-1:111111111111:S-Queue-8431';
const SECRET = 'read-back-secret-value-8431';
const SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:tok-AbCdEf';

const RECORD = {
  region: 'us-east-1',
  outputs: {},
  resources: {
    Queue: { physicalId: 'https://sqs/S-Queue', resourceType: 'AWS::SQS::Queue', properties: {} },
    Key: { physicalId: 'AKIA8431', resourceType: 'AWS::IAM::AccessKey', properties: {} },
    Nested: {
      physicalId: 'arn:aws:cloudformation:us-east-1:111111111111:stack/S-Nested/x',
      resourceType: 'AWS::CloudFormation::Stack',
      properties: {},
    },
    Cr: { physicalId: 'cr-8431', resourceType: 'Custom::Thing', properties: {} },
  },
};

/** A `--from-cfn-stack` provider answering `resolveAttribute` from `attrs`. */
function provider(attrs: Record<string, unknown>) {
  const reads: string[] = [];
  return {
    reads,
    label: '--from-cfn-stack',
    load: vi.fn(async () => RECORD),
    buildCrossStackResolver: vi.fn(async () => undefined),
    resolveTemplateSsmParameters: vi.fn(async () => ({ values: {}, secureStringLogicalIds: [] })),
    dispose: vi.fn(),
    resolveAttribute: vi.fn(async (logicalId: string, _t: string, _p: string, attribute: string) => {
      reads.push(`${logicalId}.${attribute}`);
      const value = attrs[`${logicalId}.${attribute}`];
      return value === undefined ? { reason: 'no such attribute' } : { value };
    }),
  };
}

type Container = Record<string, unknown>;
function template(tasks: Record<string, Container[]>, volumes: unknown[] = []) {
  return {
    Parameters: {},
    Resources: {
      Queue: { Type: 'AWS::SQS::Queue' },
      Key: { Type: 'AWS::IAM::AccessKey' },
      Nested: { Type: 'AWS::CloudFormation::Stack' },
      Cr: { Type: 'Custom::Thing' },
      ...Object.fromEntries(
        Object.entries(tasks).map(([id, containers]) => [
          id,
          {
            Type: 'AWS::ECS::TaskDefinition',
            Metadata: { 'aws:cdk:path': `S/${id}/Resource` },
            Properties: {
              Family: id,
              ContainerDefinitions: containers.map((c) => ({
                Name: 'app',
                Image: 'public.ecr.aws/docker/library/busybox:1.36',
                Essential: true,
                ...c,
              })),
              ...(volumes.length > 0 && { Volumes: volumes }),
            },
          },
        ])
      ),
    },
  };
}

const env = (e: Record<string, unknown>) =>
  Object.entries(e).map(([Name, Value]) => ({ Name, Value }));

let dir: string;
let logged: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdkd-8431-cmd-'));
  logged = [];
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    vi.spyOn(getLogger(), level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
  }
  h.runEcsTask.mockReset();
  h.runEcsTask.mockResolvedValue({
    state: { network: { networkName: 'n' } },
    exitCode: 0,
    essentialContainerName: undefined,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** Run `local run-task <target> --from-cfn-stack`; the refusal text, if it refused. */
async function run(target: string, extra: string[] = []): Promise<string | undefined> {
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const cmd = createLocalRunTaskCommand();
    cmd.exitOverride();
    await cmd.parseAsync(
      [target, '--no-interactive-overrides', '--region', 'us-east-1', '--from-cfn-stack', ...extra],
      { from: 'user' }
    );
    return exit.mock.calls.some((c) => c[0] === 1)
      ? [...errSpy.mock.calls.flat().map(String), ...logged].join('\n')
      : undefined;
  } finally {
    exit.mockRestore();
    errSpy.mockRestore();
  }
}

function ranContainer(): {
  environment: Record<string, string>;
  secrets: Array<{ name: string; valueFrom: string }>;
  resolvedDynamicReferenceKeys?: string[];
  warnings: string[];
  droppedSecretNames?: string[];
} {
  expect(h.runEcsTask).toHaveBeenCalledTimes(1);
  return (h.runEcsTask.mock.calls[0]![0] as { containers: never[] }).containers[0]!;
}

describe('local run-task --from-cfn-stack read-back, through the command (#8431)', () => {
  it('reads only the target task definition', async () => {
    const p = provider({ 'Queue.Arn': QUEUE_ARN, 'Queue.QueueName': 'S-Queue' });
    h.provider = p;
    h.template = template({
      TaskA: [{ Environment: env({ A_ARN: { 'Fn::GetAtt': ['Queue', 'Arn'] } }) }],
      TaskB: [{ Environment: env({ B_NAME: { 'Fn::GetAtt': ['Queue', 'QueueName'] } }) }],
    });
    expect(await run('S/TaskA')).toBeUndefined();
    expect(p.reads).toEqual(['Queue.Arn']);
    expect(ranContainer().environment['A_ARN']).toBe(QUEUE_ARN);
  });

  it.each([
    ['the container section', { app: { A_SECRET: 'local' } }],
    ['Parameters', { Parameters: { A_SECRET: 'local' } }],
    ['a null clear', { app: { A_SECRET: null } }],
  ])('a key an --env-vars override replaces (%s) is not read back', async (_n, overrides) => {
    const p = provider({ 'Queue.Arn': QUEUE_ARN, 'Key.SecretAccessKey': SECRET });
    h.provider = p;
    h.template = template({
      TaskA: [
        {
          Environment: env({
            A_ARN: { 'Fn::GetAtt': ['Queue', 'Arn'] },
            A_SECRET: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] },
          }),
        },
      ],
    });
    const file = join(dir, 'env.json');
    writeFileSync(file, JSON.stringify(overrides));
    expect(await run('S/TaskA', ['--env-vars', file])).toBeUndefined();
    expect(p.reads).toEqual(['Queue.Arn']);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('a Secrets entry an --env-vars override replaces is not read back', async () => {
    const p = provider({ 'Nested.Outputs.Tok': SECRET_ARN });
    h.provider = p;
    h.template = template({
      TaskA: [{ Secrets: [{ Name: 'TOK', ValueFrom: { 'Fn::GetAtt': ['Nested', 'Outputs.Tok'] } }] }],
    });
    const file = join(dir, 'env.json');
    writeFileSync(file, JSON.stringify({ app: { TOK: 'local' } }));
    expect(await run('S/TaskA', ['--env-vars', file])).toBeUndefined();
    expect(p.reads).toEqual([]);
  });

  it('a read-back secret-capable value is never built into a task role ARN, nor quoted', async () => {
    // Environment reads the output, so its value is in the read-back map; the
    // task role's Fn::Sub over the same output must not resolve from it.
    h.provider = provider({ 'Nested.Outputs.Role': SECRET });
    h.template = template({
      TaskA: [{ Environment: env({ R: { 'Fn::GetAtt': ['Nested', 'Outputs.Role'] } }) }],
    });
    (h.template['Resources'] as Record<string, { Properties: Record<string, unknown> }>)['TaskA']!
      .Properties['TaskRoleArn'] = { 'Fn::Sub': '${Nested.Outputs.Role}' };
    const refusal = await run('S/TaskA', ['--assume-task-role']);
    const runOpts = h.runEcsTask.mock.calls[0]?.[1];
    expect(
      `${refusal ?? ''}\n${logged.join('\n')}\n${JSON.stringify(runOpts ?? {})}`
    ).not.toContain(SECRET);
  });

  it.each([
    ['a credential attribute', { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] }, 'Key.SecretAccessKey'],
    ['a nested stack output', { 'Fn::GetAtt': ['Nested', 'Outputs.Tok'] }, 'Nested.Outputs.Tok'],
    ['a custom resource attribute', { 'Fn::GetAtt': ['Cr', 'Token'] }, 'Cr.Token'],
  ])('%s in Command is never read and refuses the run', async (_n, element, read) => {
    const p = provider({ [read]: SECRET });
    h.provider = p;
    h.template = template({ TaskA: [{ Command: ['sh', '-c', element] }] });
    const refusal = await run('S/TaskA');
    expect(p.reads).toEqual([]);
    expect(refusal).toContain(read.split('.')[0]);
    expect(h.runEcsTask).not.toHaveBeenCalled();
    expect(`${refusal}\n${logged.join('\n')}`).not.toContain(SECRET);
  });

  it.each([
    ['a nested stack output', { 'Fn::GetAtt': ['Nested', 'Outputs.Tok'] }, 'Nested.Outputs.Tok'],
    ['a custom resource attribute', { 'Fn::GetAtt': ['Cr', 'Token'] }, 'Cr.Token'],
    ['a credential attribute', { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] }, 'Key.SecretAccessKey'],
  ])('%s in Environment is passed value-less, logged nowhere', async (_n, value, read) => {
    h.provider = provider({ [read]: SECRET });
    h.template = template({ TaskA: [{ Environment: env({ TOK: value }) }] });
    expect(await run('S/TaskA')).toBeUndefined();
    const c = ranContainer();
    expect(c.environment['TOK']).toBe(SECRET);
    expect(c.resolvedDynamicReferenceKeys).toContain('TOK');
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it.each([
    ['a nested stack output', { 'Fn::GetAtt': ['Nested', 'Outputs.Tok'] }, 'Nested.Outputs.Tok'],
    ['a custom resource attribute', { 'Fn::GetAtt': ['Cr', 'Token'] }, 'Cr.Token'],
  ])('%s as a ValueFrom: used only as a Secrets Manager / SSM ARN', async (_n, value, read) => {
    h.provider = provider({ [read]: SECRET });
    h.template = template({ TaskA: [{ Secrets: [{ Name: 'TOK', ValueFrom: value }] }] });
    expect(await run('S/TaskA')).toBeUndefined();
    const c = ranContainer();
    expect(c.secrets).toEqual([]);
    expect(c.droppedSecretNames).toEqual(['TOK']);
    expect(c.warnings.join('\n')).toContain(`ValueFrom reads ${read}, which is or may be a secret`);
    expect([...c.warnings, ...logged].join('\n')).not.toContain(SECRET);

    h.runEcsTask.mockClear();
    h.provider = provider({ [read]: SECRET_ARN });
    expect(await run('S/TaskA')).toBeUndefined();
    expect(ranContainer().secrets).toEqual([{ name: 'TOK', valueFrom: SECRET_ARN }]);
  });

  it('a nested stack output in a volume Host.SourcePath refuses the run without the value', async () => {
    // The volume is not read back itself; an Environment entry reading the
    // same output brings the value in, and the path must still be refused.
    h.provider = provider({ 'Nested.Outputs.Dir': SECRET });
    h.template = template({ TaskA: [{ Environment: env({ DIR: { 'Fn::GetAtt': ['Nested', 'Outputs.Dir'] } }) }] }, [
      { Name: 'v', Host: { SourcePath: { 'Fn::GetAtt': ['Nested', 'Outputs.Dir'] } } },
    ]);
    const refusal = await run('S/TaskA');
    expect(refusal).toMatch(/Host\.SourcePath reads Nested\.Outputs\.Dir, which holds a secret/);
    expect(`${refusal}\n${logged.join('\n')}`).not.toContain(SECRET);
    expect(h.runEcsTask).not.toHaveBeenCalled();
  });
});
