import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8448: a pipe's SourceParameters / TargetParameters are compared.
// Real `cdkd drift`, real Pipes provider, a mocked Pipes client answering as
// DescribePipe did (us-east-1, 2026-12-17, a throwaway SQS -> SQS pipe): a
// source declaring nothing reads `{ SqsQueueParameters: { BatchSize: 10 } }`,
// a target declaring nothing `{}`, and a declared filter pattern and
// InputTemplate read back verbatim; an UpdatePipe merges the members it is sent.

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
// A header secret the template reads by full ARN (the security review's case).
const secretsSend = vi.hoisted(() =>
  vi.fn(async () => ({ SecretString: JSON.stringify({ token: 'hdr-plaintext-8448' }) }))
);
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]) => {
    logged.lines.push(args.map(String).join(' '));
  };
  const logger = {
    setLevel: vi.fn(),
    getLevel: () => 'info',
    debug: log,
    info: log,
    warn: log,
    error: log,
  };
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: vi.fn() };
    },
    clientsForRegion: () => ({}),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({
    clientsForRegion: () => ({ secretsManager: { send: secretsSend } }),
    secretsManager: { send: secretsSend },
  }),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
const saved = vi.hoisted(() => vi.fn());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: (...args: unknown[]) => saved(...args),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const registry = vi.hoisted(() => ({ provider: undefined as unknown }));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => registry.provider,
    getProviderFor: () => ({ provider: registry.provider, provisionedBy: 'sdk' }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({ readCurrentState: vi.fn(async () => undefined) })),
}));
vi.mock('../../../src/provisioning/write-only-properties.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});

const pipesSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-pipes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-pipes')>()),
  PipesClient: function PipesClient() {
    return { send: pipesSend, config: { region: async () => 'us-east-1' } };
  },
}));
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { clearWriteOnlyDriftPathsCache } from '../../../src/cli/commands/drift/baseline-keys.js';
import { PipesPipeProvider } from '../../../src/provisioning/providers/pipes-provider.js';
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';

type Bag = Record<string, unknown>;
const TYPE = 'AWS::Pipes::Pipe';
const NAME = 'p';
const ROLE = 'arn:aws:iam::000000000000:role/pipe';
const SRC = 'arn:aws:sqs:us-east-1:000000000000:src';
const TGT = 'arn:aws:sqs:us-east-1:000000000000:tgt';
const KINESIS = 'arn:aws:kinesis:us-east-1:000000000000:stream/s';
const PATTERN = '{ "body" : [ "a" ] }';
const TEMPLATE_TEXT = '{"x": <$.body>}';

/** What the live pipe holds, in DescribePipe's (SDK) shape. */
const live = vi.hoisted(() => ({ pipe: {} as Record<string, unknown>, modified: 1 }));

/** UpdatePipe as measured: each block's members sent are merged, `''` clears InputTemplate. */
function updatePipe(input: Bag): Bag {
  const pipe = live.pipe;
  for (const key of ['Description', 'DesiredState', 'Enrichment', 'Target', 'RoleArn'] as const) {
    if (input[key] !== undefined) pipe[key] = input[key];
  }
  const source = input['SourceParameters'] as Bag | undefined;
  if (source) {
    const current = { ...((pipe['SourceParameters'] as Bag | undefined) ?? {}) };
    for (const [block, value] of Object.entries(source)) {
      current[block] =
        block === 'FilterCriteria'
          ? structuredClone(value)
          : { ...((current[block] as Bag | undefined) ?? {}), ...structuredClone(value as Bag) };
    }
    pipe['SourceParameters'] = current;
  }
  const target = input['TargetParameters'] as Bag | undefined;
  if (target) {
    const current: Bag = { ...((pipe['TargetParameters'] as Bag | undefined) ?? {}), ...structuredClone(target) };
    if (current['InputTemplate'] === '') delete current['InputTemplate'];
    pipe['TargetParameters'] = current;
  }
  live.modified++;
  pipe['LastModifiedTime'] = new Date(live.modified * 1000);
  return { LastModifiedTime: new Date(live.modified * 1000) };
}

async function runDrift(args: string[]): Promise<string> {
  const original = process.stdout.write.bind(process.stdout);
  let out = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', '--state-bucket', 'b', '--region', 'us-east-1', ...args], {
      from: 'user',
    });
  } catch {
    // drift exits through the stubbed process.exit
  } finally {
    process.stdout.write = original;
  }
  return out;
}

const sent = (name: string) =>
  pipesSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Bag })
    .filter((cmd) => cmd.constructor.name === name)
    .map((cmd) => cmd.input);

let exitSpy: ReturnType<typeof vi.spyOn>;
const exitCode = (): number | undefined => {
  const calls = exitSpy.mock.calls;
  return calls.length === 0 ? 0 : (calls[calls.length - 1]![0] as number | undefined);
};
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path)).sort();
};

/** A template declaring both blocks, as CDK synthesizes it. */
const declaringTemplate = (): Bag => ({
  Name: NAME,
  RoleArn: ROLE,
  Source: SRC,
  Target: TGT,
  SourceParameters: {
    FilterCriteria: { Filters: [{ Pattern: PATTERN }] },
    SqsQueueParameters: { BatchSize: 5 },
  },
  TargetParameters: { InputTemplate: TEMPLATE_TEXT },
});
const bareTemplate = (): Bag => ({ Name: NAME, Description: 'd', RoleArn: ROLE, Source: SRC, Target: TGT });

/** The live pipe for `template`, AWS defaults filled as measured. */
function liveFor(template: Bag): Bag {
  const source = structuredClone((template['SourceParameters'] as Bag | undefined) ?? {});
  const sqs = { BatchSize: 10, ...((source['SqsQueueParameters'] as Bag | undefined) ?? {}) };
  return {
    Name: NAME,
    ...(template['Description'] !== undefined && { Description: template['Description'] }),
    Arn: `arn:aws:pipes:us-east-1:000000000000:pipe/${NAME}`,
    Source: template['Source'],
    Target: template['Target'],
    RoleArn: ROLE,
    DesiredState: 'RUNNING',
    CurrentState: 'RUNNING',
    SourceParameters: { ...source, SqsQueueParameters: { ...sqs, MaximumBatchingWindowInSeconds: 0 } },
    TargetParameters: structuredClone((template['TargetParameters'] as Bag | undefined) ?? {}),
    EnrichmentParameters: {},
    Tags: {},
    CreationTime: new Date(0),
    LastModifiedTime: new Date(live.modified * 1000),
  };
}

function stack(resource: ResourceState) {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { P: resource },
      outputs: {},
      lastModified: 0,
    } as StackState,
    etag: '"etag-1"',
  };
}

const templateRecord = (properties: Bag): ResourceState => ({
  physicalId: NAME,
  resourceType: TYPE,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});

/** A record as the SDK route's deploy captures it: the read now, stamped. */
async function captured(properties: Bag): Promise<ResourceState> {
  const provider = registry.provider as PipesPipeProvider;
  const record: ResourceState = {
    ...templateRecord(properties),
    observedProperties: (await provider.readCurrentState(NAME, 'P', TYPE)) as Bag,
  };
  stampCcUnsetKeysAtCapture(record, provider);
  pipesSend.mockClear();
  return record;
}

const liveSource = () => live.pipe['SourceParameters'] as Bag;
const liveTarget = () => live.pipe['TargetParameters'] as Bag;

beforeEach(() => {
  logged.lines.length = 0;
  live.modified = 1;
  live.pipe = liveFor(declaringTemplate());
  clearWriteOnlyDriftPathsCache();
  registry.provider = new PipesPipeProvider({ sleep: async () => undefined });
  saved.mockReset().mockResolvedValue('"etag-2"');
  pipesSend.mockReset().mockImplementation(async (cmd: { constructor: { name: string }; input: Bag }) => {
    switch (cmd.constructor.name) {
      case 'DescribePipeCommand':
        return structuredClone(live.pipe);
      case 'UpdatePipeCommand':
        return updatePipe(cmd.input);
      default:
        return {};
    }
  });
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

describe("a pipe's parameter blocks on drift (go-to-k/cdkd#8448)", () => {
  for (const label of ['a template baseline', 'an observed baseline'] as const) {
    const record = async (template: Bag) =>
      label === 'a template baseline' ? templateRecord(template) : await captured(template);

    it(`${label}: nothing changed is clean, AWS-filled defaults included`, async () => {
      mockGetState.mockResolvedValue(stack(await record(declaringTemplate())));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it(`${label}: a pipe declaring neither block is clean`, async () => {
      live.pipe = liveFor(bareTemplate());
      mockGetState.mockResolvedValue(stack(await record(bareTemplate())));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it(`${label}: a batch size, filter and input template changed out of band are drift`, async () => {
      const resource = await record(declaringTemplate());
      (liveSource()['SqsQueueParameters'] as Bag)['BatchSize'] = 3;
      liveSource()['FilterCriteria'] = { Filters: [{ Pattern: '{"body":["b"]}' }] };
      liveTarget()['InputTemplate'] = 'other';
      mockGetState.mockResolvedValue(stack(resource));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([
        'SourceParameters.FilterCriteria.Filters',
        'SourceParameters.SqsQueueParameters.BatchSize',
        'TargetParameters.InputTemplate',
      ]);
    });

    it(`${label}: the revert puts the batch size and input template back`, async () => {
      const resource = await record(declaringTemplate());
      (liveSource()['SqsQueueParameters'] as Bag)['BatchSize'] = 3;
      liveTarget()['InputTemplate'] = 'other';
      mockGetState.mockResolvedValue(stack(resource));
      await runDrift(['--revert', '--yes']);
      const [update] = sent('UpdatePipeCommand');
      expect((update?.['SourceParameters'] as Bag)['SqsQueueParameters']).toMatchObject({ BatchSize: 5 });
      expect(update?.['TargetParameters']).toMatchObject({ InputTemplate: TEMPLATE_TEXT });
      expect((liveSource()['SqsQueueParameters'] as Bag)['BatchSize']).toBe(5);
      expect(liveTarget()['InputTemplate']).toBe(TEMPLATE_TEXT);
      expect(exitCode()).toBe(0);
    });
  }

  it('an observed baseline: a filter added out of band to a source declaring none is drift', async () => {
    live.pipe = liveFor(bareTemplate());
    const resource = await captured(bareTemplate());
    liveSource()['FilterCriteria'] = { Filters: [{ Pattern: PATTERN }] };
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['SourceParameters.FilterCriteria']);
  });

  it('an undeclared TargetParameters captured empty and set later is drift, and --revert clears it (#9286)', async () => {
    live.pipe = liveFor(bareTemplate());
    const resource = await captured(bareTemplate());
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    liveTarget()['InputTemplate'] = 'added';
    expect(driftedPaths(await runDrift(['--json'])).join()).toContain('TargetParameters');
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(exitCode()).toBe(0);
    expect(liveTarget()['InputTemplate'] ?? '').toBe('');
  });

  for (const label of ['a template baseline', 'an observed baseline'] as const) {
    it(`${label}: a Description-only revert of a pipe declaring neither block leaves both as AWS holds them`, async () => {
      live.pipe = liveFor(bareTemplate());
      liveSource()['FilterCriteria'] = { Filters: [{ Pattern: PATTERN }] };
      liveTarget()['InputTemplate'] = TEMPLATE_TEXT;
      const before = { source: structuredClone(liveSource()), target: structuredClone(liveTarget()) };
      const resource =
        label === 'a template baseline' ? templateRecord(bareTemplate()) : await captured(bareTemplate());
      live.pipe['Description'] = 'changed';
      mockGetState.mockResolvedValue(stack(resource));
      await runDrift(['--revert', '--yes']);
      expect(sent('UpdatePipeCommand')).toHaveLength(1);
      expect(live.pipe['Description']).toBe('d');
      expect(liveSource()).toEqual(before.source);
      expect(liveTarget()).toEqual(before.target);
      expect(exitCode()).toBe(0);
    });
  }

  it("a template baseline: an AWS default the template does not declare is not drift", async () => {
    mockGetState.mockResolvedValue(stack(templateRecord(declaringTemplate())));
    (liveSource()['SqsQueueParameters'] as Bag)['MaximumBatchingWindowInSeconds'] = 7;
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('a Kinesis starting timestamp is compared as an instant, and a different one is drift', async () => {
    const template: Bag = {
      ...bareTemplate(),
      Source: KINESIS,
      SourceParameters: {
        KinesisStreamParameters: { StartingPosition: 'AT_TIMESTAMP', StartingPositionTimestamp: '2026-12-01T00:00:00Z' },
      },
    };
    live.pipe = {
      ...liveFor(bareTemplate()),
      Source: KINESIS,
      SourceParameters: {
        KinesisStreamParameters: {
          BatchSize: 10,
          StartingPosition: 'AT_TIMESTAMP',
          StartingPositionTimestamp: new Date('2026-12-01T00:00:00Z'),
        },
      },
    };
    mockGetState.mockResolvedValue(stack(templateRecord(template)));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    mockGetState.mockResolvedValue(stack(await captured(template)));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    (
      (live.pipe['SourceParameters'] as Bag)['KinesisStreamParameters'] as Bag
    )['StartingPositionTimestamp'] = new Date('2026-12-02T00:00:00Z');
    mockGetState.mockResolvedValue(stack(templateRecord(template)));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([
      'SourceParameters.KinesisStreamParameters.StartingPositionTimestamp',
    ]);
  });
});

describe('a pipe baseline captured before the read returned the blocks (go-to-k/cdkd#8448)', () => {
  const legacy = async (template: Bag): Promise<ResourceState> => {
    const record = await captured(template);
    const observed = structuredClone(record.observedProperties) as Bag;
    delete observed['SourceParameters'];
    delete observed['TargetParameters'];
    return { ...record, observedProperties: observed };
  };

  it('clean, and a Description-only revert leaves both blocks as AWS holds them', async () => {
    const resource = await legacy(declaringTemplate());
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    const before = { source: structuredClone(liveSource()), target: structuredClone(liveTarget()) };
    live.pipe['Description'] = 'changed';
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    expect(live.pipe['Description']).toBe('');
    expect(liveSource()).toEqual(before.source);
    expect(liveTarget()).toEqual(before.target);
    expect(exitCode()).toBe(0);
  });
});

describe('a secret a pipe template reads into TargetParameters (go-to-k/cdkd#8448)', () => {
  const REF =
    '{{resolve:secretsmanager:arn:aws:secretsmanager:us-east-1:000000000000:secret:hdr-AbCdEf:SecretString:token::}}';
  const PLAINTEXT = /hdr-plaintext-8448|other-plaintext-8448/;
  const template = (): Bag => ({
    ...bareTemplate(),
    TargetParameters: { HttpParameters: { HeaderParameters: { Authorization: REF } } },
  });
  const liveHeader = (value: string) => {
    live.pipe = liveFor(bareTemplate());
    live.pipe['TargetParameters'] = { HttpParameters: { HeaderParameters: { Authorization: value } } };
  };
  const everything = (out: string) =>
    out + logged.lines.join('\n') + JSON.stringify(saved.mock.calls) + JSON.stringify(pipesSend.mock.calls.filter(([c]) => c.constructor.name !== 'UpdatePipeCommand'));

  it('AWS holding the resolved value is clean, and nothing prints it', async () => {
    liveHeader('hdr-plaintext-8448');
    mockGetState.mockResolvedValue(stack(templateRecord(template())));
    const out = await runDrift(['--json']);
    expect(driftedPaths(out)).toEqual([]);
    expect(everything(out)).not.toMatch(PLAINTEXT);
  });

  it('another value is drift, masked, and the revert sends the resolved value', async () => {
    liveHeader('other-plaintext-8448');
    mockGetState.mockResolvedValue(stack(templateRecord(template())));
    const out = await runDrift(['--json']);
    expect(driftedPaths(out)).toEqual(['TargetParameters.HttpParameters.HeaderParameters.Authorization']);
    expect(everything(out)).not.toMatch(PLAINTEXT);
    exitSpy.mockClear();
    await runDrift(['--revert', '--yes']);
    const [update] = sent('UpdatePipeCommand');
    expect(JSON.stringify(update?.['TargetParameters'])).toContain('hdr-plaintext-8448');
    expect(JSON.stringify(update)).not.toContain('{{resolve:');
    expect(logged.lines.join('\n') + JSON.stringify(saved.mock.calls)).not.toMatch(PLAINTEXT);
  });
});

describe('a create-only SourceParameters member on drift (go-to-k/cdkd#8448 review)', () => {
  const kinesisTemplate = (): Bag => ({
    ...bareTemplate(),
    Source: KINESIS,
    SourceParameters: { KinesisStreamParameters: { StartingPosition: 'LATEST', BatchSize: 10 } },
  });
  const kinesisLive = (position: string) => {
    live.pipe = {
      ...liveFor(bareTemplate()),
      Source: KINESIS,
      SourceParameters: { KinesisStreamParameters: { StartingPosition: position, BatchSize: 10 } },
    };
  };

  for (const label of ['a template baseline', 'an observed baseline'] as const) {
    it(`${label}: reported, and its revert refused before any write, naming the member`, async () => {
      kinesisLive('LATEST');
      const resource =
        label === 'a template baseline' ? templateRecord(kinesisTemplate()) : await captured(kinesisTemplate());
      kinesisLive('TRIM_HORIZON');
      mockGetState.mockResolvedValue(stack(resource));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([
        'SourceParameters.KinesisStreamParameters.StartingPosition',
      ]);
      exitSpy.mockClear();
      await runDrift(['--revert', '--yes']);
      expect(sent('UpdatePipeCommand')).toEqual([]);
      const text = logged.lines.join('\n');
      expect(text).toContain('SourceParameters.KinesisStreamParameters.StartingPosition is create-only');
      expect(text).toContain('a drift revert never replaces');
      expect(text).not.toMatch(/please report/i);
      expect(exitCode()).not.toBe(0);
    });
  }

  it('an observed baseline: self-managed Kafka and ECS subnet lists reordered by AWS are no drift', async () => {
    const sg = ['sg-2', 'sg-1'];
    const template: Bag = {
      ...bareTemplate(),
      Source: 'smk://b1.example:9092',
      SourceParameters: {
        SelfManagedKafkaParameters: {
          TopicName: 't',
          AdditionalBootstrapServers: ['b3.example:9092', 'b2.example:9092'],
          Vpc: { Subnets: ['subnet-b', 'subnet-a'], SecurityGroup: sg },
        },
      },
    };
    live.pipe = {
      ...liveFor(bareTemplate()),
      Source: 'smk://b1.example:9092',
      SourceParameters: structuredClone(template['SourceParameters']),
    };
    const resource = await captured(template);
    const kafka = (live.pipe['SourceParameters'] as Bag)['SelfManagedKafkaParameters'] as Bag;
    kafka['AdditionalBootstrapServers'] = ['b2.example:9092', 'b3.example:9092'];
    kafka['Vpc'] = { Subnets: ['subnet-a', 'subnet-b'], SecurityGroup: ['sg-1', 'sg-2'] };
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });
});
