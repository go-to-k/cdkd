import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  resolveStateBucketWithDefaultMock: vi.fn(),
  getRawObjectMock: vi.fn(),
  awsClientsCtorMock: vi.fn(),
  parseBootstrapMarkerMock: vi.fn(),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: mocks.resolveStateBucketWithDefaultMock,
}));

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    destroyClient: vi.fn(),
    getRawObject: mocks.getRawObjectMock,
  })),
}));

/**
 * Keep the REAL AwsClients (subclassed to record config): the lifecycle test needs a genuine
 * instance.
 */
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/aws-clients.js')>();
  return {
    ...actual,
    AwsClients: class RecordingAwsClients extends actual.AwsClients {
      constructor(config: ConstructorParameters<typeof actual.AwsClients>[0] = {}) {
        mocks.awsClientsCtorMock(config);
        super(config);
      }
    },
  };
});

vi.mock('../../../src/assets/asset-storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/assets/asset-storage.js')>();
  return {
    ...actual,
    parseBootstrapMarker: (body: string, key: string) => {
      mocks.parseBootstrapMarkerMock(body, key);
      return actual.parseBootstrapMarker(body, key);
    },
  };
});

import { loadBootstrapContainerRepo } from '../../../src/cli/commands/local-state-loader.js';
import { getAwsClients, resetAwsClients } from '../../../src/utils/aws-clients.js';

describe('loadBootstrapContainerRepo (issue #1025)', () => {
  beforeEach(() => {
    resetAwsClients();
    mocks.resolveStateBucketWithDefaultMock.mockReset();
    mocks.getRawObjectMock.mockReset();
    mocks.awsClientsCtorMock.mockReset();
    mocks.parseBootstrapMarkerMock.mockReset();
  });

  afterEach(() => {
    resetAwsClients();
  });

  it('returns the marker containerRepo when the bootstrap marker is present', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.getRawObjectMock.mockResolvedValue(
      JSON.stringify({
        assetBucket: 'my-custom-bucket',
        containerRepo: 'my-custom-repo',
        assetSupportVersion: 1,
        createdAt: '2026-07-17T00:00:00.000Z',
      })
    );

    const repo = await loadBootstrapContainerRepo('us-east-1', {
      statePrefix: 'cdkd',
      region: 'us-east-1',
    });

    expect(repo).toBe('my-custom-repo');
    expect(mocks.getRawObjectMock).toHaveBeenCalledWith('cdkd-bootstrap/us-east-1.json');
  });

  it('returns undefined when the marker object does not exist (null body)', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.getRawObjectMock.mockResolvedValue(null);

    const repo = await loadBootstrapContainerRepo('us-east-1', {
      statePrefix: 'cdkd',
      region: 'us-east-1',
    });

    expect(repo).toBeUndefined();
  });

  it('returns undefined (never throws) when the state bucket cannot be resolved', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockRejectedValue(new Error('bucket lookup failed'));

    const repo = await loadBootstrapContainerRepo('us-east-1', {
      statePrefix: 'cdkd',
      region: 'us-east-1',
    });

    expect(repo).toBeUndefined();
    expect(mocks.getRawObjectMock).not.toHaveBeenCalled();
  });

  it('returns undefined (never throws) when the marker body is malformed JSON', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.getRawObjectMock.mockResolvedValue('{not-json');

    const repo = await loadBootstrapContainerRepo('us-east-1', {
      statePrefix: 'cdkd',
      region: 'us-east-1',
    });

    expect(repo).toBeUndefined();
  });

  it('returns undefined (never throws) when the marker is missing required fields', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.getRawObjectMock.mockResolvedValue(JSON.stringify({ assetBucket: 'only-bucket' }));

    const repo = await loadBootstrapContainerRepo('us-east-1', {
      statePrefix: 'cdkd',
      region: 'us-east-1',
    });

    expect(repo).toBeUndefined();
  });

  it('returns undefined (never throws) when the S3 read itself fails', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.getRawObjectMock.mockRejectedValue(new Error('access denied'));

    const repo = await loadBootstrapContainerRepo('us-east-1', {
      statePrefix: 'cdkd',
      region: 'us-east-1',
    });

    expect(repo).toBeUndefined();
  });

  it('falls back through the region chain to the synth region for the marker key', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.getRawObjectMock.mockResolvedValue(null);
    const savedRegion = process.env['AWS_REGION'];
    const savedDefaultRegion = process.env['AWS_DEFAULT_REGION'];
    delete process.env['AWS_REGION'];
    delete process.env['AWS_DEFAULT_REGION'];
    try {
      await loadBootstrapContainerRepo('eu-west-1', { statePrefix: 'cdkd' });
      expect(mocks.getRawObjectMock).toHaveBeenCalledWith('cdkd-bootstrap/eu-west-1.json');
    } finally {
      if (savedRegion !== undefined) process.env['AWS_REGION'] = savedRegion;
      if (savedDefaultRegion !== undefined) process.env['AWS_DEFAULT_REGION'] = savedDefaultRegion;
    }
  });

  it('prefers --stack-region over the synth/env regions for the marker key', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.getRawObjectMock.mockResolvedValue(null);
    const savedRegion = process.env['AWS_REGION'];
    process.env['AWS_REGION'] = 'us-east-1';
    try {
      await loadBootstrapContainerRepo('ap-northeast-1', {
        statePrefix: 'cdkd',
        stackRegion: 'eu-west-1',
      });
      expect(mocks.getRawObjectMock).toHaveBeenCalledWith('cdkd-bootstrap/eu-west-1.json');
    } finally {
      if (savedRegion !== undefined) process.env['AWS_REGION'] = savedRegion;
      else delete process.env['AWS_REGION'];
    }
  });

  it('prefers the synth region over the ambient env region for the marker key', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.getRawObjectMock.mockResolvedValue(null);
    const savedRegion = process.env['AWS_REGION'];
    process.env['AWS_REGION'] = 'us-east-1';
    try {
      await loadBootstrapContainerRepo('ap-northeast-1', { statePrefix: 'cdkd' });
      expect(mocks.getRawObjectMock).toHaveBeenCalledWith('cdkd-bootstrap/ap-northeast-1.json');
    } finally {
      if (savedRegion !== undefined) process.env['AWS_REGION'] = savedRegion;
      else delete process.env['AWS_REGION'];
    }
  });

  describe('marker-key region case (issue #1836)', () => {
    const markerBody = JSON.stringify({
      assetBucket: 'my-custom-bucket',
      containerRepo: 'my-custom-repo',
      assetSupportVersion: 1,
      createdAt: '2026-07-17T00:00:00.000Z',
    });

    const withEnvRegion = async (value: string, fn: () => Promise<void>): Promise<void> => {
      const saved = process.env['AWS_REGION'];
      process.env['AWS_REGION'] = value;
      try {
        await fn();
      } finally {
        if (saved !== undefined) process.env['AWS_REGION'] = saved;
        else delete process.env['AWS_REGION'];
      }
    };

    it('probes the CANONICAL key first for an upper-cased region', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(markerBody);

      await withEnvRegion('CN-NORTH-1', async () => {
        const repo = await loadBootstrapContainerRepo(undefined, { statePrefix: 'cdkd' });
        expect(repo).toBe('my-custom-repo');
      });

      expect(mocks.getRawObjectMock.mock.calls).toEqual([['cdkd-bootstrap/cn-north-1.json']]);
    });

    it('falls back to the RAW spelling a raw-region `cdkd bootstrap` wrote', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(markerBody);

      await withEnvRegion('US-EAST-1', async () => {
        const repo = await loadBootstrapContainerRepo(undefined, { statePrefix: 'cdkd' });
        expect(repo).toBe('my-custom-repo');
      });

      expect(mocks.getRawObjectMock.mock.calls).toEqual([
        ['cdkd-bootstrap/us-east-1.json'],
        ['cdkd-bootstrap/US-EAST-1.json'],
      ]);
    });

    it('returns undefined when NEITHER spelling has a marker', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(null);

      await withEnvRegion('US-EAST-1', async () => {
        const repo = await loadBootstrapContainerRepo(undefined, { statePrefix: 'cdkd' });
        expect(repo).toBeUndefined();
      });

      expect(mocks.getRawObjectMock.mock.calls).toEqual([
        ['cdkd-bootstrap/us-east-1.json'],
        ['cdkd-bootstrap/US-EAST-1.json'],
      ]);
    });

    it('issues exactly ONE probe for an already-canonical region', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(null);

      await withEnvRegion('cn-north-1', async () => {
        await loadBootstrapContainerRepo(undefined, { statePrefix: 'cdkd' });
      });

      expect(mocks.getRawObjectMock.mock.calls).toEqual([['cdkd-bootstrap/cn-north-1.json']]);
    });

    it('resolves the state bucket from the FOLDED region', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(null);

      await withEnvRegion('CN-NORTH-1', async () => {
        await loadBootstrapContainerRepo(undefined, { statePrefix: 'cdkd' });
      });

      expect(mocks.resolveStateBucketWithDefaultMock).toHaveBeenCalledWith(
        undefined,
        'cn-north-1'
      );
      expect(mocks.resolveStateBucketWithDefaultMock).not.toHaveBeenCalledWith(
        undefined,
        'CN-NORTH-1'
      );
    });

    it('falls back to the RAW --stack-region spelling for the second probe', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(markerBody);

      const repo = await loadBootstrapContainerRepo(undefined, {
        statePrefix: 'cdkd',
        stackRegion: 'us-east-1',
        rawStackRegion: 'US-EAST-1',
      });

      expect(repo).toBe('my-custom-repo');
      expect(mocks.getRawObjectMock.mock.calls).toEqual([
        ['cdkd-bootstrap/us-east-1.json'],
        ['cdkd-bootstrap/US-EAST-1.json'],
      ]);
    });

    it('issues ONE probe when the raw --stack-region was already canonical', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(null);

      await loadBootstrapContainerRepo(undefined, {
        statePrefix: 'cdkd',
        stackRegion: 'us-east-1',
        rawStackRegion: 'us-east-1',
      });

      expect(mocks.getRawObjectMock.mock.calls).toEqual([['cdkd-bootstrap/us-east-1.json']]);
    });

    it('lets --region outrank the raw --stack-region, as the chain says', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(null);

      await loadBootstrapContainerRepo(undefined, {
        statePrefix: 'cdkd',
        region: 'eu-west-1',
        stackRegion: 'us-east-1',
        rawStackRegion: 'US-EAST-1',
      });

      expect(mocks.getRawObjectMock.mock.calls).toEqual([['cdkd-bootstrap/eu-west-1.json']]);
    });

    it('falls back to the RAW env spelling captured before the entry fold', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(markerBody);

      await withEnvRegion('us-east-1', async () => {
        const repo = await loadBootstrapContainerRepo(undefined, {
          statePrefix: 'cdkd',
          rawEnvRegion: 'US-EAST-1',
        });
        expect(repo).toBe('my-custom-repo');
      });

      expect(mocks.getRawObjectMock.mock.calls).toEqual([
        ['cdkd-bootstrap/us-east-1.json'],
        ['cdkd-bootstrap/US-EAST-1.json'],
      ]);
    });

    it('issues ONE probe when the captured env spelling was already canonical', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(null);

      await withEnvRegion('us-east-1', async () => {
        await loadBootstrapContainerRepo(undefined, {
          statePrefix: 'cdkd',
          rawEnvRegion: 'us-east-1',
        });
      });

      expect(mocks.getRawObjectMock.mock.calls).toEqual([['cdkd-bootstrap/us-east-1.json']]);
    });

    it('keeps the raw env spelling BELOW the synth region', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(null);

      await loadBootstrapContainerRepo('ap-northeast-1', {
        statePrefix: 'cdkd',
        rawEnvRegion: 'US-EAST-1',
      });

      expect(mocks.getRawObjectMock.mock.calls).toEqual([['cdkd-bootstrap/ap-northeast-1.json']]);
    });

    it('reaches the raw-env marker when the synth region is the same region, canonical', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(markerBody);

      const repo = await loadBootstrapContainerRepo('us-east-1', {
        statePrefix: 'cdkd',
        rawEnvRegion: 'US-EAST-1',
      });

      expect(repo).toBe('my-custom-repo');
      expect(mocks.getRawObjectMock.mock.calls).toEqual([
        ['cdkd-bootstrap/us-east-1.json'],
        ['cdkd-bootstrap/US-EAST-1.json'],
      ]);
    });

    it('lets an explicit --stack-region keep its own raw spelling over the env one', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(null);

      await loadBootstrapContainerRepo('us-east-1', {
        statePrefix: 'cdkd',
        stackRegion: 'us-east-1',
        rawStackRegion: 'us-east-1',
        rawEnvRegion: 'US-EAST-1',
      });

      expect(mocks.getRawObjectMock.mock.calls).toEqual([['cdkd-bootstrap/us-east-1.json']]);
    });

    it('parses the marker under the KEY the probe actually hit', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(markerBody);

      await withEnvRegion('US-EAST-1', async () => {
        await loadBootstrapContainerRepo(undefined, { statePrefix: 'cdkd' });
      });

      expect(mocks.parseBootstrapMarkerMock).toHaveBeenCalledWith(
        markerBody,
        'cdkd-bootstrap/US-EAST-1.json'
      );
    });

    it('parses the marker under the CANONICAL key when the first probe hits', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(markerBody);

      await withEnvRegion('US-EAST-1', async () => {
        await loadBootstrapContainerRepo(undefined, { statePrefix: 'cdkd' });
      });

      expect(mocks.parseBootstrapMarkerMock).toHaveBeenCalledWith(
        markerBody,
        'cdkd-bootstrap/us-east-1.json'
      );
    });

    it('builds the S3 client with the FOLDED --region', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(null);

      await loadBootstrapContainerRepo(undefined, {
        statePrefix: 'cdkd',
        region: 'CN-NORTH-1',
      });

      const config = (mocks.awsClientsCtorMock.mock.calls[0]?.[0] ?? {}) as Record<string, unknown>;
      expect(config['region']).toBe('cn-north-1');
      expect(config['region']).not.toBe('CN-NORTH-1');
    });

    it('leaves an already-canonical --region byte-identical on the S3 client', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(null);

      await loadBootstrapContainerRepo(undefined, {
        statePrefix: 'cdkd',
        region: 'cn-north-1',
      });

      const config = (mocks.awsClientsCtorMock.mock.calls[0]?.[0] ?? {}) as Record<string, unknown>;
      expect(config['region']).toBe('cn-north-1');
    });

    it('omits the client region entirely when --region is absent', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(null);

      await loadBootstrapContainerRepo('us-east-1', { statePrefix: 'cdkd' });

      const config = (mocks.awsClientsCtorMock.mock.calls[0]?.[0] ?? {}) as Record<string, unknown>;
      expect('region' in config).toBe(false);
    });

    it('treats a BLANK --region as absent on the S3 client', async () => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.getRawObjectMock.mockResolvedValue(null);

      await loadBootstrapContainerRepo('us-east-1', { statePrefix: 'cdkd', region: '' });

      const config = (mocks.awsClientsCtorMock.mock.calls[0]?.[0] ?? {}) as Record<string, unknown>;
      expect('region' in config).toBe(false);
    });
  });

  it('resets globalClients after the read so no destroyed reference leaks', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.getRawObjectMock.mockResolvedValue(null);

    await loadBootstrapContainerRepo('us-east-1', {
      statePrefix: 'cdkd',
      region: 'us-east-1',
    });

    const fresh = getAwsClients();
    expect(() => fresh.s3).not.toThrow();
  });
});
