import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const mocks = vi.hoisted(() => ({
  resolveStateBucketWithDefaultMock: vi.fn(),
  verifyBucketExistsMock: vi.fn(),
  listStacksMock: vi.fn(),
  getStateMock: vi.fn(),
  backendCtorMock: vi.fn(),
  /**
   * `--region` picks the endpoint via `new AwsClients`; `S3StateBackend`'s own bag only supplies
   * profile/credentials.
   */
  awsClientsCtorMock: vi.fn(),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: mocks.resolveStateBucketWithDefaultMock,
}));

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn((...args: unknown[]) => {
    mocks.backendCtorMock(...args);
    return {
      verifyBucketExists: mocks.verifyBucketExistsMock,
      listStacks: mocks.listStacksMock,
      getState: mocks.getStateMock,
    };
  }),
}));

/**
 * Keep the real `AwsClients` (subclassed): a wholesale mock makes the lifecycle assertions
 * vacuous.
 */
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/utils/aws-clients.js')>();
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

import { loadStateForStack } from '../../../src/cli/commands/local-state-loader.js';
import { recordEmulatorDefaultRegion } from '../../../src/utils/emulator-default-region.js';
import { getAwsClients, resetAwsClients } from '../../../src/utils/aws-clients.js';
import { getLogger } from '../../../src/utils/logger.js';
import {
  PASTE_PAYLOADS,
  expectNoCommandBesideDisplay,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';

const warnSpy = vi.spyOn(getLogger(), 'warn');

async function withEnvRegion(
  values: { AWS_REGION?: string; AWS_DEFAULT_REGION?: string },
  fn: () => Promise<void>
): Promise<void> {
  const saved = {
    AWS_REGION: process.env['AWS_REGION'],
    AWS_DEFAULT_REGION: process.env['AWS_DEFAULT_REGION'],
  };
  for (const key of ['AWS_REGION', 'AWS_DEFAULT_REGION'] as const) {
    const next = values[key];
    if (next === undefined) delete process.env[key];
    else process.env[key] = next;
  }
  try {
    await fn();
  } finally {
    for (const key of ['AWS_REGION', 'AWS_DEFAULT_REGION'] as const) {
      const prev = saved[key];
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  }
}

describe('loadStateForStack — globalClients lifecycle', () => {
  beforeEach(() => {
    resetAwsClients();
    mocks.resolveStateBucketWithDefaultMock.mockReset();
    mocks.verifyBucketExistsMock.mockReset();
    mocks.listStacksMock.mockReset();
    mocks.getStateMock.mockReset();
    mocks.backendCtorMock.mockReset();
    mocks.awsClientsCtorMock.mockReset();
    warnSpy.mockReset();
    warnSpy.mockImplementation(() => {});
  });

  afterEach(() => {
    resetAwsClients();
  });

  it('resets globalClients after a successful load so no destroyed reference leaks', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.verifyBucketExistsMock.mockResolvedValue(undefined);
    mocks.listStacksMock.mockResolvedValue([{ stackName: 'MyStack', region: 'us-east-1' }]);
    mocks.getStateMock.mockResolvedValue({
      state: { stackName: 'MyStack', resources: {} },
      etag: 'abc',
    });

    const result = await loadStateForStack('MyStack', 'us-east-1', {
      statePrefix: 'cdkd',
      region: 'us-east-1',
    });

    expect(result?.region).toBe('us-east-1');
    expect(result?.stateBucket).toBe('test-bucket');
    const fresh = getAwsClients();
    const fresh2 = getAwsClients();
    expect(fresh).toBe(fresh2);
    expect(() => fresh.s3).not.toThrow();
  });

  it('scopedClients: the read publishes nothing global and leaves an existing global intact (mixed mode, #6150)', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.verifyBucketExistsMock.mockImplementation(async () => {
      expect(getAwsClients()).toBe(before);
    });
    mocks.listStacksMock.mockResolvedValue([{ stackName: 'MyStack', region: 'us-east-1' }]);
    mocks.getStateMock.mockResolvedValue({ state: { stackName: 'MyStack', resources: {} }, etag: 'e' });
    const before = getAwsClients();
    const result = await loadStateForStack('MyStack', 'us-east-1', {
      statePrefix: 'cdkd',
      region: 'us-east-1',
      scopedClients: true,
    });
    expect(result?.region).toBe('us-east-1');
    expect(mocks.verifyBucketExistsMock).toHaveBeenCalledTimes(1);
    expect(getAwsClients()).toBe(before);
  });

  it("warn: the read's warnings go to the given sink instead of the logger", async () => {
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.verifyBucketExistsMock.mockResolvedValue(undefined);
    mocks.listStacksMock.mockResolvedValue([]);
    const sink = vi.fn();
    const result = await loadStateForStack('MyStack', 'us-east-1', {
      statePrefix: 'cdkd',
      region: 'us-east-1',
      warn: sink,
    });
    expect(result).toBeUndefined();
    expect(sink).toHaveBeenCalledTimes(1);
    expect(String(sink.mock.calls[0]![0])).toContain('no cdkd state found');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('resets globalClients after a bucket-resolution failure (warn-and-fall-back path)', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockRejectedValue(new Error('bucket lookup failed'));

    const result = await loadStateForStack('MyStack', 'us-east-1', {
      statePrefix: 'cdkd',
      region: 'us-east-1',
    });

    expect(result).toBeUndefined();
    const fresh = getAwsClients();
    expect(() => fresh.s3).not.toThrow();
  });

  describe('--stack-region region case (issue #1836)', () => {
    const primeState = (refs: { stackName: string; region?: string }[]): void => {
      mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
      mocks.verifyBucketExistsMock.mockResolvedValue(undefined);
      mocks.listStacksMock.mockResolvedValue(refs);
      mocks.getStateMock.mockResolvedValue({
        state: { stackName: 'MyStack', resources: {} },
        etag: 'abc',
      });
    };

    /**
     * Mirrors a real CLI run (folded value plus raw capture); a raw `stackRegion` alone is
     * unreachable.
     */
    const cliStackRegion = (raw: string): { stackRegion: string; rawStackRegion: string } => ({
      stackRegion: raw.toLowerCase(),
      rawStackRegion: raw,
    });

    it('matches an upper-cased --stack-region against a canonical state record', async () => {
      primeState([{ stackName: 'MyStack', region: 'us-east-1' }]);

      const result = await loadStateForStack('MyStack', undefined, {
        statePrefix: 'cdkd',
        ...cliStackRegion('US-EAST-1'),
      });

      expect(result?.region).toBe('us-east-1');
      expect(mocks.getStateMock).toHaveBeenCalledWith('MyStack', 'us-east-1', { readOnly: true });
    });

    it('leaves an already-canonical --stack-region byte-identical', async () => {
      primeState([{ stackName: 'MyStack', region: 'us-east-1' }]);

      const result = await loadStateForStack('MyStack', undefined, {
        statePrefix: 'cdkd',
        ...cliStackRegion('us-east-1'),
      });

      expect(result?.region).toBe('us-east-1');
      expect(mocks.getStateMock).toHaveBeenCalledWith('MyStack', 'us-east-1', { readOnly: true });
    });

    it('keys getState with the RECORD spelling when the record is the upper-cased side', async () => {
      primeState([{ stackName: 'MyStack', region: 'US-EAST-1' }]);

      const result = await loadStateForStack('MyStack', undefined, {
        statePrefix: 'cdkd',
        ...cliStackRegion('us-east-1'),
      });

      expect(result?.region).toBe('US-EAST-1');
      expect(mocks.getStateMock).toHaveBeenCalledWith('MyStack', 'US-EAST-1', { readOnly: true });
      expect(mocks.getStateMock).not.toHaveBeenCalledWith('MyStack', 'us-east-1');
    });

    it('still falls back when the region genuinely differs (the fold is not a wildcard)', async () => {
      primeState([{ stackName: 'MyStack', region: 'us-east-1' }]);

      const result = await loadStateForStack('MyStack', undefined, {
        statePrefix: 'cdkd',
        ...cliStackRegion('eu-west-1'),
      });

      expect(result).toBeUndefined();
      expect(mocks.getStateMock).not.toHaveBeenCalled();
    });

    it('matches the synth region against an upper-cased record, keyed by the record', async () => {
      primeState([
        { stackName: 'MyStack', region: 'US-EAST-1' },
        { stackName: 'MyStack', region: 'eu-west-1' },
      ]);

      const result = await loadStateForStack('MyStack', 'us-east-1', {
        statePrefix: 'cdkd',
      });

      expect(result?.region).toBe('US-EAST-1');
      expect(mocks.getStateMock).toHaveBeenCalledWith('MyStack', 'US-EAST-1', { readOnly: true });
    });

    it('quotes the --stack-region hole when the stack spans regions with no synth match (go-to-k/cdkd#4295)', async () => {
      primeState([
        { stackName: 'MyStack', region: 'ap-south-1' },
        { stackName: 'MyStack', region: 'eu-west-1' },
      ]);

      const result = await loadStateForStack('MyStack', undefined, { statePrefix: 'cdkd' });

      expect(result).toBeUndefined();
      const warned = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('has state in multiple regions');
      expect(warned).toContain("Re-run with --stack-region '<region>'. Falling back.");
    });

    it('names no payload stack or region beside --stack-region (go-to-k/cdkd#4295)', async () => {
      for (const { value } of PASTE_PAYLOADS) {
        warnSpy.mockClear();
        primeState([
          { stackName: value, region: 'ap-south-1' },
          { stackName: value, region: `eu${value}` },
        ]);
        await loadStateForStack(value, undefined, { statePrefix: 'cdkd' });
        const warned = warnSpy.mock.calls
          .map((c) => String(c[0]))
          .find((l) => l.includes('has state in multiple regions'));
        expect(warned, value).toContain(
          'stack a stack name that is not a plain identifier has state in multiple regions (ap-south-1, a region that is not a plain identifier)'
        );
        withPasteDir((dir) => {
          expectNoCommandBesideDisplay(warned!, value);
          expect(spansThatRun(warned!, dir), `${value}: ${warned}`).toEqual([]);
        });
      }
    }, 120_000);

    it('describes a plain region over the 255-character cap (go-to-k/cdkd#4295)', async () => {
      const long = 'a'.repeat(256);
      primeState([
        { stackName: 'MyStack', region: 'ap-south-1' },
        { stackName: 'MyStack', region: long },
      ]);
      await loadStateForStack('MyStack', undefined, { statePrefix: 'cdkd' });
      const warned = warnSpy.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('has state in multiple regions'));
      expect(warned).toContain('(ap-south-1, a region that is not a plain identifier)');
      expect(warned).not.toContain(long);
    });

    it('leaves the canonical synth-region match byte-identical', async () => {
      primeState([
        { stackName: 'MyStack', region: 'us-east-1' },
        { stackName: 'MyStack', region: 'eu-west-1' },
      ]);

      const result = await loadStateForStack('MyStack', 'us-east-1', {
        statePrefix: 'cdkd',
      });

      expect(result?.region).toBe('us-east-1');
      expect(mocks.getStateMock).toHaveBeenCalledWith('MyStack', 'us-east-1', { readOnly: true });
    });

    describe('case-ambiguous records: exact spelling wins (issue #1836)', () => {
      const AMBIGUOUS = [
        // Uppercase first, as ListObjectsV2 returns it (ASCII order).
        { stackName: 'MyStack', region: 'US-EAST-1' },
        { stackName: 'MyStack', region: 'us-east-1' },
      ];

      it('reads the canonical record for a canonical --stack-region', async () => {
        primeState(AMBIGUOUS);

        const result = await loadStateForStack('MyStack', undefined, {
          statePrefix: 'cdkd',
          ...cliStackRegion('us-east-1'),
        });

        expect(result?.region).toBe('us-east-1');
        expect(mocks.getStateMock).toHaveBeenCalledWith('MyStack', 'us-east-1', { readOnly: true });
        expect(mocks.getStateMock).not.toHaveBeenCalledWith('MyStack', 'US-EAST-1');
      });

      it('reads the upper-cased record for an upper-cased --stack-region (mirror image)', async () => {
        primeState(AMBIGUOUS);

        const result = await loadStateForStack('MyStack', undefined, {
          statePrefix: 'cdkd',
          ...cliStackRegion('US-EAST-1'),
        });

        expect(result?.region).toBe('US-EAST-1');
        expect(mocks.getStateMock).toHaveBeenCalledWith('MyStack', 'US-EAST-1', { readOnly: true });
        expect(mocks.getStateMock).not.toHaveBeenCalledWith('MyStack', 'us-east-1');
      });

      it('warns that more than one ref is canonical-equal, naming the one it reads', async () => {
        primeState(AMBIGUOUS);

        await loadStateForStack('MyStack', undefined, {
          statePrefix: 'cdkd',
          ...cliStackRegion('us-east-1'),
        });

        const line = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(line).toContain('case-variant spellings');
        expect(line).toContain('--stack-region');
        expect(line).toContain("Reading 'us-east-1' — matches --stack-region 'us-east-1' exactly");
      });

      it('says NO exact spelling matched when the read is a case recovery', async () => {
        primeState([
          { stackName: 'MyStack', region: 'US-EAST-1' },
          { stackName: 'MyStack', region: 'Us-East-1' },
        ]);

        const result = await loadStateForStack('MyStack', undefined, {
          statePrefix: 'cdkd',
          ...cliStackRegion('us-east-1'),
        });

        expect(result?.region).toBe('US-EAST-1');
        const line = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(line).toContain(
          "no record spells --stack-region 'us-east-1' exactly, so this is a case-insensitive recovery"
        );
        expect(line).not.toContain("matches --stack-region 'us-east-1' exactly");
      });

      it('reads the canonical record for the SYNTH-region branch too', async () => {
        primeState([...AMBIGUOUS, { stackName: 'MyStack', region: 'eu-west-1' }]);

        const result = await loadStateForStack('MyStack', 'us-east-1', {
          statePrefix: 'cdkd',
        });

        expect(result?.region).toBe('us-east-1');
        expect(mocks.getStateMock).toHaveBeenCalledWith('MyStack', 'us-east-1', { readOnly: true });
        expect(mocks.getStateMock).not.toHaveBeenCalledWith('MyStack', 'US-EAST-1');
      });

      it('warns on the synth-region branch as well', async () => {
        primeState([...AMBIGUOUS, { stackName: 'MyStack', region: 'eu-west-1' }]);

        await loadStateForStack('MyStack', 'us-east-1', { statePrefix: 'cdkd' });

        const line = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(line).toContain('case-variant spellings');
        expect(line).toContain('the synth-derived stack region');
      });

      it('does NOT warn about the synth region when --stack-region decides the read', async () => {
        primeState([...AMBIGUOUS, { stackName: 'MyStack', region: 'eu-west-1' }]);

        await loadStateForStack('MyStack', 'us-east-1', {
          statePrefix: 'cdkd',
          ...cliStackRegion('eu-west-1'),
        });

        expect(warnSpy).not.toHaveBeenCalled();
      });

      it('does not warn at all when exactly one ref is canonical-equal', async () => {
        primeState([
          { stackName: 'MyStack', region: 'us-east-1' },
          { stackName: 'MyStack', region: 'eu-west-1' },
        ]);

        await loadStateForStack('MyStack', undefined, {
          statePrefix: 'cdkd',
          ...cliStackRegion('US-EAST-1'),
        });

        expect(warnSpy).not.toHaveBeenCalled();
      });
    });

    describe('region chain + client region folds (issue #1836)', () => {
      const backendClientOpts = (): Record<string, unknown> =>
        (mocks.backendCtorMock.mock.calls[0]?.[2] ?? {}) as Record<string, unknown>;
      const awsClientsConfig = (): Record<string, unknown> =>
        (mocks.awsClientsCtorMock.mock.calls[0]?.[0] ?? {}) as Record<string, unknown>;

      it('ranks an --aws-emulator run default below the synth region (go-to-k/cdkd#6270)', async () => {
        primeState([{ stackName: 'MyStack', region: 'us-west-2' }]);
        await withEnvRegion({ AWS_REGION: 'eu-south-1' }, async () => {
          recordEmulatorDefaultRegion('eu-south-1');
          await loadStateForStack('MyStack', 'us-west-2', { statePrefix: 'cdkd' });
          expect(mocks.resolveStateBucketWithDefaultMock).toHaveBeenLastCalledWith(
            undefined,
            'us-west-2'
          );
          await loadStateForStack('MyStack', undefined, { statePrefix: 'cdkd' });
          expect(mocks.resolveStateBucketWithDefaultMock).toHaveBeenLastCalledWith(
            undefined,
            'eu-south-1'
          );
        });
      });

      it('hands resolveStateBucketWithDefault the FOLDED region from AWS_REGION', async () => {
        primeState([{ stackName: 'MyStack', region: 'cn-north-1' }]);

        await withEnvRegion({ AWS_REGION: 'CN-NORTH-1' }, async () => {
          await loadStateForStack('MyStack', undefined, { statePrefix: 'cdkd' });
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

      it('folds AWS_DEFAULT_REGION too (the second env-var link)', async () => {
        primeState([{ stackName: 'MyStack', region: 'cn-north-1' }]);

        await withEnvRegion({ AWS_DEFAULT_REGION: 'CN-NORTH-1' }, async () => {
          await loadStateForStack('MyStack', undefined, { statePrefix: 'cdkd' });
        });

        expect(mocks.resolveStateBucketWithDefaultMock).toHaveBeenCalledWith(
          undefined,
          'cn-north-1'
        );
      });

      it('leaves an already-canonical AWS_REGION byte-identical', async () => {
        primeState([{ stackName: 'MyStack', region: 'cn-north-1' }]);

        await withEnvRegion({ AWS_REGION: 'cn-north-1' }, async () => {
          await loadStateForStack('MyStack', undefined, { statePrefix: 'cdkd' });
        });

        expect(mocks.resolveStateBucketWithDefaultMock).toHaveBeenCalledWith(
          undefined,
          'cn-north-1'
        );
      });

      it('builds the state backend with the FOLDED --region', async () => {
        primeState([{ stackName: 'MyStack', region: 'cn-north-1' }]);

        await loadStateForStack('MyStack', undefined, {
          statePrefix: 'cdkd',
          region: 'CN-NORTH-1',
        });

        expect(backendClientOpts()['region']).toBe('cn-north-1');
        expect(backendClientOpts()['region']).not.toBe('CN-NORTH-1');
      });

      it('leaves an already-canonical --region byte-identical on the client', async () => {
        primeState([{ stackName: 'MyStack', region: 'cn-north-1' }]);

        await loadStateForStack('MyStack', undefined, {
          statePrefix: 'cdkd',
          region: 'cn-north-1',
        });

        expect(backendClientOpts()['region']).toBe('cn-north-1');
      });

      it('omits the client region entirely when --region is absent', async () => {
        primeState([{ stackName: 'MyStack', region: 'us-east-1' }]);

        await withEnvRegion({}, async () => {
          await loadStateForStack('MyStack', 'us-east-1', { statePrefix: 'cdkd' });
        });

        expect('region' in backendClientOpts()).toBe(false);
        expect('region' in awsClientsConfig()).toBe(false);
      });

      it('builds the S3 CLIENT with the FOLDED --region', async () => {
        primeState([{ stackName: 'MyStack', region: 'cn-north-1' }]);

        await loadStateForStack('MyStack', undefined, {
          statePrefix: 'cdkd',
          region: 'CN-NORTH-1',
        });

        expect(awsClientsConfig()['region']).toBe('cn-north-1');
        expect(awsClientsConfig()['region']).not.toBe('CN-NORTH-1');
      });

      it('leaves an already-canonical --region byte-identical on the S3 client', async () => {
        primeState([{ stackName: 'MyStack', region: 'cn-north-1' }]);

        await loadStateForStack('MyStack', undefined, {
          statePrefix: 'cdkd',
          region: 'cn-north-1',
        });

        expect(awsClientsConfig()['region']).toBe('cn-north-1');
      });

      it('treats a BLANK --region as absent rather than passing region: ""', async () => {
        primeState([{ stackName: 'MyStack', region: 'us-east-1' }]);

        await withEnvRegion({}, async () => {
          await loadStateForStack('MyStack', 'us-east-1', { statePrefix: 'cdkd', region: '' });
        });

        expect('region' in awsClientsConfig()).toBe(false);
        expect('region' in backendClientOpts()).toBe(false);
      });
    });
  });

  it('resets globalClients after a mid-flow error (e.g. verifyBucketExists rejects)', async () => {
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.verifyBucketExistsMock.mockRejectedValue(new Error('access denied'));

    await expect(
      loadStateForStack('MyStack', 'us-east-1', {
        statePrefix: 'cdkd',
        region: 'us-east-1',
      })
    ).rejects.toThrow(/could not access state bucket test-bucket: Error; \d+-character message withheld/);

    const fresh = getAwsClients();
    expect(() => fresh.s3).not.toThrow();
  });
});
