/**
 * go-to-k/cdkd#8234 through the real `cdkd drift` command, on the SDK route: a
 * record whose capture listed a key the provider declares reading
 * (`getDriftReadbackKeys`) reports that key once AWS holds a value for it;
 * `--revert` sends it absent when the provider's
 * `getDriftAbsentMeansDefaultKeys` names it (its removal resets), and
 * otherwise refuses the resource before any update; a key the provider no
 * longer declares is not compared.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#7025 step 6: this file's fake AWS keeps answering the drifted
// read after an update, so the post-revert re-read is stubbed out here; it is
// covered by `tests/unit/cli/drift-revert-verify-7025.test.ts`.
vi.mock('../../../src/cli/commands/drift/revert-verify.js', () => ({
  verifyRevertedStack: vi.fn(async () => ({ notApplied: 0, unverified: 0 })),
}));
import type { StackState } from '../../../src/types/state.js';

const logLines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', async () => {
  const { currentLogLineMasker: sink } = await import('../../../src/utils/log-line-masker.js');
  const push =
    (level: string) =>
    (...args: unknown[]): void => {
      const line = args.map(String).join(' ');
      logLines.push(`${level} ${sink()?.(line) ?? line}`);
    };
  const make = (): Record<string, unknown> => ({
    setLevel: vi.fn(),
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    child: () => make(),
  });
  return { reserveStdoutForPayload: vi.fn(), getLogger: () => make() };
});
vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
}));

const mockSecretsManagerSend = vi.hoisted(() => vi.fn(async () => ({ SecretString: 'unused' })));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({ secretsManager: { send: mockSecretsManagerSend } }),
}));

const mockGetState = vi.fn<() => Promise<{ state: StackState; etag: string } | null>>();
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getState: mockGetState,
    listStacks: vi.fn(async () => [{ stackName: 'TestStack', region: 'us-east-1' }]),
    verifyBucketExists: vi.fn(async () => undefined),
    saveState: vi.fn(async () => '"etag-2"'),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const route = vi.hoisted(() => ({ provisionedBy: 'cc-api' }));
const provider = {
  readCurrentState: vi.fn(),
  update: vi.fn(),
  getDriftReadbackKeys: vi.fn((): readonly string[] => []),
  getDriftAbsentMeansDefaultKeys: vi.fn((): readonly string[] => []),
};
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProvider: () => provider,
    getProviderFor: () => ({ provider, provisionedBy: route.provisionedBy }),
    shouldSkipResource: () => false,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));
vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: vi.fn(() => ({
    readCurrentState: vi.fn(async () => undefined),
  })),
}));
vi.mock('../../../src/provisioning/read-only-properties.js', () => ({
  getReadOnlyPropertyPaths: vi.fn(async () => ['TopicArn']),
  getReadOnlyPropertyPathsWithoutLookup: () => [],
}));
const mockEmulatorMiss = vi.hoisted(() => vi.fn((_type: string) => false));
const mockSnapshot = vi.hoisted(() =>
  vi.fn<(type: string) => ReadonlySet<string> | undefined>(() => undefined)
);
const mockTryWriteOnly = vi.hoisted(() =>
  vi.fn<(type: string) => Promise<ReadonlySet<string> | undefined>>()
);
vi.mock('../../../src/provisioning/write-only-properties.js', () => ({
  // drift --revert must take the live variant: it re-asks, then answers from
  // the snapshot itself (#7240, #8015).
  tryGetTopLevelWriteOnlyProperties: vi.fn(async () => {
    throw new Error('drift --revert called the snapshot-backed write-only lookup');
  }),
  tryGetLiveTopLevelWriteOnlyProperties: mockTryWriteOnly,
  isWriteOnlyEmulatorRegistryMissType: mockEmulatorMiss,
  getSnapshotTopLevelWriteOnlyProperties: mockSnapshot,
  getTopLevelKeysHoldingUnreadableCreateOnly: vi.fn(() => new Set()),
  getWriteOnlyKeysKeptWhenOmittedOnRevert: vi.fn(() => new Set()),
  getSettledWriteOnlyPropertyPaths: () => [],
}));


const mockCachedCreateOnly = vi.hoisted(() =>
  vi.fn<(type: string) => Promise<ReadonlyArray<readonly string[]>> | undefined>()
);
const mockLiveCreateOnly = vi.hoisted(() =>
  vi.fn<(type: string) => Promise<ReadonlyArray<readonly string[]>>>()
);
vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  cachedCreateOnlyPropertyPaths: mockCachedCreateOnly,
  getCreateOnlyPropertyPaths: mockLiveCreateOnly,
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';

const TOPIC = 'AWS::SNS::Topic';
const WORKGROUP = 'AWS::Athena::WorkGroup';

function stack(
  type: string,
  observed: Record<string, unknown>,
  unset: string[] | undefined,
  properties: Record<string, unknown> = {}
): { state: StackState; etag: string } {
  return {
    state: {
      version: 3,
      stackName: 'TestStack',
      region: 'us-east-1',
      resources: {
        R: {
          physicalId: 'p-1',
          resourceType: type,
          provisionedBy: 'sdk',
          properties,
          observedProperties: observed,
          ...(unset !== undefined && { ccUnsetKeysAtCapture: unset }),
        },
      },
      outputs: {},
      lastModified: 0,
    },
    etag: '"etag-1"',
  };
}

let exitSpy: ReturnType<typeof vi.spyOn>;
let stdout = '';

async function runDrift(flags: string[]): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  stdout = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const cmd = createDriftCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['TestStack', ...flags], { from: 'user' });
  } catch {
    // The command exits through the stubbed `process.exit`.
  } finally {
    process.stdout.write = original;
  }
}

const SUB = 'AWS::SNS::Subscription';
const REFUSAL = 'FilterPolicy was not set when cdkd recorded this resource';

describe('cdkd drift on the SDK route (go-to-k/cdkd#8234)', () => {
  beforeEach(() => {
    logLines.length = 0;
    route.provisionedBy = 'sdk';
    mockGetState.mockReset();
    mockGetState.mockResolvedValue(
      stack(SUB, { Protocol: 'sqs', Endpoint: 'arn:q', TopicArn: 'arn:t' }, ['FilterPolicy'])
    );
    mockTryWriteOnly.mockResolvedValue(new Set());
    mockEmulatorMiss.mockReturnValue(false);
    mockSnapshot.mockReturnValue(undefined);
    mockCachedCreateOnly.mockReturnValue(Promise.resolve([]));
    mockLiveCreateOnly.mockResolvedValue([]);
    provider.getDriftReadbackKeys.mockReturnValue(['FilterPolicy']);
    provider.getDriftAbsentMeansDefaultKeys.mockReturnValue([]);
    provider.readCurrentState.mockResolvedValue({
      Protocol: 'sqs',
      Endpoint: 'arn:q',
      TopicArn: 'arn:t',
      FilterPolicy: { a: ['b'] },
    });
    provider.update.mockImplementation(async (_l: string, physicalId: string) => ({
      physicalId,
      wasReplaced: false,
    }));
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('__exit__');
    }) as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('reports the declared key AWS now holds, and exits 1', async () => {
    await runDrift([]);
    expect(stdout).toContain('FilterPolicy');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('compares nothing the provider no longer declares reading', async () => {
    provider.getDriftReadbackKeys.mockReturnValue([]);
    await runDrift([]);
    expect(stdout).not.toContain('FilterPolicy');
    expect(exitSpy).not.toHaveBeenCalledWith(1);
  });

  it('--revert refuses the resource for an unmeasured key the provider does not reset', async () => {
    // `ReplayPolicy` has no measured verdict (go-to-k/cdkd#8280): refused.
    mockGetState.mockResolvedValue(
      stack(SUB, { Protocol: 'sqs', Endpoint: 'arn:q', TopicArn: 'arn:t' }, ['ReplayPolicy'])
    );
    provider.getDriftReadbackKeys.mockReturnValue(['ReplayPolicy']);
    provider.readCurrentState.mockResolvedValue({
      Protocol: 'sqs',
      Endpoint: 'arn:q',
      TopicArn: 'arn:t',
      ReplayPolicy: { PointType: 'Timestamp' },
    });
    await runDrift(['--revert', '--yes']);
    expect(provider.update).not.toHaveBeenCalled();
    expect(stdout).toContain(
      `  ⊘ R (${SUB}): NOT reverted — ReplayPolicy was not set when cdkd recorded this resource`
    );
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it('--revert sends a key measured to reset by VALUE at that value (REST API Description, #8280)', async () => {
    const API = 'AWS::ApiGateway::RestApi';
    mockGetState.mockResolvedValue(
      stack(API, { Name: 'api' }, ['Description', 'MinimumCompressionSize'])
    );
    provider.getDriftReadbackKeys.mockReturnValue(['Description', 'MinimumCompressionSize']);
    provider.readCurrentState.mockResolvedValue({
      Name: 'api',
      Description: 'oob',
      MinimumCompressionSize: 1024,
    });
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    const [, , , sent, previous] = provider.update.mock.calls[0]!;
    expect(sent).toHaveProperty('Description', '');
    expect(sent).toHaveProperty('MinimumCompressionSize', '');
    expect(previous).toHaveProperty('Description', 'oob');
    expect(previous).toHaveProperty('MinimumCompressionSize', 1024);
    expect(stdout).not.toContain('NOT reverted');
  });

  it('--revert sends a key measured to reset by operation ABSENT (FilterPolicy, #8280)', async () => {
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    const [, , , sent, previous] = provider.update.mock.calls[0]!;
    expect(sent).not.toHaveProperty('FilterPolicy');
    expect(previous).toHaveProperty('FilterPolicy');
    expect(stdout).not.toContain(REFUSAL);
  });

  it('--revert sends an UNMEASURED key ABSENT when the provider hook resets it on removal', async () => {
    // `ReplayPolicy` has no verdict row: only the provider's
    // getDriftAbsentMeansDefaultKeys can license the reset here.
    mockGetState.mockResolvedValue(
      stack(SUB, { Protocol: 'sqs', Endpoint: 'arn:q', TopicArn: 'arn:t' }, ['ReplayPolicy'])
    );
    provider.getDriftReadbackKeys.mockReturnValue(['ReplayPolicy']);
    provider.getDriftAbsentMeansDefaultKeys.mockReturnValue(['ReplayPolicy']);
    provider.readCurrentState.mockResolvedValue({
      Protocol: 'sqs',
      Endpoint: 'arn:q',
      TopicArn: 'arn:t',
      ReplayPolicy: { PointType: 'Timestamp' },
    });
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    const [, , , sent, previous] = provider.update.mock.calls[0]!;
    expect(sent).not.toHaveProperty('ReplayPolicy');
    expect(previous).toHaveProperty('ReplayPolicy');
    expect(stdout).not.toContain('NOT reverted');
  });

  it('--revert of a reset tag list keeps the AWS-service-authored tags (#8280)', async () => {
    const SG = 'AWS::EC2::SecurityGroup';
    mockGetState.mockResolvedValue(stack(SG, { GroupDescription: 'd' }, ['Tags']));
    provider.getDriftReadbackKeys.mockReturnValue(['Tags']);
    provider.readCurrentState.mockResolvedValue({
      GroupDescription: 'd',
      Tags: [
        { Key: 'team', Value: 'oob' },
        { Key: 'AmazonECSManaged', Value: '' },
      ],
    });
    await runDrift(['--revert', '--dry-run']);
    expect(stdout).toContain('KEEPS 1 AWS-authored tag');
    expect(stdout).toContain('Tags.AmazonECSManaged');
    await runDrift(['--revert', '--yes']);
    expect(provider.update).toHaveBeenCalledTimes(1);
    const [, , , sent] = provider.update.mock.calls[0]!;
    expect(sent).toHaveProperty('Tags', [{ Key: 'AmazonECSManaged', Value: '' }]);
  });

  it('sends a tag list with no AWS-service tag absent (#8280)', async () => {
    const SG = 'AWS::EC2::SecurityGroup';
    mockGetState.mockResolvedValue(stack(SG, { GroupDescription: 'd' }, ['Tags']));
    provider.getDriftReadbackKeys.mockReturnValue(['Tags']);
    provider.readCurrentState.mockResolvedValue({
      GroupDescription: 'd',
      Tags: [{ Key: 'team', Value: 'oob' }],
    });
    await runDrift(['--revert', '--yes']);
    const [, , , sent] = provider.update.mock.calls[0]!;
    expect(sent).not.toHaveProperty('Tags');
  });

  it('plans and sends only the recorded route target after a switch of kind (#8266)', async () => {
    const type = 'AWS::EC2::Route';
    const identity = { RouteTableId: 'rtb-1', DestinationCidrBlock: '10.0.0.0/8' };
    const recorded = { ...identity, TransitGatewayId: 'tgw-1' };
    const live = { ...identity, GatewayId: 'igw-1' };
    mockGetState.mockResolvedValue(stack(type, recorded, ['GatewayId']));
    provider.getDriftReadbackKeys.mockReturnValue(['GatewayId', 'TransitGatewayId']);
    provider.readCurrentState.mockResolvedValue(live);

    await runDrift(['--revert', '--yes']);

    expect(stdout).toContain(`→ provider.update on R (${type}): revert 2 property paths`);
    expect(provider.update).toHaveBeenCalledTimes(1);
    const [, , , sent, previous] = provider.update.mock.calls[0]!;
    expect(sent).toEqual(recorded);
    expect(previous).toEqual(live);
  });

  for (const declared of [{ InstanceId: 'i-1' }, { NetworkInterfaceId: 'eni-1' }]) {
    it.each([
      ['target switch', { GatewayId: 'igw-1' }, ['GatewayId']],
      ['pre-#8254 capture', { GatewayId: 'igw-1' }, undefined],
      ['another instance', { InstanceId: 'i-2', NetworkInterfaceId: 'eni-2' }, ['GatewayId']],
    ] as const)(`sends only the declared ${Object.keys(declared)[0]} after %s (#8266)`, async (_, target, unset) => {
      const type = 'AWS::EC2::Route';
      const identity = { RouteTableId: 'rtb-1', DestinationCidrBlock: '10.0.0.0/8' };
      const recorded = { ...identity, InstanceId: 'i-1', NetworkInterfaceId: 'eni-1' };
      const live = { ...identity, ...target };
      const properties = { ...identity, ...declared };
      mockGetState.mockResolvedValue(stack(type, recorded, unset && [...unset], properties));
      provider.getDriftReadbackKeys.mockReturnValue(['GatewayId', 'InstanceId', 'NetworkInterfaceId']);
      provider.readCurrentState.mockResolvedValue(live);

      await runDrift(['--revert', '--yes']);

      expect(stdout).toContain(`→ provider.update on R (${type})`);
      expect(provider.update).toHaveBeenCalledTimes(1);
      const [, , , sent, previous] = provider.update.mock.calls[0]!;
      expect(sent).toEqual(properties);
      expect(previous).toEqual(live);
    });
  }
});
