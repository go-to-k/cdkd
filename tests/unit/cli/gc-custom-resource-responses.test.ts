import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const { mockS3Send, mockStsSend, mockEcrSend, mockQuestion, stateBackendMocks, loggerMocks } =
  vi.hoisted(() => ({
    mockS3Send: vi.fn(),
    mockStsSend: vi.fn(),
    mockEcrSend: vi.fn(),
    mockQuestion: vi.fn(),
    stateBackendMocks: {
      getRawObject: vi.fn(),
      listRawKeys: vi.fn(),
      listRawObjects: vi.fn(),
      deleteRawObjects: vi.fn(),
      purgeNoncurrentVersions: vi.fn(),
    },
    loggerMocks: {
      setLevel: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  }));

vi.mock('../../../src/state/gc-marker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/state/gc-marker.js')>()),
  readGcMarker: vi.fn(async () => null),
  writeGcMarker: vi.fn(async () => ({ etag: '"gc-marker"' })),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => loggerMocks,
}));

vi.mock('../../../src/utils/role-arn.js', () => ({
  applyRoleArnIfSet: vi.fn(async () => undefined),
}));

vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return { send: mockS3Send, config: { region: async () => REGION }, destroy: vi.fn() };
    },
    get sts() {
      return { send: mockStsSend, config: { region: async () => REGION }, destroy: vi.fn() };
    },
    destroy: vi.fn(),
  })),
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
    S3Client: vi.fn(() => ({ send: mockS3Send, destroy: vi.fn() })),
  };
});

vi.mock('@aws-sdk/client-ecr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ecr')>();
  return {
    ...actual,
    ECRClient: vi.fn(() => ({ send: mockEcrSend, destroy: vi.fn() })),
  };
});

// Mock the package: region resolution builds a real STSClient, which reaches instance metadata
// without ~/.aws.
vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-sts')>();
  return {
    ...actual,
    STSClient: vi.fn(() => ({
      send: mockStsSend,
      config: { region: async () => REGION },
      destroy: vi.fn(),
    })),
  };
});

vi.mock('../../../src/utils/error-handler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/error-handler.js')>();
  return {
    ...actual,
    withErrorHandling: <Args extends unknown[]>(fn: (...args: Args) => Promise<void> | void) => fn,
  };
});

vi.mock('node:readline/promises', () => ({
  default: {
    createInterface: () => ({ question: mockQuestion, close: vi.fn() }),
  },
}));

const { createGcCommand, listResponsePlaceholderCandidates } = await import(
  '../../../src/cli/commands/gc.js'
);
const { CUSTOM_RESOURCE_RESPONSE_PREFIX } = await import('../../../src/state/state-prefix.js');

const ACCOUNT = '123456789012';
const REGION = 'us-east-1';
const STATE_BUCKET = `cdkd-state-${ACCOUNT}`;
const MARKER_KEY = `cdkd-bootstrap/${REGION}.json`;
const ASSET_BUCKET = 'my-custom-asset-bucket';
const CONTAINER_REPO = 'my-custom-container-repo';
const MARKER_BODY = JSON.stringify({
  assetBucket: ASSET_BUCKET,
  containerRepo: CONTAINER_REPO,
  assetSupportVersion: 1,
  createdAt: '2026-01-01T00:00:00.000Z',
});

const OLD = new Date(Date.now() - 90 * 24 * 3600_000);
const RECENT = new Date(Date.now() - 60_000);

/** Keys must match the producer's `cdkd-<epoch>-<suffix>.json` shape, or the sweep rejects them. */
const ABANDONED_KEY = `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/cdkd-1756000000000-a1b2c3.json`;
const IN_FLIGHT_KEY = `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/cdkd-1756180000000-z9y8x7.json`;

async function runGc(args: string[]): Promise<void> {
  const cmd = createGcCommand();
  cmd.exitOverride();
  await cmd.parseAsync(args, { from: 'user' });
}

/**
 * Positive assertions only: flattening hides `deleteRawObjects([])`, so negatives use
 * not.toHaveBeenCalled().
 */
function deletedResponseKeys(): string[] {
  return stateBackendMocks.deleteRawObjects.mock.calls.flatMap((c) => c[0] as string[]);
}

function infoText(): string {
  return loggerMocks.info.mock.calls.map((c) => String(c[0])).join('\n');
}

function warnText(): string {
  return loggerMocks.warn.mock.calls.map((c) => String(c[0])).join('\n');
}

beforeEach(() => {
  vi.clearAllMocks();
  mockStsSend.mockResolvedValue({ Account: ACCOUNT });
  stateBackendMocks.getRawObject.mockImplementation(async (key: string) =>
    key === MARKER_KEY ? MARKER_BODY : null
  );
  stateBackendMocks.listRawKeys.mockResolvedValue([]);
  stateBackendMocks.listRawObjects.mockResolvedValue([]);
  stateBackendMocks.deleteRawObjects.mockResolvedValue(undefined);
  stateBackendMocks.purgeNoncurrentVersions.mockResolvedValue(undefined);
  mockS3Send.mockResolvedValue({ Contents: [], IsTruncated: false });
  mockEcrSend.mockResolvedValue({ imageDetails: [] });
  mockQuestion.mockResolvedValue('y');
});

describe('cdkd gc: abandoned custom-resource response placeholders (issue #2052)', () => {
  it('DELETES an abandoned placeholder older than the cutoff', async () => {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
    ]);

    await runGc(['--yes']);

    expect(deletedResponseKeys()).toEqual([ABANDONED_KEY]);
  });

  it('KEEPS a placeholder a concurrent run may still write to', async () => {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: IN_FLIGHT_KEY, lastModified: RECENT, size: 0 },
    ]);

    await runGc(['--yes']);

    expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
    expect(infoText()).toContain('Nothing to garbage-collect');
  });

  it('separates the two in one bucket, rather than collecting or sparing both', async () => {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
      { key: IN_FLIGHT_KEY, lastModified: RECENT, size: 0 },
    ]);

    await runGc(['--yes']);

    expect(deletedResponseKeys()).toEqual([ABANDONED_KEY]);
  });

  it('scopes the listing to the prefix the PROVIDER writes under', async () => {
    await runGc(['--yes']);

    expect(stateBackendMocks.listRawObjects).toHaveBeenCalledWith(
      `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/`
    );
  });

  it('deletes nothing under --dry-run, but names the placeholder in the plan', async () => {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
    ]);

    await runGc(['--dry-run']);

    expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
    expect(infoText()).toContain(ABANDONED_KEY);
    expect(infoText()).toContain('abandoned custom-resource response');
  });

  it('deletes nothing when the confirmation is declined', async () => {
    // `promptGcConfirm` hard-errors off a TTY, so stub isTTY.
    const realIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    mockQuestion.mockResolvedValue('n');
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
    ]);

    try {
      await runGc([]);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', {
        value: realIsTTY,
        configurable: true,
      });
    }

    expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
    expect(infoText()).toContain('gc cancelled');
  });

  it('sweeps even when the region is not opted in to cdkd ASSET storage', async () => {
    stateBackendMocks.getRawObject.mockResolvedValue(null);
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
    ]);

    await runGc(['--yes']);

    expect(deletedResponseKeys()).toEqual([ABANDONED_KEY]);
    expect(infoText()).toContain('not opted in to cdkd asset storage');
  });

  it('says it is CONTINUING past the missing marker, in a run that deletes nothing', async () => {
    // Assert "Continuing with": the other no-marker message also says "not opted in" but skips the
    // sweep.
    stateBackendMocks.getRawObject.mockResolvedValue(null);
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
    ]);

    await runGc(['--dry-run']);

    expect(infoText()).toContain(
      "Continuing with the state bucket's abandoned custom-resource response placeholders."
    );
    expect(infoText()).toContain(`s3://${STATE_BUCKET}/${ABANDONED_KEY}`);
    expect(infoText()).not.toContain('nothing to garbage-collect');
  });

  it('still reports "nothing to garbage-collect" with no marker AND no placeholders', async () => {
    stateBackendMocks.getRawObject.mockResolvedValue(null);

    await runGc(['--yes']);

    expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
    expect(infoText()).toContain('nothing to garbage-collect');
  });

  it('refuses even for a region with NO asset marker, which used to return first', async () => {
    stateBackendMocks.getRawObject.mockResolvedValue(null);
    stateBackendMocks.listRawKeys.mockResolvedValue(['cdkd/SomeStack/us-east-1/lock.json']);

    await expect(runGc(['--yes'])).rejects.toThrow(/active lock/);

    expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
  });

  it('reports a placeholder delete failure with the GC_DELETE_FAILED identity', async () => {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
      { key: `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/cdkd-1756000000001-d4e5f6.json`, lastModified: OLD, size: 8 },
    ]);
    stateBackendMocks.deleteRawObjects.mockRejectedValue(
      new Error('Failed to delete 1 object(s) from state bucket: k (AccessDenied: )')
    );

    const caught = await runGc(['--yes']).catch((e: unknown) => e);
    expect(caught).toMatchObject({ code: 'GC_DELETE_FAILED' });
    expect((caught as Error).message).toContain(
      `Failed to delete abandoned custom-resource response placeholder(s) from ${STATE_BUCKET}:`
    );
    expect((caught as Error).message).not.toMatch(
      /Failed to delete \d+ abandoned custom-resource/
    );
    expect((caught as Error).message).toContain('Failed to delete 1 object(s)');
  });

  it('prints no "Deleted 0 ..." line when there is nothing to collect', async () => {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: IN_FLIGHT_KEY, lastModified: RECENT, size: 0 },
    ]);
    mockS3Send.mockResolvedValue({
      Contents: [{ Key: 'garbage-old.zip', Size: 10, LastModified: OLD }],
      IsTruncated: false,
    });

    await runGc(['--yes']);

    expect(infoText()).toContain(`✓ Deleted 1 object(s) (10 B) from ${ASSET_BUCKET}`);
    expect(infoText()).not.toContain('Deleted 0 abandoned custom-resource response');
  });

  it('refuses to sweep while a stack lock is held', async () => {
    stateBackendMocks.listRawKeys.mockResolvedValue(['cdkd/SomeStack/us-east-1/lock.json']);
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
    ]);

    await expect(runGc(['--yes'])).rejects.toThrow(/active lock/);

    expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
  });
});

describe('cdkd gc: only the producer\'s own key shape is swept (issue #2052)', () => {
  it('does NOT collect state written under a colliding --state-prefix', async () => {
    stateBackendMocks.listRawObjects.mockImplementation(async (prefix: string) =>
      prefix !== `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/` ? [] : [
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
      {
        key: `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/MyStack/us-east-1/state.json`,
        lastModified: OLD,
        size: 900,
      },
      {
        key: `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/MyStack/us-east-1/lock.json`,
        lastModified: OLD,
        size: 90,
      },
      {
        key: `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/_index/us-east-1/exports.json`,
        lastModified: OLD,
        size: 40,
      },
    ]
    );

    await runGc(['--yes']);

    expect(deletedResponseKeys()).toEqual([ABANDONED_KEY]);
  });

  it('DOES collect a placeholder whose random suffix is EMPTY', async () => {
    // `Math.random().toString(36).substring(7)` can be '', so the provider really writes
    // `cdkd-<epoch>-.json`.
    const emptySuffixKey = `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/cdkd-1756180000000-.json`;
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: emptySuffixKey, lastModified: OLD, size: 0 },
    ]);

    await runGc(['--yes']);

    expect(deletedResponseKeys()).toEqual([emptySuffixKey]);
  });

  it('names the STATE bucket in the plan, not the asset bucket', async () => {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
    ]);

    await runGc(['--dry-run']);

    expect(infoText()).toContain(`s3://${STATE_BUCKET}/${ABANDONED_KEY}`);
  });
});

describe('cdkd gc: the consent surface and the reclaim totals (issue #2052)', () => {
  function withOneAssetAndOnePlaceholder(): void {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
    ]);
    mockS3Send.mockResolvedValue({
      Contents: [{ Key: 'garbage-old.zip', Size: 10, LastModified: OLD }],
      IsTruncated: false,
    });
  }

  it('asks for consent over the WIDENED blast radius, not over "assets"', async () => {
    withOneAssetAndOnePlaceholder();

    await runGc(['--yes']);

    expect(warnText()).toContain(`cdkd gc will delete the following (region: ${REGION}):`);
    expect(warnText()).not.toContain('unreferenced assets');
    expect(warnText()).toContain(`s3://${STATE_BUCKET}/${ABANDONED_KEY}`);
  });

  it('counts placeholder bytes in the plan total the user consents to', async () => {
    withOneAssetAndOnePlaceholder();

    await runGc(['--yes']);

    expect(warnText()).toContain(
      'Total: 1 S3 object(s) (10 B) + 0 ECR image(s) (0 B) + ' +
        '1 custom-resource response placeholder(s) (512 B) = 522 B reclaimable'
    );
  });

  it('counts placeholder bytes in the --dry-run total as well', async () => {
    withOneAssetAndOnePlaceholder();

    await runGc(['--dry-run']);

    expect(infoText()).toContain('(512 B) = 522 B reclaimable');
  });

  it('counts placeholder bytes in the final reclaimed total', async () => {
    withOneAssetAndOnePlaceholder();

    await runGc(['--yes']);

    expect(infoText()).toContain('✓ gc completed: 522 B reclaimed');
  });
});

describe('listResponsePlaceholderCandidates (issue #2052)', () => {
  const logger = { debug: vi.fn() };

  it('applies the cutoff strictly, so an object exactly at it is KEPT', async () => {
    const cutoff = Date.now() - 1000;
    const atBoundary = `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/cdkd-1-aaa.json`;
    const older = `${CUSTOM_RESOURCE_RESPONSE_PREFIX}/cdkd-2-bbb.json`;
    const backend = {
      listRawObjects: vi.fn(async () => [
        { key: atBoundary, lastModified: new Date(cutoff), size: 1 },
        { key: older, lastModified: new Date(cutoff - 1), size: 1 },
      ]),
    };

    const candidates = await listResponsePlaceholderCandidates(backend, cutoff, logger);

    expect(candidates.map((c) => c.key)).toEqual([older]);
  });

  it('returns an empty list when the prefix holds nothing', async () => {
    const backend = { listRawObjects: vi.fn(async () => []) };
    await expect(listResponsePlaceholderCandidates(backend, Date.now(), logger)).resolves.toEqual(
      []
    );
  });
});

describe('cdkd gc: the collected placeholders are purged, not just delete-markered (issue #2340)', () => {
  it('purges the NONCURRENT versions of exactly the collected keys', async () => {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
      { key: IN_FLIGHT_KEY, lastModified: RECENT, size: 0 },
    ]);

    await runGc(['--yes']);

    expect(stateBackendMocks.purgeNoncurrentVersions).toHaveBeenCalledTimes(1);
    const [keys, options] = stateBackendMocks.purgeNoncurrentVersions.mock.calls[0]! as [
      string[],
      { listPrefix?: string },
    ];
    expect(keys).toEqual([ABANDONED_KEY]);
    expect(deletedResponseKeys()).toEqual(keys);
    expect(options.listPrefix).toBe(`${CUSTOM_RESOURCE_RESPONSE_PREFIX}/`);
  });

  it('purges AFTER the delete, so the delete marker is the surviving CURRENT version', async () => {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
    ]);
    const order: string[] = [];
    stateBackendMocks.deleteRawObjects.mockImplementation(async () => {
      order.push('delete');
    });
    stateBackendMocks.purgeNoncurrentVersions.mockImplementation(async () => {
      order.push('purge');
    });

    await runGc(['--yes']);

    expect(order).toEqual(['delete', 'purge']);
  });

  it('does not purge when nothing was collected', async () => {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: IN_FLIGHT_KEY, lastModified: RECENT, size: 0 },
    ]);

    await runGc(['--yes']);

    expect(stateBackendMocks.deleteRawObjects).not.toHaveBeenCalled();
    expect(stateBackendMocks.purgeNoncurrentVersions).not.toHaveBeenCalled();
  });

  it('a rejecting purge does NOT mask the delete\'s GC_DELETE_FAILED identity', async () => {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
    ]);
    stateBackendMocks.deleteRawObjects.mockRejectedValue(new Error('AccessDenied on one key'));
    stateBackendMocks.purgeNoncurrentVersions.mockRejectedValue(
      new Error('purge blew up in the finally')
    );

    await expect(runGc(['--yes'])).rejects.toThrow(
      /Failed to delete abandoned custom-resource response placeholder/
    );
    await expect(runGc(['--yes'])).rejects.not.toThrow(/purge blew up in the finally/);
  });

  it('still purges when the delete PARTIALLY failed', async () => {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
    ]);
    stateBackendMocks.deleteRawObjects.mockRejectedValue(
      new Error('Failed to delete 1 object(s) from bucket: k (AccessDenied: )')
    );

    await expect(runGc(['--yes'])).rejects.toThrow(
      /Failed to delete abandoned custom-resource response placeholder/
    );

    expect(stateBackendMocks.purgeNoncurrentVersions).toHaveBeenCalledTimes(1);
    expect(stateBackendMocks.purgeNoncurrentVersions.mock.calls[0]![0]).toEqual([ABANDONED_KEY]);
  });

  it('a rejecting purge neither fails the run nor swallows the success line', async () => {
    stateBackendMocks.listRawObjects.mockResolvedValue([
      { key: ABANDONED_KEY, lastModified: OLD, size: 512 },
    ]);
    stateBackendMocks.purgeNoncurrentVersions.mockRejectedValue(
      new Error('AccessDenied: s3:ListBucketVersions')
    );

    await expect(runGc(['--yes'])).resolves.toBeUndefined();

    expect(deletedResponseKeys()).toContain(ABANDONED_KEY);
    expect(infoText()).toContain('abandoned custom-resource response');
    expect(warnText()).toContain('remain readable via GetObject with a VersionId');
    expect(warnText()).toContain('AccessDenied: s3:ListBucketVersions');
  });
});
