/**
 * go-to-k/cdkd#7885: `readCurrentState` now reads `DurableConfig.KMSKeyArn`
 * and `FileSystemConfigs[].S3FilesConfig`. A baseline captured before that
 * lacks them; `canonicalizeDriftPair` completes it where its shape proves it
 * legacy, so the first drift after upgrading reports nothing and
 * `drift --revert` never sends the absence as a removal (a reset of the
 * durable-state key to an AWS-owned one), while a live change on a current
 * baseline stays drift.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { UpdateFunctionConfigurationCommand } from '@aws-sdk/client-lambda';

const mockSend = vi.fn();
const mockKmsSend = vi.fn();

// The alias lookup (`DescribeKey`) is the only KMS call the hook makes.
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-kms')>();
  return {
    ...actual,
    KMSClient: class {
      send = mockKmsSend;
      destroy(): void {}
    },
  };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return { getLogger: () => logger };
});

import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

const TYPE = 'AWS::Lambda::Function';
const K1 = 'arn:aws:kms:us-west-2:123456789012:key/k1';
const K2 = 'arn:aws:kms:us-west-2:123456789012:key/k2';
const ALIAS = 'arn:aws:kms:us-west-2:123456789012:alias/durable';
const UNREADABLE_ALIAS = 'arn:aws:kms:us-west-2:123456789012:alias/unreadable';
const S3_AP = 'arn:aws:s3files:us-west-2:123456789012:file-system/fs-1/access-point/fsap-1';
const EFS_AP = 'arn:aws:elasticfilesystem:us-west-2:123456789012:access-point/fsap-2';

const provider = new LambdaFunctionProvider();

/** The drift `cdkd drift` reports for an observed baseline, after the pair hook. */
async function driftPaths(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown>
): Promise<string[]> {
  const pair = await provider.canonicalizeDriftPair(TYPE, baseline, aws, properties);
  return calculateResourceDrift(pair.baseline, pair.aws, {
    unionWalkObjects: true,
    resourceType: TYPE,
    ignorePaths: provider.getDriftUnknownPaths(),
  }).map((d) => d.path);
}

const durable = (key?: string): Record<string, unknown> => ({
  ExecutionTimeout: 900,
  RetentionPeriodInDays: 14,
  ...(key !== undefined && { KMSKeyArn: key }),
});

const mount = (arn: string, read?: string): Record<string, unknown> => ({
  Arn: arn,
  LocalMountPath: '/mnt/data',
  ...(read !== undefined && { S3FilesConfig: { DirectS3Read: read } }),
});

interface Case {
  name: string;
  baseline: Record<string, unknown>;
  aws: Record<string, unknown>;
  properties: Record<string, unknown>;
  drift: string[];
}

const CASES: Case[] = [
  // DurableConfig.KMSKeyArn
  {
    name: 'legacy baseline, declared key ARN, same key live: no drift',
    baseline: { DurableConfig: durable() },
    aws: { DurableConfig: durable(K1) },
    properties: { DurableConfig: durable(K1) },
    drift: [],
  },
  {
    name: 'legacy baseline, declared key ARN, another key live: drift',
    baseline: { DurableConfig: durable() },
    aws: { DurableConfig: durable(K2) },
    properties: { DurableConfig: durable(K1) },
    drift: ['DurableConfig.KMSKeyArn'],
  },
  {
    name: 'legacy baseline, declared key ARN, key removed live: drift',
    baseline: { DurableConfig: durable() },
    aws: { DurableConfig: durable() },
    properties: { DurableConfig: durable(K1) },
    drift: ['DurableConfig.KMSKeyArn'],
  },
  {
    // Measured us-west-2 2026-12-09: an alias ARN reads back as the key ARN.
    name: 'legacy baseline, declared alias ARN, its key live: no drift',
    baseline: { DurableConfig: durable() },
    aws: { DurableConfig: durable(K1) },
    properties: { DurableConfig: durable(ALIAS) },
    drift: [],
  },
  {
    name: 'legacy baseline, declared alias ARN, key removed live: drift',
    baseline: { DurableConfig: durable() },
    aws: { DurableConfig: durable() },
    properties: { DurableConfig: durable(ALIAS) },
    drift: ['DurableConfig.KMSKeyArn'],
  },
  {
    name: 'legacy baseline, declared alias ARN, another key live: drift',
    baseline: { DurableConfig: durable() },
    aws: { DurableConfig: durable(K2) },
    properties: { DurableConfig: durable(ALIAS) },
    drift: ['DurableConfig.KMSKeyArn'],
  },
  {
    // The difference stays visible, and a revert sends the alias, never an absent key.
    name: 'legacy baseline, declared alias the lookup cannot read: drift on the alias',
    baseline: { DurableConfig: durable() },
    aws: { DurableConfig: durable(K1) },
    properties: { DurableConfig: durable(UNREADABLE_ALIAS) },
    drift: ['DurableConfig.KMSKeyArn'],
  },
  {
    // A known limit: `drift --accept` of a live key removal drops the path from
    // the baseline, which then reads as legacy, so the removal is reported
    // again (accept warns that it will be) until the next deploy captures it.
    name: 'accepted live removal of a declared key: still drift',
    baseline: { DurableConfig: durable() },
    aws: { DurableConfig: durable() },
    properties: { DurableConfig: durable(K1) },
    drift: ['DurableConfig.KMSKeyArn'],
  },
  {
    name: 'no key declared, one added live: drift',
    baseline: { DurableConfig: durable() },
    aws: { DurableConfig: durable(K1) },
    properties: { DurableConfig: durable() },
    drift: ['DurableConfig.KMSKeyArn'],
  },
  {
    name: 'current baseline holding the key, another key live: drift',
    baseline: { DurableConfig: durable(K1) },
    aws: { DurableConfig: durable(K2) },
    properties: { DurableConfig: durable(ALIAS) },
    drift: ['DurableConfig.KMSKeyArn'],
  },
  {
    name: 'template-born baseline holding the declared alias ARN, its key live: no drift',
    baseline: { DurableConfig: durable(ALIAS) },
    aws: { DurableConfig: durable(K1) },
    properties: { DurableConfig: durable(ALIAS) },
    drift: [],
  },
  {
    name: 'template-born baseline holding the declared alias ARN, another key live: drift',
    baseline: { DurableConfig: durable(ALIAS) },
    aws: { DurableConfig: durable(K2) },
    properties: { DurableConfig: durable(ALIAS) },
    drift: ['DurableConfig.KMSKeyArn'],
  },
  // FileSystemConfigs[].S3FilesConfig
  {
    // Measured go-to-k/cdkd#7683 batch 7: an undeclared S3FilesConfig reads back AUTO.
    name: 'legacy baseline, undeclared S3FilesConfig, AUTO live: no drift',
    baseline: { FileSystemConfigs: [mount(S3_AP)] },
    aws: { FileSystemConfigs: [mount(S3_AP, 'AUTO')] },
    properties: { FileSystemConfigs: [mount(S3_AP)] },
    drift: [],
  },
  {
    name: 'legacy baseline, declared ENABLED, ENABLED live: no drift',
    baseline: { FileSystemConfigs: [mount(S3_AP)] },
    aws: { FileSystemConfigs: [mount(S3_AP, 'ENABLED')] },
    properties: { FileSystemConfigs: [mount(S3_AP, 'ENABLED')] },
    drift: [],
  },
  {
    name: 'legacy baseline, declared ENABLED, DISABLED live: drift',
    baseline: { FileSystemConfigs: [mount(S3_AP)] },
    aws: { FileSystemConfigs: [mount(S3_AP, 'DISABLED')] },
    properties: { FileSystemConfigs: [mount(S3_AP, 'ENABLED')] },
    drift: ['FileSystemConfigs'],
  },
  {
    name: 'current baseline, DirectS3Read changed live: drift',
    baseline: { FileSystemConfigs: [mount(S3_AP, 'AUTO')] },
    aws: { FileSystemConfigs: [mount(S3_AP, 'DISABLED')] },
    properties: { FileSystemConfigs: [mount(S3_AP)] },
    drift: ['FileSystemConfigs'],
  },
  {
    name: 'mount swapped live from EFS to S3 Files: drift',
    baseline: { FileSystemConfigs: [mount(EFS_AP)] },
    aws: { FileSystemConfigs: [mount(S3_AP, 'AUTO')] },
    properties: { FileSystemConfigs: [mount(EFS_AP)] },
    drift: ['FileSystemConfigs'],
  },
];

describe('Lambda Function legacy readback baselines (go-to-k/cdkd#7885)', () => {
  beforeEach(() => {
    mockKmsSend.mockReset();
    mockKmsSend.mockImplementation((command: { input: { KeyId?: string } }) =>
      command.input.KeyId === ALIAS
        ? Promise.resolve({ KeyMetadata: { Arn: K1 } })
        : Promise.reject(new Error('AccessDeniedException'))
    );
  });

  it('looks the alias up read-only, once per provider', async () => {
    const fresh = new LambdaFunctionProvider();
    for (let i = 0; i < 2; i++) {
      await fresh.canonicalizeDriftPair(
        TYPE,
        { DurableConfig: durable() },
        { DurableConfig: durable(K1) },
        { DurableConfig: durable(ALIAS) }
      );
    }
    expect(mockKmsSend).toHaveBeenCalledTimes(1);
    const command = mockKmsSend.mock.calls[0]![0] as object;
    expect(command.constructor.name).toBe('DescribeKeyCommand');
  });

  it('makes no KMS call for a declared key ARN', async () => {
    await provider.canonicalizeDriftPair(
      TYPE,
      { DurableConfig: durable() },
      { DurableConfig: durable(K1) },
      { DurableConfig: durable(K1) }
    );
    expect(mockKmsSend).not.toHaveBeenCalled();
  });

  for (const c of CASES) {
    it(c.name, async () => {
      expect(await driftPaths(c.baseline, c.aws, c.properties)).toEqual(c.drift);
    });
  }

  // A failed lookup must complete the declared alias, never an empty key: on
  // a revert the baseline is what update() sends.
  it('completes the declared alias when the lookup fails', async () => {
    const pair = await new LambdaFunctionProvider().canonicalizeDriftPair(
      TYPE,
      { DurableConfig: durable() },
      { DurableConfig: durable(K1) },
      { DurableConfig: durable(UNREADABLE_ALIAS) }
    );
    expect((pair.baseline['DurableConfig'] as Record<string, unknown>)['KMSKeyArn']).toBe(
      UNREADABLE_ALIAS
    );
  });

  it('returns both inputs by identity when nothing applies', async () => {
    const baseline = { DurableConfig: durable(K1), FileSystemConfigs: [mount(EFS_AP)] };
    const aws = { DurableConfig: durable(K1), FileSystemConfigs: [mount(EFS_AP)] };
    const pair = await provider.canonicalizeDriftPair(TYPE, baseline, aws, baseline);
    expect(pair.baseline).toBe(baseline);
    expect(pair.aws).toBe(aws);
  });

  it('never mutates its inputs', async () => {
    const baseline = { DurableConfig: durable(), FileSystemConfigs: [mount(S3_AP)] };
    const aws = { DurableConfig: durable(K1), FileSystemConfigs: [mount(S3_AP, 'AUTO')] };
    const before = JSON.stringify([baseline, aws]);
    await provider.canonicalizeDriftPair(TYPE, baseline, aws, {
      DurableConfig: durable(K1),
      FileSystemConfigs: [mount(S3_AP)],
    });
    expect(JSON.stringify([baseline, aws])).toBe(before);
  });

  describe('drift --revert on a legacy baseline', () => {
    const BASE = {
      FunctionName: 'fn',
      Role: 'arn:aws:iam::123456789012:role/exec',
      Runtime: 'nodejs22.x',
      Handler: 'index.handler',
    };

    beforeEach(() => {
      vi.clearAllMocks();
      mockSend.mockResolvedValue({
        Configuration: {
          FunctionArn: 'arn:fn',
          FunctionName: 'fn',
          State: 'Active',
          LastUpdateStatus: 'Successful',
        },
      });
    });

    it('keeps the customer key while reverting another member', async () => {
      // The legacy baseline (Timeout 3, no key) against the live readback
      // (Timeout 30, key K1): revert sends the paired baseline against the
      // readback, as `runRevert` does.
      const readback = { ...BASE, Timeout: 30, DurableConfig: durable(K1) };
      const pair = await provider.canonicalizeDriftPair(
        TYPE,
        { ...BASE, Timeout: 3, DurableConfig: durable() },
        readback,
        { ...BASE, Timeout: 3, DurableConfig: durable(K1) }
      );
      await provider.update('Fn', 'fn', TYPE, pair.baseline, readback, {
        desiredFromAwsReadback: true,
      });
      const sent = mockSend.mock.calls
        .map((c) => c[0])
        .find((c) => c instanceof UpdateFunctionConfigurationCommand) as
        | UpdateFunctionConfigurationCommand
        | undefined;
      expect(sent?.input.Timeout).toBe(3);
      expect(sent?.input.DurableConfig).toEqual(durable(K1));
    });

    it('sends the declared alias, never an empty key, when the alias lookup fails', async () => {
      const readback = { ...BASE, Timeout: 30, DurableConfig: durable(K1) };
      const pair = await new LambdaFunctionProvider().canonicalizeDriftPair(
        TYPE,
        { ...BASE, Timeout: 3, DurableConfig: durable() },
        readback,
        { ...BASE, Timeout: 3, DurableConfig: durable(UNREADABLE_ALIAS) }
      );
      await provider.update('Fn', 'fn', TYPE, pair.baseline, readback, {
        desiredFromAwsReadback: true,
      });
      const sent = mockSend.mock.calls
        .map((c) => c[0])
        .find((c) => c instanceof UpdateFunctionConfigurationCommand) as
        | UpdateFunctionConfigurationCommand
        | undefined;
      expect(sent?.input.DurableConfig).toEqual(durable(UNREADABLE_ALIAS));
    });
  });
});
