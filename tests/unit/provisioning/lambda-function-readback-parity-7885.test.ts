/**
 * go-to-k/cdkd#7885: every template member the Lambda Function provider
 * writes is read back by `readCurrentState`, or named here as not read, with
 * the reason. `DurableConfig.KMSKeyArn` and `FileSystemConfigs[].S3FilesConfig`
 * were written and never read, so `cdkd drift` could not see a live change to
 * them and `drift --revert` had nothing to restore them from.
 *
 * The population is every writable property and nested member of the
 * CloudFormation schema fixture, so a member the schema adds fails here until
 * `readCurrentState` reads it or it is listed below. The readback is driven by
 * an AWS answer holding every member each read returns (a ZIP and a container
 * function, as two reads are skipped for an image), so a member that answer
 * lacks fails too.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  GetFunctionCommand,
  GetFunctionCodeSigningConfigCommand,
  GetFunctionConcurrencyCommand,
  GetFunctionRecursionConfigCommand,
  GetFunctionScalingConfigCommand,
  GetRuntimeManagementConfigCommand,
} from '@aws-sdk/client-lambda';

const mockSend = vi.fn();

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
import { UPDATE_CONFIGURATION_MEMBER_RESETS } from '../../../src/provisioning/providers/lambda-function/member-resets.js';
import { loadSchemaFixture } from './_property-coverage-utils.js';

const TYPE = 'AWS::Lambda::Function';
const ACCOUNT = '123456789012';
const KEY_ARN = `arn:aws:kms:us-east-1:${ACCOUNT}:key/durable`;
const SOURCE_KEY_ARN = `arn:aws:kms:us-east-1:${ACCOUNT}:key/source`;

/**
 * Template members `readCurrentState` does not read, each with its reason.
 * Exactly `getDriftUnknownPaths()`, so drift never compares one.
 */
const NOT_READ: Record<string, string> = {
  'Code.S3Bucket': 'GetFunction returns a pre-signed URL (Code.Location), not the source location',
  'Code.S3Key': 'GetFunction returns a pre-signed URL (Code.Location), not the source location',
  'Code.S3ObjectVersion':
    'GetFunction returns a pre-signed URL (Code.Location), not the source location',
  'Code.S3ObjectStorageMode': 'no member on the read shape (FunctionCodeLocation)',
  'Code.ZipFile': 'inline source, never echoed',
  PublishToLatestPublished: 'a write-only directive: no read returns it',
};

interface LambdaFixture {
  properties: string[];
  readOnlyProperties: string[];
  nestedPropertyPaths: Record<string, string[]>;
}

/** Every writable top-level property and nested member path (list elements unmarked). */
function writablePaths(): string[] {
  const fixture = loadSchemaFixture(TYPE) as unknown as LambdaFixture;
  const writable = fixture.properties.filter((p) => !fixture.readOnlyProperties.includes(p));
  const paths = [...writable];
  for (const top of writable) {
    for (const member of fixture.nestedPropertyPaths[top] ?? []) paths.push(`${top}.${member}`);
  }
  return paths.sort();
}

/** Every path a readback holds, intermediate objects included, list elements unmarked. */
function readbackPaths(value: unknown, prefix = '', out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const element of value) readbackPaths(element, prefix, out);
    return out;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, member] of Object.entries(value)) {
      const path = prefix === '' ? key : `${prefix}.${key}`;
      out.add(path);
      readbackPaths(member, path, out);
    }
  }
  return out;
}

/** GetFunction's `Configuration` with every member a template can set. */
function fullConfiguration(packageType: 'Zip' | 'Image'): Record<string, unknown> {
  return {
    FunctionName: 'fn',
    Runtime: 'nodejs22.x',
    Handler: 'index.handler',
    Role: `arn:aws:iam::${ACCOUNT}:role/exec`,
    Timeout: 30,
    MemorySize: 256,
    Description: 'd',
    Environment: { Variables: { A: '1' } },
    Layers: [{ Arn: `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:l1:1` }],
    Architectures: ['arm64'],
    PackageType: packageType,
    TracingConfig: { Mode: 'Active' },
    EphemeralStorage: { Size: 1024 },
    VpcConfig: {
      SubnetIds: ['subnet-1'],
      SecurityGroupIds: ['sg-1'],
      Ipv6AllowedForDualStack: true,
    },
    DeadLetterConfig: { TargetArn: `arn:aws:sqs:us-east-1:${ACCOUNT}:dlq` },
    KMSKeyArn: `arn:aws:kms:us-east-1:${ACCOUNT}:key/env`,
    FileSystemConfigs: [
      {
        Arn: `arn:aws:s3files:us-east-1:${ACCOUNT}:file-system/fs-1/access-point/fsap-1`,
        LocalMountPath: '/mnt/data',
        S3FilesConfig: { DirectS3Read: 'ENABLED' },
      },
    ],
    ImageConfigResponse: {
      ImageConfig: { EntryPoint: ['/e'], Command: ['c'], WorkingDirectory: '/w' },
    },
    SnapStart: { ApplyOn: 'PublishedVersions', OptimizationStatus: 'On' },
    LoggingConfig: {
      LogFormat: 'JSON',
      ApplicationLogLevel: 'INFO',
      SystemLogLevel: 'WARN',
      LogGroup: '/aws/lambda/fn',
    },
    DurableConfig: { ExecutionTimeout: 900, RetentionPeriodInDays: 7, KMSKeyArn: KEY_ARN },
    TenancyConfig: { TenantIsolationMode: 'PER_TENANT' },
    RuntimeConfig: {
      RuntimeArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:runtime/rt`,
      RuntimeAlias: 'stable',
    },
    AcceleratorConfig: { AcceleratorMemorySize: 12 },
    CapacityProviderConfig: {
      LambdaManagedInstancesCapacityProviderConfig: {
        CapacityProviderArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:capacity-provider:cp`,
        PerExecutionEnvironmentMaxConcurrency: 8,
        ExecutionEnvironmentMemoryGiBPerVCpu: 4,
      },
    },
  };
}

function armFull(packageType: 'Zip' | 'Image'): void {
  mockSend.mockImplementation((command: unknown) => {
    if (command instanceof GetFunctionCommand) {
      return Promise.resolve({
        Configuration: fullConfiguration(packageType),
        // A ZIP function's customer managed source key comes back as sent;
        // an Image function cannot hold one (go-to-k/cdkd#8454).
        Code:
          packageType === 'Image'
            ? { ImageUri: `${ACCOUNT}.dkr.ecr/repo:tag` }
            : { RepositoryType: 'S3', Location: 'https://presigned', SourceKMSKeyArn: SOURCE_KEY_ARN },
        Tags: { k: 'v' },
      });
    }
    if (command instanceof GetFunctionRecursionConfigCommand) {
      return Promise.resolve({ RecursiveLoop: 'Allow' });
    }
    if (command instanceof GetFunctionConcurrencyCommand) {
      return Promise.resolve({ ReservedConcurrentExecutions: 5 });
    }
    if (command instanceof GetRuntimeManagementConfigCommand) {
      return Promise.resolve({
        UpdateRuntimeOn: 'Manual',
        RuntimeVersionArn: 'arn:aws:lambda:us-east-1::runtime:abc',
      });
    }
    if (command instanceof GetFunctionCodeSigningConfigCommand) {
      return Promise.resolve({
        CodeSigningConfigArn: `arn:aws:lambda:us-east-1:${ACCOUNT}:code-signing-config:csc-1`,
      });
    }
    if (command instanceof GetFunctionScalingConfigCommand) {
      return Promise.resolve({
        RequestedFunctionScalingConfig: { MinExecutionEnvironments: 1, MaxExecutionEnvironments: 2 },
      });
    }
    return Promise.reject(new Error(`unexpected ${String(command)}`));
  });
}

async function readFull(packageType: 'Zip' | 'Image'): Promise<Record<string, unknown>> {
  armFull(packageType);
  const result = await new LambdaFunctionProvider().readCurrentState('fn', 'Fn', TYPE);
  return result as Record<string, unknown>;
}

describe('Lambda Function readback covers every written member (go-to-k/cdkd#7885)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads a non-empty population from the schema fixture', () => {
    // A floor, so a fixture reshape cannot empty the walk into a pass.
    expect(writablePaths().length).toBeGreaterThanOrEqual(70);
    expect(writablePaths()).toContain('DurableConfig.KMSKeyArn');
    expect(writablePaths()).toContain('FileSystemConfigs.S3FilesConfig.DirectS3Read');
  });

  it('lists as not read exactly the paths drift is told it cannot compare', () => {
    expect(Object.keys(NOT_READ).sort()).toEqual(
      [...new LambdaFunctionProvider().getDriftUnknownPaths()].sort()
    );
    for (const path of Object.keys(NOT_READ)) expect(writablePaths()).toContain(path);
  });

  it('reads back every written member not listed as not read, and none listed', async () => {
    const read = new Set([
      ...readbackPaths(await readFull('Zip')),
      ...readbackPaths(await readFull('Image')),
    ]);
    const unread = writablePaths().filter((p) => !read.has(p) && !Object.hasOwn(NOT_READ, p));
    expect(unread).toEqual([]);
    const listedButRead = Object.keys(NOT_READ).filter((p) => read.has(p));
    expect(listedButRead).toEqual([]);
  });

  it('reads back every member update() resets, so a revert never strips a live one', async () => {
    const read = readbackPaths(await readFull('Zip'));
    for (const [struct, members] of Object.entries(UPDATE_CONFIGURATION_MEMBER_RESETS)) {
      for (const member of Object.keys(members)) expect(read).toContain(`${struct}.${member}`);
    }
  });

  it('reads DurableConfig.KMSKeyArn and S3FilesConfig with the values AWS reports', async () => {
    const result = await readFull('Zip');
    expect(result['DurableConfig']).toEqual({
      ExecutionTimeout: 900,
      RetentionPeriodInDays: 7,
      KMSKeyArn: KEY_ARN,
    });
    expect(result['FileSystemConfigs']).toEqual([
      {
        Arn: `arn:aws:s3files:us-east-1:${ACCOUNT}:file-system/fs-1/access-point/fsap-1`,
        LocalMountPath: '/mnt/data',
        S3FilesConfig: { DirectS3Read: 'ENABLED' },
      },
    ]);
  });

  it('reads Code.SourceKMSKeyArn on a ZIP function, beside no source location (go-to-k/cdkd#8454)', async () => {
    expect((await readFull('Zip'))['Code']).toEqual({ SourceKMSKeyArn: SOURCE_KEY_ARN });
  });

  it('omits both when AWS reports neither (an AWS-owned key, an EFS mount)', async () => {
    armFull('Zip');
    const configuration = fullConfiguration('Zip');
    configuration['DurableConfig'] = { ExecutionTimeout: 900, RetentionPeriodInDays: 14 };
    configuration['FileSystemConfigs'] = [
      { Arn: `arn:aws:elasticfilesystem:us-east-1:${ACCOUNT}:access-point/fsap-2`, LocalMountPath: '/mnt/efs' },
    ];
    mockSend.mockImplementationOnce(() =>
      Promise.resolve({ Configuration: configuration, Code: {}, Tags: {} })
    );
    const result = (await new LambdaFunctionProvider().readCurrentState('fn', 'Fn', TYPE)) as Record<
      string,
      unknown
    >;
    expect(result['DurableConfig']).toEqual({ ExecutionTimeout: 900, RetentionPeriodInDays: 14 });
    expect(result['FileSystemConfigs']).toEqual([
      { Arn: `arn:aws:elasticfilesystem:us-east-1:${ACCOUNT}:access-point/fsap-2`, LocalMountPath: '/mnt/efs' },
    ]);
  });
});
