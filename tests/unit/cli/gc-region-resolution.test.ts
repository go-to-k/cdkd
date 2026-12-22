import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';

const { mockS3Send, mockStsSend, mockEcrSend, stateBackendMocks, loggerMocks, ambient } =
  vi.hoisted(() => ({
    mockS3Send: vi.fn(),
    mockStsSend: vi.fn(),
    mockEcrSend: vi.fn(),
    stateBackendMocks: {
      getRawObject: vi.fn(),
      listRawKeys: vi.fn(),
      listRawObjects: vi.fn(),
      deleteRawObjects: vi.fn(),
      purgeNoncurrentVersions: vi.fn(async () => undefined),
    },
    loggerMocks: {
      setLevel: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    ambient: { region: undefined as string | undefined },
  }));

const awsClientsConfigs = vi.hoisted(() => [] as { region?: string; profile?: string }[]);
const s3ClientConfigs = vi.hoisted(() => [] as { region?: string }[]);

/** Mock STS, or region resolution reads the developer's real ~/.aws/config. */
vi.mock('../../../src/state/gc-marker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/state/gc-marker.js')>()),
  readGcMarker: vi.fn(async () => null),
  writeGcMarker: vi.fn(async () => ({ etag: '"gc-marker"' })),
}));

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(() => ({
      config: {
        region: async (): Promise<string> => {
          if (!ambient.region) throw new Error('Region is missing');
          return ambient.region;
        },
      },
      destroy: vi.fn(),
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...loggerMocks, child: () => loggerMocks }),
}));

const applyRoleArnMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: applyRoleArnMock,
}));

vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn((config: { region?: string; profile?: string } = {}) => {
    awsClientsConfigs.push(config);
    const regionProvider = async (): Promise<string> => {
      if (config.region) return config.region;
      if (ambient.region) return ambient.region;
      throw new Error('Region is missing');
    };
    return {
      get s3() {
        return { send: mockS3Send, config: { region: regionProvider }, destroy: vi.fn() };
      },
      get sts() {
        return { send: mockStsSend, config: { region: regionProvider }, destroy: vi.fn() };
      },
      destroy: vi.fn(),
    };
  }),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(),
}));

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => stateBackendMocks),
}));

vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return {
    ...actual,
    S3Client: vi.fn((config: { region?: string }) => {
      s3ClientConfigs.push(config);
      return { send: mockS3Send, destroy: vi.fn() };
    }),
  };
});

vi.mock('@aws-sdk/client-ecr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ecr')>();
  return {
    ...actual,
    ECRClient: vi.fn(() => ({ send: mockEcrSend, destroy: vi.fn() })),
  };
});

vi.mock('../../../src/utils/error-handler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/error-handler.js')>();
  return {
    ...actual,
    withErrorHandling: <Args extends unknown[]>(fn: (...args: Args) => Promise<void> | void) => fn,
  };
});

const { createGcCommand } = await import('../../../src/cli/commands/gc.js');
const { CdkdError } = await import('../../../src/utils/error-handler.js');

const PROFILE_REGION = 'ap-northeast-1';
const MARKER_BODY = JSON.stringify({
  assetBucket: 'my-custom-asset-bucket',
  containerRepo: 'my-custom-container-repo',
  assetSupportVersion: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
});
const savedEnv = { region: process.env['AWS_REGION'], def: process.env['AWS_DEFAULT_REGION'] };

function markerKeysRead(): string[] {
  return stateBackendMocks.getRawObject.mock.calls.map((c) => c[0] as string);
}

async function runGc(args: string[]): Promise<void> {
  const cmd = createGcCommand();
  cmd.exitOverride();
  await cmd.parseAsync(args, { from: 'user' });
}

beforeEach(() => {
  vi.clearAllMocks();
  awsClientsConfigs.length = 0;
  s3ClientConfigs.length = 0;
  ambient.region = undefined;
  delete process.env['AWS_REGION'];
  delete process.env['AWS_DEFAULT_REGION'];
  mockStsSend.mockResolvedValue({ Account: '123456789012' });
  stateBackendMocks.getRawObject.mockResolvedValue(null);
  stateBackendMocks.listRawKeys.mockResolvedValue([]);
  stateBackendMocks.listRawObjects.mockResolvedValue([]);
  stateBackendMocks.deleteRawObjects.mockResolvedValue(undefined);
});

afterEach(() => {
  if (savedEnv.region === undefined) delete process.env['AWS_REGION'];
  else process.env['AWS_REGION'] = savedEnv.region;
  if (savedEnv.def === undefined) delete process.env['AWS_DEFAULT_REGION'];
  else process.env['AWS_DEFAULT_REGION'] = savedEnv.def;
});

describe('cdkd gc region resolution (issue #2029)', () => {
  it('keeps the client region and the marker key in AGREEMENT', async () => {
    ambient.region = PROFILE_REGION;
    await runGc([]);

    const clientRegions = new Set([
      ...awsClientsConfigs.map((c) => c.region).filter(Boolean),
      ...s3ClientConfigs.map((c) => c.region),
    ]);
    expect(clientRegions.size).toBe(1);
    const [only] = [...clientRegions];
    expect(markerKeysRead().at(-1)).toBe(`cdkd-bootstrap/${only}.json`);
  });

  it('uses the PROFILE region when the user names none and nothing exists yet', async () => {
    ambient.region = PROFILE_REGION;
    stateBackendMocks.getRawObject.mockResolvedValue(null);
    await runGc([]);
    expect(s3ClientConfigs.map((c) => c.region)).toEqual([PROFILE_REGION]);
  });

  it('HOLDS an existing us-east-1 opt-in instead of reporting it not opted in', async () => {
    ambient.region = PROFILE_REGION;
    stateBackendMocks.getRawObject.mockImplementation(async (key: string) =>
      key === 'cdkd-bootstrap/us-east-1.json' ? MARKER_BODY : null
    );
    stateBackendMocks.listRawKeys.mockResolvedValue([]);
    mockS3Send.mockResolvedValue({ Contents: [], IsTruncated: false });
    mockEcrSend.mockResolvedValue({ imageDetails: [] });

    await runGc(['--yes']);

    // Assert the LAST bag: the first is a throwaway for the account lookup, built before
    // reconciliation.
    expect(awsClientsConfigs.at(-1)?.region).toBe('us-east-1');
    const said = loggerMocks.info.mock.calls.map((c) => String(c[0])).join('\n');
    expect(said).toContain('us-east-1');
    expect(said).toContain(PROFILE_REGION);
    expect(said).toContain('--region');
  });

  it('names the region in the delete plan', async () => {
    stateBackendMocks.getRawObject.mockResolvedValue(MARKER_BODY);
    stateBackendMocks.listRawKeys.mockResolvedValue([]);
    mockS3Send.mockImplementation(async (command: object) => {
      if (command instanceof ListObjectsV2Command) {
        return {
          Contents: [{ Key: 'garbage.zip', Size: 2048, LastModified: new Date('2020-01-01') }],
          IsTruncated: false,
        };
      }
      return {};
    });
    mockEcrSend.mockResolvedValue({ imageDetails: [] });
    await runGc(['--region', 'eu-central-1', '--yes']);
    const planLines = loggerMocks.warn.mock.calls.map((c) => String(c[0]));
    expect(
      planLines.some((l) => l.includes('eu-central-1')),
      `no plan line named the region:\n${planLines.join('\n')}`
    ).toBe(true);
    expect(planLines.some((l) => l.includes('my-custom-asset-bucket'))).toBe(true);
  });

  it('folds the ENV half for the role-arn STS client', async () => {
    process.env['AWS_REGION'] = 'US-EAST-1';
    await runGc(['--role-arn', 'arn:aws:iam::123456789012:role/R']);
    expect(applyRoleArnMock).toHaveBeenCalledWith(
      expect.objectContaining({ region: 'us-east-1' })
    );
  });

  it('honors an explicitly named region', async () => {
    await runGc(['--region', 'us-west-2']);
    expect(s3ClientConfigs.map((c) => c.region)).toEqual(['us-west-2']);
    expect(markerKeysRead()).toEqual(['cdkd-bootstrap/us-west-2.json']);
  });

  it('honors AWS_REGION when no flag is given', async () => {
    process.env['AWS_REGION'] = 'eu-west-1';
    await runGc([]);
    expect(s3ClientConfigs.map((c) => c.region)).toEqual(['eu-west-1']);
  });

  it('folds an upper-cased --region, and STILL probes the raw marker key', async () => {
    await runGc(['--region', 'US-EAST-1']);
    expect(s3ClientConfigs.map((c) => c.region)).toEqual(['us-east-1']);
    expect(markerKeysRead()).toEqual([
      'cdkd-bootstrap/us-east-1.json',
      'cdkd-bootstrap/US-EAST-1.json',
    ]);
  });

  it('reads ONE marker key for the resolved region when no raw spelling exists', async () => {
    ambient.region = PROFILE_REGION;
    stateBackendMocks.getRawObject.mockResolvedValue(null);
    await runGc([]);
    expect(markerKeysRead().at(-1)).toBe(`cdkd-bootstrap/${PROFILE_REGION}.json`);
  });
});
