import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { NoSuchEntityException } from '@aws-sdk/client-iam';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

// A deleted access key: IAM answers GetAccessKeyLastUsed with AccessDenied for its id, and the
// user's name may be another user's by now, so drift reports it not compared, never deleted.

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

const iamSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get iam() {
      return { send: iamSend };
    },
    clientsForRegion: () => ({}),
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_clients: unknown, fn: () => unknown) => fn(),
  getAwsClients: () => ({
    iam: { send: iamSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2: { send: vi.fn() },
    clientsForRegion: () => ({}),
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
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/write-only-properties.js')>();
  return {
    ...actual,
    tryGetTopLevelWriteOnlyProperties: vi.fn(async (type: string) =>
      actual.getSnapshotTopLevelWriteOnlyProperties(type)
    ),
  };
});
vi.mock('@aws-sdk/client-sts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-sts')>()),
  STSClient: function STSClient() {
    return { send: async () => ({ Account: '000000000000' }), config: {} };
  },
}));

import { createDriftCommand } from '../../../src/cli/commands/drift.js';
import { IAMAccessKeyProvider } from '../../../src/provisioning/providers/iam-access-key-provider.js';

const KEY_ID = 'AKIADELETEDEXAMPLE';
const TYPE = 'AWS::IAM::AccessKey';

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

const stack = () => ({
  state: {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'TestStack',
    region: 'us-east-1',
    resources: {
      Key: {
        physicalId: KEY_ID,
        resourceType: TYPE,
        provisionedBy: 'sdk',
        properties: { UserName: 'ci-user', Status: 'Active' },
        attributes: { Id: KEY_ID, SecretAccessKey: '***' },
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState,
  etag: '"etag-1"',
});

let exitSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged.lines.length = 0;
  registry.provider = new IAMAccessKeyProvider();
  saved.mockReset().mockResolvedValue('"etag-2"');
  mockGetState.mockResolvedValue(stack());
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    throw new Error('__exit__');
  }) as never);
});
afterEach(() => {
  exitSpy.mockRestore();
});

describe('cdkd drift on an access key deleted in IAM', () => {
  it('reports it not compared, never deleted, when IAM denies the id', async () => {
    iamSend.mockReset().mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'ListAccessKeysCommand') {
        return { AccessKeyMetadata: [{ AccessKeyId: 'AKIAOTHEREXAMPLE' }], IsTruncated: false };
      }
      if (cmd.constructor.name === 'GetAccessKeyLastUsedCommand') {
        throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
      }
      return {};
    });
    const [report] = JSON.parse(await runDrift(['--json'])) as Array<{
      deleted: unknown[];
      notCompared: Array<{ logicalId: string }>;
    }>;
    expect(report!.deleted).toEqual([]);
    expect(report!.notCompared.map((d) => d.logicalId)).toEqual(['Key']);
  });

  it('reports it deleted when IAM says the id does not exist', async () => {
    iamSend.mockReset().mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'GetAccessKeyLastUsedCommand') {
        throw new NoSuchEntityException({ message: 'gone', $metadata: {} });
      }
      return {};
    });
    const [report] = JSON.parse(await runDrift(['--json'])) as Array<{
      deleted: Array<{ logicalId: string }>;
    }>;
    expect(report!.deleted.map((d) => d.logicalId)).toEqual(['Key']);
  });

  it('a key on the listing is not deleted', async () => {
    iamSend.mockReset().mockImplementation(async (cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'ListAccessKeysCommand'
        ? { AccessKeyMetadata: [{ AccessKeyId: KEY_ID, Status: 'Active' }], IsTruncated: false }
        : { UserName: 'ci-user' }
    );
    const [report] = JSON.parse(await runDrift(['--json'])) as Array<{
      deleted: unknown[];
      clean: Array<{ logicalId: string }>;
    }>;
    expect(report!.deleted).toEqual([]);
    expect(report!.clean.map((c) => c.logicalId)).toEqual(['Key']);
  });
});
