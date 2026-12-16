/**
 * go-to-k/cdkd#8431: cdkd's own `local run-task`, `invoke`, `start-api` and
 * `invoke-agentcore` read an `Fn::GetAtt` the `--from-cfn-stack` record does
 * not carry back from the deployed resource, through the provider's
 * `resolveAttribute` (cdk-local's `prefetchStateAttributes` /
 * `prefetchEcsStateAttributes`, go-to-k/cdk-local#1073).
 *
 * Generated over every entry point (each one's own input selection is driven,
 * never the core): the read-back value is substituted; the read runs on the
 * provider that loaded the record, before it is disposed; a credential
 * attribute is never read back where it would land on the `docker run` argv
 * (`run-task` reads it and passes it value-less); an `--env-vars`-overridden
 * key is not read; a failed read names its cause; a provider without
 * `resolveAttribute` (`--from-state`) sees the record unchanged.
 *
 * The providers are fakes; the substitution, the resolvers and cdk-local's
 * helpers run unmocked.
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

import { setActiveWorkloadAwsWiring, setAwsEmulatorServiceRouting, type WorkloadAwsWiring } from 'cdk-local/internal';
import { resolveInvokeTemplateEnv } from '../../../src/cli/commands/local-invoke/command.js';
import {
  buildContainerSpec,
  loadStateForRoutedStacks,
} from '../../../src/cli/commands/local-start-api.js';
import {
  buildContainerEnv,
  resolveFromS3BucketIntrinsic,
} from '../../../src/cli/commands/local-invoke-agentcore.js';
import { buildEcsImageResolutionContext } from '../../../src/cli/commands/local-run-task/image-context.js';
import { applyPerContainerNames } from '../../../src/cli/commands/local-run-task/per-container.js';
import { resolveEcsTaskTarget } from '../../../src/local/ecs-task-resolver.js';
import { isSecretAttributeRead } from '../../../src/local/state-attribute-readback.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { DiscoveredRoute } from '../../../src/local/route-discovery.js';
import { getLogger } from '../../../src/utils/logger.js';

const QUEUE_ARN = 'arn:aws:sqs:us-east-1:111111111111:S-Queue-8431';
const SECRET = 'read-back-secret-8431';

/** What `ListStackResources` gives: physical IDs, no attributes. */
const RESOURCES = {
  Queue: {
    physicalId: 'https://sqs.us-east-1.amazonaws.com/111111111111/S-Queue-8431',
    resourceType: 'AWS::SQS::Queue',
    properties: {},
  },
  Key: { physicalId: 'AKIA8431', resourceType: 'AWS::IAM::AccessKey', properties: {} },
  Fn: { physicalId: 'S-Fn-8431', resourceType: 'AWS::Lambda::Function', properties: {} },
  Runtime: { physicalId: 'rt-8431', resourceType: 'AWS::BedrockAgentCore::Runtime', properties: {} },
};

const GETATT_QUEUE = { 'Fn::GetAtt': ['Queue', 'Arn'] };
const GETATT_SECRET = { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] };

type Read = [logicalId: string, type: string, physicalId: string, attribute: string];

/**
 * A `--from-cfn-stack` provider whose `resolveAttribute` answers from
 * `attrs`; `readback: false` stands for `--from-state` (no `resolveAttribute`).
 * `reads` records each call with whether the provider was disposed by then.
 */
function provider(
  opts: {
    attrs?: Record<string, unknown>;
    fail?: string;
    readback?: boolean;
    deployedEnv?: Record<string, string>;
    resources?: Record<string, unknown>;
  } = {}
) {
  const reads: Array<{ read: Read; disposed: boolean }> = [];
  let disposed = false;
  const p = {
    label: '--from-cfn-stack',
    load: vi.fn(async () => ({
      region: 'us-east-1',
      outputs: {},
      resources: opts.resources ?? RESOURCES,
    })),
    buildCrossStackResolver: vi.fn(async () => undefined),
    resolveTemplateSsmParameters: vi.fn(async () => ({ values: {}, secureStringLogicalIds: [] })),
    dispose: vi.fn(() => {
      disposed = true;
    }),
    resolveDeployedFunctionEnv: vi.fn(async () => opts.deployedEnv),
    reads,
    ...(opts.readback !== false && {
      resolveAttribute: vi.fn(async (...read: Read) => {
        reads.push({ read, disposed });
        if (opts.fail) return { reason: opts.fail };
        const value = opts.attrs?.[`${read[0]}.${read[3]}`];
        return value === undefined ? { reason: 'no such attribute' } : { value };
      }),
    }),
  };
  return p;
}

function stack(resources: Record<string, unknown>): StackInfo {
  return {
    stackName: 'S',
    displayName: 'S',
    artifactId: 'S',
    region: 'us-east-1',
    dependencyNames: [],
    template: {
      Resources: {
        Queue: { Type: 'AWS::SQS::Queue', Properties: {} },
        Key: { Type: 'AWS::IAM::AccessKey', Properties: {} },
        ...resources,
      },
    },
  } as unknown as StackInfo;
}

const fnStack = (env: Record<string, unknown>) =>
  stack({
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
  });

const taskStack = (containers: Array<{ name: string; env: Record<string, unknown> }>) =>
  stack({
    Task: {
      Type: 'AWS::ECS::TaskDefinition',
      Properties: {
        ContainerDefinitions: containers.map((c) => ({
          Name: c.name,
          Image: 'public.ecr.aws/docker/library/busybox:latest',
          Environment: Object.entries(c.env).map(([Name, Value]) => ({ Name, Value })),
        })),
      },
    },
  });

let workDir: string;
let warnings: string[];
beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'cdkd-8431-'));
  warnings = [];
  vi.spyOn(getLogger(), 'warn').mockImplementation((m: unknown) => {
    warnings.push(String(m));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workDir, { recursive: true, force: true });
  stateSource.createLocalStateProvider.mockReset();
  setActiveWorkloadAwsWiring(undefined);
  setAwsEmulatorServiceRouting(undefined);
});

// --- entry points --------------------------------------------------------

interface Outcome {
  env: Record<string, string>;
  /** Keys passed value-less (`-e KEY`), never `KEY=<value>` on the argv. */
  offArgv: string[];
}

async function invoke(
  p: ReturnType<typeof provider>,
  env: Record<string, unknown>,
  envVars?: Record<string, string>
): Promise<Outcome> {
  stateSource.createLocalStateProvider.mockReturnValue(p);
  const s = fnStack(env);
  let file: string | undefined;
  if (envVars) {
    file = join(workDir, 'env.json');
    writeFileSync(file, JSON.stringify({ Fn: envVars }));
  }
  const out = await resolveInvokeTemplateEnv(
    { logicalId: 'Fn', resource: s.template.Resources!['Fn'], stack: s } as never,
    { fromState: false, fromCfnStack: true, statePrefix: 'cdkd', envVars: file } as never
  );
  return { env: out.env, offArgv: [...out.sensitiveEnvKeys] };
}

async function startApi(
  p: ReturnType<typeof provider>,
  env: Record<string, unknown>,
  envVars?: Record<string, string>
): Promise<Outcome> {
  stateSource.createLocalStateProvider.mockReturnValue(p);
  const overrides = envVars ? ({ Fn: envVars } as never) : undefined;
  const route = { lambdaLogicalId: 'Fn', apiStackName: 'S' } as unknown as DiscoveredRoute;
  const bundles = await loadStateForRoutedStacks(
    [fnStack(env)],
    [route],
    [],
    { fromState: false, fromCfnStack: true } as never,
    [],
    overrides
  );
  // The authorizers' record stays the loaded one: the read-back copy is env-only.
  expect(bundles.get('S')?.state.resources).toBe(RESOURCES);
  const built = await buildContainerSpec({
    logicalId: 'Fn',
    stacks: [fnStack(env)],
    overrides,
    assumeRole: undefined,
    containerHost: '127.0.0.1',
    stsRegion: undefined,
    inlineTmpDirs: new Set([workDir]),
    layerTmpDirs: new Set(),
    stateByStack: bundles,
    skipPull: true,
  });
  return { env: built.env, offArgv: [...(built.sensitiveEnvKeys ?? [])] };
}

async function invokeAgentCore(
  p: ReturnType<typeof provider>,
  env: Record<string, unknown>,
  envVars?: Record<string, string>
): Promise<Outcome> {
  let file: string | undefined;
  if (envVars) {
    file = join(workDir, 'env.json');
    writeFileSync(file, JSON.stringify({ Runtime: envVars }));
  }
  const loaded = await p.load();
  const out = await buildContainerEnv(
    {
      logicalId: 'Runtime',
      environmentVariables: env,
      resource: { Type: 'AWS::BedrockAgentCore::Runtime', Properties: {} },
      stack: { stackName: 'S', region: 'us-east-1' },
    } as never,
    { envVars: file } as never,
    undefined,
    undefined,
    p as never,
    loaded as never,
    undefined
  );
  p.dispose();
  return { env: out.env, offArgv: [...out.sensitiveEnvKeys] };
}

async function runTask(
  p: ReturnType<typeof provider>,
  env: Record<string, unknown>
): Promise<Outcome> {
  const s = taskStack([{ name: 'app', env }]);
  const { context } = await buildEcsImageResolutionContext(s, p as never, {
    fromCfnStack: true,
  } as never, 'Task');
  p.dispose();
  const task = resolveEcsTaskTarget('Task', [s], context);
  const c = task.containers[0]!;
  for (const w of c.warnings ?? []) warnings.push(w);
  return { env: c.environment, offArgv: [...(c.resolvedDynamicReferenceKeys ?? [])] };
}

/**
 * Per command: whether a credential attribute is read back, and whether the
 * variable then reaches the container (value-less) or is dropped.
 */
const ENTRY_POINTS = [
  ['local invoke', invoke, { reads: false, delivered: true }],
  ['local start-api', startApi, { reads: false, delivered: true }],
  ['local invoke-agentcore', invokeAgentCore, { reads: false, delivered: false }],
  ['local run-task', runTask, { reads: true, delivered: true }],
] as const;

describe('every entry point reads an uncaptured Fn::GetAtt back (#8431)', () => {
  it('covers the four cdkd-owned commands (population floor)', () => {
    expect(ENTRY_POINTS).toHaveLength(4);
  });

  it.each(ENTRY_POINTS)('%s: substitutes the read-back value, read before dispose', async (_n, run) => {
    const p = provider({ attrs: { 'Queue.Arn': QUEUE_ARN } });
    const out = await run(p, { QUEUE_ARN: GETATT_QUEUE, QUEUE_URL: { Ref: 'Queue' } });
    expect(out.env['QUEUE_ARN']).toBe(QUEUE_ARN);
    expect(out.env['QUEUE_URL']).toBe(RESOURCES.Queue.physicalId);
    expect(p.reads).toEqual([
      { read: ['Queue', 'AWS::SQS::Queue', RESOURCES.Queue.physicalId, 'Arn'], disposed: false },
    ]);
    // An ARN read back is not a secret: nothing moved off the argv.
    expect(out.offArgv).not.toContain('QUEUE_ARN');
    // The deployed function's env is not consulted for a key the read resolved.
    expect(p.resolveDeployedFunctionEnv).not.toHaveBeenCalled();
  });

  it.each(ENTRY_POINTS)(
    '%s: a credential attribute never reaches the docker argv',
    async (_n, run, expected) => {
      const p = provider({ attrs: { 'Key.SecretAccessKey': SECRET }, deployedEnv: { KEY: SECRET } });
      const out = await run(p, { KEY: GETATT_SECRET });
      // `invoke` / `start-api` fill it from the deployed function, value-less;
      // `invoke-agentcore` has no such fallback and drops it; run-task reads it
      // and its resolver passes it value-less.
      expect(p.reads.map((r) => r.read[3])).toEqual(expected.reads ? ['SecretAccessKey'] : []);
      if (expected.delivered) {
        expect(out.env['KEY']).toBe(SECRET);
        expect(out.offArgv).toContain('KEY');
      } else {
        expect(out.env).not.toHaveProperty('KEY');
      }
      expect(warnings.join('\n')).not.toContain(SECRET);
    }
  );

  it.each(ENTRY_POINTS.filter(([n]) => n !== 'local run-task'))(
    '%s: an --env-vars-overridden key is not read back',
    async (_n, run) => {
      const p = provider({ attrs: { 'Queue.Arn': QUEUE_ARN } });
      const out = await run(p, { QUEUE_ARN: GETATT_QUEUE }, { QUEUE_ARN: 'local-value' });
      expect(out.env['QUEUE_ARN']).toBe('local-value');
      expect(p.reads).toEqual([]);
    }
  );

  it.each(ENTRY_POINTS)('%s: a failed read names its cause in the drop warning', async (_n, run) => {
    const p = provider({ fail: 'Cloud Control GetResource failed: AccessDenied' });
    const out = await run(p, { QUEUE_ARN: GETATT_QUEUE });
    expect(out.env).not.toHaveProperty('QUEUE_ARN');
    expect(warnings.join('\n')).toContain(
      'reading it from the deployed resource failed: Cloud Control GetResource failed: AccessDenied'
    );
  });

  it.each(ENTRY_POINTS)('%s: --from-state (no resolveAttribute) is unchanged', async (_n, run) => {
    const p = provider({ readback: false });
    const out = await run(p, { QUEUE_ARN: GETATT_QUEUE });
    expect(out.env).not.toHaveProperty('QUEUE_ARN');
    expect(warnings.join('\n')).not.toContain('reading it from the deployed resource failed');
  });
});

describe('local invoke-agentcore fromS3 bucket (#8431)', () => {
  const resolved = (bucketIntrinsic: unknown) =>
    ({
      logicalId: 'Runtime',
      stack: stack({}),
      codeArtifact: { s3Source: { bucketIntrinsic, key: 'k.zip' } },
    }) as never as Parameters<typeof resolveFromS3BucketIntrinsic>[0];

  it('a bucket name read back through Fn::GetAtt resolves', async () => {
    const p = provider({ attrs: { 'Queue.QueueName': 'bucket-8431' } });
    const r = resolved({ 'Fn::GetAtt': ['Queue', 'QueueName'] });
    await resolveFromS3BucketIntrinsic(r, p as never, (await p.load()) as never, undefined);
    expect((r as { codeArtifact: { s3Source: { bucket?: string } } }).codeArtifact.s3Source.bucket).toBe(
      'bucket-8431'
    );
  });

  it('a credential attribute is never read back as a bucket name', async () => {
    const p = provider({ attrs: { 'Key.SecretAccessKey': SECRET } });
    await expect(
      resolveFromS3BucketIntrinsic(resolved(GETATT_SECRET), p as never, (await p.load()) as never, undefined)
    ).rejects.toThrow(/Code\.S3\.Bucket intrinsic/);
    expect(p.reads).toEqual([]);
  });
});

describe('local run-task mixed mode reads on the workload provider (#8431)', () => {
  const MIXED = {
    mode: 'forward',
    env: {},
    scrubEnvKeys: [],
    mounts: [],
    loopbackPorts: [],
    probeHealth: true,
    dispose: () => {},
    mixed: {
      realServices: ['SQS'],
      emulatorCredentials: { accessKeyId: 'EMULATORKEY000000000', secretAccessKey: 'e' },
      emulatorEndpoint: { url: 'https://127.0.0.1:9381', hostname: '127.0.0.1', port: 9381, loopback: true },
      resignPort: 47297,
      resignEndpoint: 'https://127.0.0.1:47297',
      resignConfigHostPath: '/tmp/x/resign.json',
      emulatorClientOverride: { endpoint: 'https://127.0.0.1:9381' },
    },
  } as WorkloadAwsWiring;

  it('a container routed apart reads its GetAtt on ITS provider; the base reads only the shared containers', async () => {
    setActiveWorkloadAwsWiring(MIXED);
    setAwsEmulatorServiceRouting({
      realServices: ['SQS'],
      override: { endpoint: 'https://127.0.0.1:9381' },
      envOverrides: { real: { AWS_ENDPOINT_URL_SQS: 'real-aws' } },
    });
    // Distinct attributes, so each provider's reads name its own containers'.
    const s = taskStack([
      { name: 'real', env: { QUEUE_ARN: GETATT_QUEUE } },
      { name: 'emu', env: { QUEUE_NAME: { 'Fn::GetAtt': ['Queue', 'QueueName'] } } },
    ]);
    const base = provider({ attrs: { 'Queue.QueueName': 'S-Queue-emu' } });
    const own = provider({ attrs: { 'Queue.Arn': QUEUE_ARN } });
    stateSource.createLocalStateProvider.mockReturnValue(own);

    const { context } = await buildEcsImageResolutionContext(s, base as never, {
      fromCfnStack: true,
    } as never, 'Task');
    const task = resolveEcsTaskTarget('Task', [s], context);
    await applyPerContainerNames(task, 'Task', [s], s as never, { fromCfnStack: true } as never, context);

    const env = Object.fromEntries(task.containers.map((c) => [c.name, c.environment]));
    expect(env).toEqual({ real: { QUEUE_ARN }, emu: { QUEUE_NAME: 'S-Queue-emu' } });
    // Each provider reads only its own containers' attribute, before its dispose.
    expect(base.reads.map((r) => [r.read[3], r.disposed])).toEqual([['QueueName', false]]);
    expect(own.reads.map((r) => [r.read[3], r.disposed])).toEqual([['Arn', false]]);
    expect(own.dispose).toHaveBeenCalledTimes(1);
  });
});

describe('isSecretAttributeRead', () => {
  it.each([
    ['AWS::IAM::AccessKey', 'SecretAccessKey', true],
    ['AWS::IVS::StreamKey', 'Value', true],
    ['Custom::Thing', 'DbPassword', true],
    ['AWS::SecretsManager::Secret', 'SecretArn', false],
    ['AWS::SQS::Queue', 'Arn', false],
  ])('%s.%s -> %s', (type, attr, expected) => {
    expect(isSecretAttributeRead(type, attr)).toBe(expected);
  });
});
