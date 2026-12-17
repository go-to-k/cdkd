import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResourceState, StackState } from '../../../src/types/state.js';

// go-to-k/cdkd#8510: a MicroVM image's build configuration is compared. Real
// `cdkd drift`, real MicroVM image provider, a mocked lambda-microvms client
// answering as AWS did (us-east-1, 2026-12-17, a throwaway image):
// GetMicrovmImageVersion on the active version returns every build member; a
// declared `BaseImageVersion: '4'` reads back `4.3`; an omitted logging,
// egress connector, CPU and memory are filled in; an undeclared hook group
// reads back `{}`; a declared alias ARN reads back as its key ARN; an
// UpdateMicrovmImage builds a new version from the request alone.

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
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
const microvmSend = vi.hoisted(() => vi.fn());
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
    clientsForRegion: () => ({}),
    lambdaMicrovms: { send: microvmSend, config: { region: async () => 'us-east-1' } },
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
const kmsSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-kms', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-kms')>()),
  KMSClient: function KMSClient() {
    return { send: kmsSend, destroy: () => undefined };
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
import { LambdaMicrovmImageProvider } from '../../../src/provisioning/providers/lambda-microvm-image-provider.js';
import { stampCcUnsetKeysAtCapture } from '../../../src/provisioning/cc-unset-at-capture.js';

type Bag = Record<string, unknown>;
const TYPE = 'AWS::Lambda::MicrovmImage';
const ARN = 'arn:aws:lambda:us-east-1:000000000000:microvm-image:img';
const BASE = 'arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1';
const ROLE = 'arn:aws:iam::000000000000:role/build';
const URI = 's3://bucket/artifact.zip';
const EGRESS =
  'arn:aws:lambda:us-east-1:aws:network-connector:aws-network-connector:INTERNET_EGRESS';
const KEY = 'arn:aws:kms:us-east-1:000000000000:key/54a350f2-f2e7-4fed-8299-a5dca1e1a7ab';
const OTHER_KEY = 'arn:aws:kms:us-east-1:000000000000:key/99999999-f2e7-4fed-8299-a5dca1e1a7ab';
const ALIAS = 'arn:aws:kms:us-east-1:000000000000:alias/img';

/** The live image: its active version's build configuration (SDK shape) and tags. */
const live = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  version: 1,
  state: 'UPDATED',
  tags: {} as Record<string, string>,
}));

/** What AWS holds after building `request` (measured fills, above). */
function built(request: Bag): Bag {
  const out: Bag = {};
  for (const [k, v] of Object.entries(request)) {
    if (k !== 'imageIdentifier' && k !== 'clientToken' && k !== 'name' && k !== 'tags') {
      out[k] = structuredClone(v);
    }
  }
  const version = request['baseImageVersion'];
  if (typeof version === 'string' && version.includes('.')) {
    throw new Error(`Invalid baseMicroVMImageVersion: ${version}. Expected a single major version number`);
  }
  out['baseImageVersion'] = version === undefined || version === '4' ? '4.3' : `${version}.1`;
  out['logging'] ??= { cloudWatch: { logGroup: '/aws/lambda-microvms/img' } };
  out['egressNetworkConnectors'] ??= [EGRESS];
  out['cpuConfigurations'] ??= [{ architecture: 'ARM_64' }];
  out['resources'] ??= [{ minimumMemoryInMiB: 2048 }];
  const hooks = out['hooks'] as Bag | undefined;
  if (hooks !== undefined) {
    hooks['microvmHooks'] ??= {};
    hooks['microvmImageHooks'] ??= {};
  }
  if (out['kmsKeyIdentifier'] === ALIAS) out['kmsKeyIdentifier'] = KEY;
  const env = out['environmentVariables'] as Bag | undefined;
  if (env !== undefined && Object.keys(env).length === 0) delete out['environmentVariables'];
  return out;
}

/** A template as CDK synthesizes it, every optional member declared. */
const template = (): Bag => ({
  Name: 'img',
  BaseImageArn: BASE,
  BaseImageVersion: '4',
  BuildRoleArn: ROLE,
  CodeArtifact: { Uri: URI },
  Description: 'd',
  Logging: { Disabled: false },
  CpuConfigurations: [{ Architecture: 'ARM_64' }],
  Resources: [{ MinimumMemoryInMiB: 4096 }],
  Hooks: { Port: 8080, MicrovmImageHooks: { Ready: 'ENABLED' } },
  EnvironmentVariables: [
    { Key: 'ZED', Value: '1' },
    { Key: 'ALPHA', Value: '2' },
  ],
  KmsKeyIdentifier: ALIAS,
  Tags: [{ Key: 'env', Value: 'dev' }],
});

/** The create request cdkd sends for `template()`. */
const createRequest = (): Bag => ({
  baseImageArn: BASE,
  baseImageVersion: '4',
  buildRoleArn: ROLE,
  codeArtifact: { uri: URI },
  description: 'd',
  cpuConfigurations: [{ architecture: 'ARM_64' }],
  resources: [{ minimumMemoryInMiB: 4096 }],
  hooks: { port: 8080, microvmImageHooks: { ready: 'ENABLED' } },
  environmentVariables: { ZED: '1', ALPHA: '2' },
  kmsKeyIdentifier: ALIAS,
});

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
  microvmSend.mock.calls
    .map(([cmd]) => cmd as { constructor: { name: string }; input: Bag })
    .filter((cmd) => cmd.constructor.name === name)
    .map((cmd) => cmd.input);

let exitSpy: ReturnType<typeof vi.spyOn>;
const driftedPaths = (out: string): string[] => {
  const [report] = JSON.parse(out) as Array<{ drifted: Array<{ changes: Array<{ path: string }> }> }>;
  return report!.drifted.flatMap((d) => d.changes.map((c) => c.path)).sort();
};

function stack(resource: ResourceState) {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: { Image: resource },
      outputs: {},
      lastModified: 0,
    } as StackState,
    etag: '"etag-1"',
  };
}

const templateRecord = (properties: Bag): ResourceState => ({
  physicalId: ARN,
  resourceType: TYPE,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});

/** A record as the SDK route's deploy captures it: the read now, stamped. */
async function captured(properties: Bag): Promise<ResourceState> {
  const provider = registry.provider as LambdaMicrovmImageProvider;
  const record: ResourceState = {
    ...templateRecord(properties),
    observedProperties: (await provider.readCurrentState(ARN, 'Image', TYPE, properties)) as Bag,
  };
  stampCcUnsetKeysAtCapture(record, provider);
  microvmSend.mockClear();
  return record;
}

/** A record captured before the read returned the build configuration. */
const legacyRecord = (properties: Bag): ResourceState => ({
  ...templateRecord(properties),
  observedProperties: { Name: 'img', Tags: [{ Key: 'env', Value: 'dev' }] },
});

beforeEach(() => {
  logged.lines.length = 0;
  live.config = built(createRequest());
  live.version = 1;
  live.state = 'UPDATED';
  live.tags = { env: 'dev' };
  clearWriteOnlyDriftPathsCache();
  process.env['CDKD_MICROVM_IMAGE_POLL_INTERVAL_MS'] = '1';
  registry.provider = new LambdaMicrovmImageProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  kmsSend.mockReset().mockResolvedValue({ KeyMetadata: { Arn: KEY } });
  microvmSend.mockReset().mockImplementation(async (cmd: { constructor: { name: string }; input: Bag }) => {
    switch (cmd.constructor.name) {
      case 'GetMicrovmImageCommand':
        return {
          imageArn: ARN,
          name: 'img',
          state: live.state,
          latestActiveImageVersion: `${live.version}.0`,
        };
      case 'GetMicrovmImageVersionCommand':
        return { ...structuredClone(live.config), imageArn: ARN, imageVersion: `${live.version}.0` };
      case 'ListTagsCommand':
        return { Tags: { ...live.tags } };
      case 'TagResourceCommand':
        Object.assign(live.tags, cmd.input['Tags'] as Record<string, string>);
        return {};
      case 'UntagResourceCommand':
        for (const key of cmd.input['TagKeys'] as string[]) delete live.tags[key];
        return {};
      case 'UpdateMicrovmImageCommand':
        live.config = built(cmd.input);
        live.version++;
        return { imageArn: ARN, state: 'UPDATING' };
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
  delete process.env['CDKD_MICROVM_IMAGE_POLL_INTERVAL_MS'];
});

const recordFor = {
  'a template baseline': async (t: Bag) => templateRecord(t),
  'an observed baseline': async (t: Bag) => captured(t),
  'a baseline captured before #8510': async (t: Bag) => legacyRecord(t),
} as const;

describe("a MicroVM image's build configuration on drift (go-to-k/cdkd#8510)", () => {
  for (const [label, record] of Object.entries(recordFor)) {
    it(`${label}: nothing changed is clean, AWS-filled defaults and the alias included`, async () => {
      mockGetState.mockResolvedValue(stack(await record(template())));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });

    it(`${label}: members changed by an out-of-band rebuild are drift`, async () => {
      const resource = await record(template());
      live.config = built({
        ...createRequest(),
        description: 'changed',
        resources: [{ minimumMemoryInMiB: 8192 }],
        environmentVariables: { ZED: '9', ALPHA: '2' },
        logging: { disabled: {} },
        kmsKeyIdentifier: OTHER_KEY,
      });
      live.version++;
      mockGetState.mockResolvedValue(stack(resource));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([
        'Description',
        'EnvironmentVariables',
        'KmsKeyIdentifier',
        'Logging.Disabled',
        'Resources',
      ]);
    });

    it(`${label}: an image mid-build compares no build member, and a tags revert does not rebuild`, async () => {
      const resource = await record(template());
      live.state = 'UPDATING';
      live.tags = { env: 'changed' };
      mockGetState.mockResolvedValue(stack(resource));
      expect(driftedPaths(await runDrift(['--json']))).toEqual(['Tags']);
      await runDrift(['--revert', '--yes']);
      expect(sent('UpdateMicrovmImageCommand')).toEqual([]);
      expect(sent('TagResourceCommand')).toEqual([{ Resource: ARN, Tags: { env: 'dev' } }]);
    });

    it(`${label}: the revert rebuilds from the recorded configuration`, async () => {
      const resource = await record(template());
      live.config = built({ ...createRequest(), description: 'changed', logging: { disabled: {} } });
      live.version++;
      mockGetState.mockResolvedValue(stack(resource));
      await runDrift(['--revert', '--yes']);
      const [update] = sent('UpdateMicrovmImageCommand');
      expect(update).toMatchObject({
        imageIdentifier: ARN,
        description: 'd',
        resources: [{ minimumMemoryInMiB: 4096 }],
        environmentVariables: { ZED: '1', ALPHA: '2' },
        kmsKeyIdentifier: KEY,
      });
      expect(update).not.toHaveProperty('logging');
      expect(live.config['description']).toBe('d');
      expect(live.config['logging']).toEqual({ cloudWatch: { logGroup: '/aws/lambda-microvms/img' } });
    });
  }

  it('a tags-only drift reverts without a rebuild', async () => {
    const resource = await captured(template());
    live.tags = { env: 'changed' };
    mockGetState.mockResolvedValue(stack(resource));
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateMicrovmImageCommand')).toEqual([]);
    expect(sent('TagResourceCommand')).toEqual([{ Resource: ARN, Tags: { env: 'dev' } }]);
  });

  it('a base major changed out of band, then accepted, reverts other drift with the major alone', async () => {
    const resource = await captured(template());
    live.config = built({ ...createRequest(), baseImageVersion: '5' });
    live.version++;
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['BaseImageVersion']);
    await runDrift(['--accept', '--yes']);
    const accepted = saved.mock.calls.at(-1)![2] as StackState;
    expect(accepted.resources['Image']!.observedProperties!['BaseImageVersion']).toBe('5');
    live.config = built({ ...createRequest(), baseImageVersion: '5', description: 'changed' });
    live.version++;
    mockGetState.mockResolvedValue(stack(accepted.resources['Image']!));
    await runDrift(['--revert', '--yes']);
    const [update] = sent('UpdateMicrovmImageCommand');
    expect(update).toMatchObject({ baseImageVersion: '5', description: 'd' });
  });

  it('a declared `Logging: {}` is clean on every baseline (default log group)', async () => {
    const declared = { ...template(), Logging: {} };
    for (const [label, record] of Object.entries(recordFor)) {
      mockGetState.mockResolvedValue(stack(await record(declared)));
      expect(driftedPaths(await runDrift(['--json'])), label).toEqual([]);
    }
  });

  it('a declared `Logging: {}` disabled out of band is drift on every baseline', async () => {
    for (const [label, record] of Object.entries(recordFor)) {
      live.config = built(createRequest());
      const resource = await record({ ...template(), Logging: {} });
      live.config = built({ ...createRequest(), logging: { disabled: {} } });
      mockGetState.mockResolvedValue(stack(resource));
      expect(driftedPaths(await runDrift(['--json'])), label).toEqual(['Logging.Disabled']);
    }
  });

  it('an image declaring only the required members is clean on every baseline (#8527: AWS-filled read too)', async () => {
    const bare = { Name: 'img', BaseImageArn: BASE, BuildRoleArn: ROLE, CodeArtifact: { Uri: URI } };
    live.config = built({ baseImageArn: BASE, buildRoleArn: ROLE, codeArtifact: { uri: URI } });
    live.tags = {};
    for (const record of Object.values(recordFor)) {
      const resource = await record(bare);
      if (resource.observedProperties !== undefined && !('BaseImageArn' in resource.observedProperties)) {
        resource.observedProperties = { Name: 'img', Tags: [] };
      }
      mockGetState.mockResolvedValue(stack(resource));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    }
  });
});

// go-to-k/cdkd#8527: a member the template does not declare. The five AWS
// leaves unset are read-back keys (a capture lists each one unset, and drift
// compares it once AWS holds one); the ones AWS fills in are read whether
// declared or not, so an observed baseline records and compares them. A
// template baseline, and one captured before, compare neither
// (declared-only, as CloudFormation).
describe("a MicroVM image's undeclared build members on drift (go-to-k/cdkd#8527)", () => {
  const bare = (): Bag => ({
    Name: 'img',
    BaseImageArn: BASE,
    BuildRoleArn: ROLE,
    CodeArtifact: { Uri: URI },
    Tags: [{ Key: 'env', Value: 'dev' }],
  });
  /** An out-of-band rebuild: the live configuration as a request, with `changes`. */
  const rebuild = (changes: Bag): void => {
    live.config = built({ ...live.config, baseImageVersion: '4', ...changes });
    live.version++;
  };
  const WRITE_ONLY_ADDED: Bag = {
    description: 'set out of band',
    additionalOsCapabilities: ['ALL'],
    hooks: { port: 8080, microvmImageHooks: { ready: 'ENABLED' } },
    environmentVariables: { OOB: 'v' },
    kmsKeyIdentifier: KEY,
  };
  const AWS_FILLED_CHANGED: Bag = {
    baseImageVersion: '5',
    logging: { disabled: {} },
    cpuConfigurations: [{ architecture: 'X86_64' }],
    resources: [{ minimumMemoryInMiB: 8192 }],
  };
  /** A record #8510's read captured: declared members only, no unset-key list. */
  const capturedBefore = async (t: Bag): Promise<ResourceState> => {
    const resource = await captured(t);
    for (const key of ['BaseImageVersion', 'Logging', 'EgressNetworkConnectors', 'CpuConfigurations', 'Resources']) {
      delete resource.observedProperties![key];
    }
    delete resource.ccUnsetKeysAtCapture;
    return resource;
  };
  const uncompared = {
    'a template baseline': async (t: Bag) => templateRecord(t),
    'a baseline captured before #8510': async (t: Bag) => legacyRecord(t),
    'a baseline captured before #8527': capturedBefore,
  } as const;
  const topLevel = (paths: string[]): string[] => [...new Set(paths.map((p) => p.split('.')[0]!))];

  beforeEach(() => {
    live.config = built({ baseImageArn: BASE, buildRoleArn: ROLE, codeArtifact: { uri: URI } });
  });

  it('an observed baseline reports each member AWS leaves unset, added out of band', async () => {
    const resource = await captured(bare());
    expect(resource.ccUnsetKeysAtCapture).toEqual(
      expect.arrayContaining(['AdditionalOsCapabilities', 'Description', 'EnvironmentVariables', 'Hooks', 'KmsKeyIdentifier'])
    );
    rebuild(WRITE_ONLY_ADDED);
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual([
      'AdditionalOsCapabilities',
      'Description',
      'EnvironmentVariables',
      'Hooks',
      'KmsKeyIdentifier',
    ]);
  });

  it('an observed baseline reports each AWS-filled member changed out of band', async () => {
    const resource = await captured(bare());
    expect(resource.observedProperties).toMatchObject({
      BaseImageVersion: '4',
      Logging: { CloudWatch: { LogGroup: '/aws/lambda-microvms/img' } },
      EgressNetworkConnectors: [EGRESS],
      CpuConfigurations: [{ Architecture: 'ARM_64' }],
      Resources: [{ MinimumMemoryInMiB: 2048 }],
    });
    rebuild(AWS_FILLED_CHANGED);
    mockGetState.mockResolvedValue(stack(resource));
    expect(topLevel(driftedPaths(await runDrift(['--json'])))).toEqual([
      'BaseImageVersion',
      'CpuConfigurations',
      'Logging',
      'Resources',
    ]);
  });

  it('an observed baseline reports the egress connectors emptied out of band, and the revert puts them back', async () => {
    const resource = await captured(bare());
    rebuild({ egressNetworkConnectors: [] });
    mockGetState.mockResolvedValue(stack(resource));
    expect(driftedPaths(await runDrift(['--json']))).toEqual(['EgressNetworkConnectors']);
    await runDrift(['--revert', '--yes']);
    expect(sent('UpdateMicrovmImageCommand')[0]).toMatchObject({ egressNetworkConnectors: [EGRESS] });
  });

  for (const [label, record] of Object.entries(uncompared)) {
    it(`${label} compares no undeclared member`, async () => {
      const resource = await record(bare());
      rebuild({ ...WRITE_ONLY_ADDED, ...AWS_FILLED_CHANGED });
      mockGetState.mockResolvedValue(stack(resource));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });
  }

  it('the revert rebuilds without the members added, keeping every member it did not report', async () => {
    const resource = await captured(bare());
    rebuild({ ...WRITE_ONLY_ADDED, resources: [{ minimumMemoryInMiB: 4096 }] });
    resource.observedProperties!['Resources'] = [{ MinimumMemoryInMiB: 4096 }];
    mockGetState.mockResolvedValue(stack(resource));
    // Detected first, so a broken read fails here rather than in the revert.
    expect(driftedPaths(await runDrift(['--json']))).toEqual([
      'AdditionalOsCapabilities',
      'Description',
      'EnvironmentVariables',
      'Hooks',
      'KmsKeyIdentifier',
    ]);
    await runDrift(['--revert', '--yes']);
    const [update] = sent('UpdateMicrovmImageCommand');
    expect(update).toEqual({
      imageIdentifier: ARN,
      baseImageArn: BASE,
      baseImageVersion: '4',
      buildRoleArn: ROLE,
      codeArtifact: { uri: URI },
      logging: { cloudWatch: { logGroup: '/aws/lambda-microvms/img' } },
      egressNetworkConnectors: [EGRESS],
      cpuConfigurations: [{ architecture: 'ARM_64' }],
      resources: [{ minimumMemoryInMiB: 4096 }],
      environmentVariables: {},
    });
    for (const key of Object.keys(WRITE_ONLY_ADDED)) expect(live.config).not.toHaveProperty(key);
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  it('the revert puts back the AWS-filled members the observed baseline recorded', async () => {
    const resource = await captured(bare());
    rebuild(AWS_FILLED_CHANGED);
    mockGetState.mockResolvedValue(stack(resource));
    await runDrift(['--revert', '--yes']);
    const [update] = sent('UpdateMicrovmImageCommand');
    expect(update).toMatchObject({
      baseImageVersion: '4',
      logging: { cloudWatch: { logGroup: '/aws/lambda-microvms/img' } },
      cpuConfigurations: [{ architecture: 'ARM_64' }],
      resources: [{ minimumMemoryInMiB: 2048 }],
    });
    expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
  });

  for (const state of ['CREATING', 'UPDATING']) {
    it(`a capture of an image ${state} lists no build key unset and compares none`, async () => {
      // An out-of-band rebuild running while the capture reads (state
      // refresh-observed, import, drift --accept): the read sees no version.
      rebuild(WRITE_ONLY_ADDED);
      live.state = state;
      const resource = await captured(bare());
      expect(resource.observedProperties).toEqual({ Name: 'img', Tags: [{ Key: 'env', Value: 'dev' }] });
      expect(resource.ccUnsetKeysAtCapture ?? []).toEqual([]);
      live.state = 'UPDATED';
      mockGetState.mockResolvedValue(stack(resource));
      expect(driftedPaths(await runDrift(['--json']))).toEqual([]);
    });
  }

  it('a capture that read a version lists each build key the image does not hold', async () => {
    const resource = await captured(bare());
    expect(resource.ccUnsetKeysAtCapture).toEqual([
      'AdditionalOsCapabilities',
      'Description',
      'EnvironmentVariables',
      'Hooks',
      'KmsKeyIdentifier',
    ]);
  });
});
