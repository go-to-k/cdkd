import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  CreateFunctionCommand,
  UpdateFunctionConfigurationCommand,
  UpdateFunctionCodeCommand,
  DeleteFunctionCommand,
  PutFunctionRecursionConfigCommand,
  GetFunctionRecursionConfigCommand,
  PutFunctionConcurrencyCommand,
  GetFunctionConcurrencyCommand,
  DeleteFunctionConcurrencyCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-lambda';
import { DescribeNetworkInterfacesCommand } from '@aws-sdk/client-ec2';

// Mock AWS clients before importing the provider
const mockLambdaSend = vi.fn();
const mockEc2Send = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: {
      send: mockLambdaSend,
      // config.region is consulted by region-check.ts before treating
      // ResourceNotFoundException as idempotent delete success.
      config: { region: () => Promise.resolve('us-east-1') },
    },
    ec2: { send: mockEc2Send },
  }),
}));

const mockLoggerWarn = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: mockLoggerWarn,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import {
  LambdaFunctionProvider,
  inlineCodeFileNameForRuntime,
} from '../../../src/provisioning/providers/lambda-function-provider.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { prepareRemovalForUpdate } from '../../../src/provisioning/update-removal.js';
import * as zlib from 'node:zlib';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../src/types/resource.js';

/** Narrow a `readCurrentState` result to its property bag; fails on `RESOURCE_NOT_FOUND`. */
function bagOf(
  r: Record<string, unknown> | ResourceNotFound | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}

describe('LambdaFunctionProvider', () => {
  let provider: LambdaFunctionProvider;

  beforeEach(() => {
    vi.useFakeTimers();
    mockLambdaSend.mockReset();
    mockEc2Send.mockReset();
    provider = new LambdaFunctionProvider();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('handledProperties', () => {
    it('declares VpcConfig as handled to prevent CC API fallback', () => {
      const handled = provider.handledProperties.get('AWS::Lambda::Function');
      expect(handled).toBeDefined();
      expect(handled?.has('VpcConfig')).toBe(true);
    });
  });

  describe('create', () => {
    it('passes VpcConfig (SubnetIds, SecurityGroupIds, Ipv6AllowedForDualStack) to CreateFunction', async () => {
      mockLambdaSend.mockResolvedValueOnce({
        FunctionName: 'fn-vpc',
        FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-vpc',
      });

      const result = await provider.create('VpcFn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-vpc',
        Role: 'arn:aws:iam::123456789012:role/exec',
        Handler: 'index.handler',
        Runtime: 'nodejs20.x',
        Code: { S3Bucket: 'b', S3Key: 'k' },
        VpcConfig: {
          SubnetIds: ['subnet-aaa', 'subnet-bbb'],
          SecurityGroupIds: ['sg-111'],
          Ipv6AllowedForDualStack: true,
        },
      });

      expect(result.physicalId).toBe('fn-vpc');
      // CreateFunction returns straight away — no post-create Active
      // wait. The wait moved to CustomResourceProvider so VPC-Lambda
      // stacks without Custom Resources don't pay the cost.
      expect(mockLambdaSend).toHaveBeenCalledTimes(1);
      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(CreateFunctionCommand);
      expect(cmd.input.VpcConfig).toEqual({
        SubnetIds: ['subnet-aaa', 'subnet-bbb'],
        SecurityGroupIds: ['sg-111'],
        Ipv6AllowedForDualStack: true,
      });
    });

    it('omits VpcConfig from CreateFunction input when not provided', async () => {
      mockLambdaSend.mockResolvedValueOnce({
        FunctionName: 'fn-no-vpc',
        FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-no-vpc',
      });

      await provider.create('NoVpcFn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-no-vpc',
        Role: 'arn:aws:iam::123456789012:role/exec',
        Handler: 'index.handler',
        Runtime: 'nodejs20.x',
        Code: { S3Bucket: 'b', S3Key: 'k' },
      });

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd.input.VpcConfig).toBeUndefined();
    });

    it('does NOT wait for Active state — wait moved to CustomResourceProvider', async () => {
      // PR #121 added a post-CreateFunction State=Active wait here. It
      // doubled deploy time on benchmark stacks because every Lambda
      // paid the cost regardless of whether anything synchronously
      // invoked it. The wait now lives in CustomResourceProvider —
      // gated to the only consumer that breaks against Pending — so
      // CreateFunction returns immediately again.
      mockLambdaSend.mockResolvedValueOnce({
        FunctionName: 'fn-fast',
        FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-fast',
      });

      await provider.create('Fn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-fast',
        Role: 'arn:aws:iam::123456789012:role/exec',
        Handler: 'index.handler',
        Runtime: 'nodejs20.x',
        Code: { S3Bucket: 'b', S3Key: 'k' },
      });

      // Exactly ONE call: CreateFunction. No GetFunction polling.
      expect(mockLambdaSend).toHaveBeenCalledTimes(1);
      expect(mockLambdaSend.mock.calls[0][0]).toBeInstanceOf(CreateFunctionCommand);
    });
  });

  // Issue #5300: `Code.S3ObjectStorageMode` (`COPY` | `REFERENCE`) and
  // `Code.SourceKMSKeyArn` were never forwarded, on CreateFunction or on
  // UpdateFunctionCode: a template's REFERENCE deployed as the default COPY,
  // and the package's customer managed key fell back to the AWS owned key.
  describe('Code S3ObjectStorageMode / SourceKMSKeyArn (issue #5300)', () => {
    const KEY = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';
    const ROLE = 'arn:aws:iam::123456789012:role/exec';

    async function createInput(code: Record<string, unknown>) {
      mockLambdaSend.mockResolvedValueOnce({
        FunctionName: 'fn-5300',
        FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-5300',
      });
      await provider.create('Fn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-5300',
        Role: ROLE,
        Handler: 'index.handler',
        Runtime: 'nodejs20.x',
        Code: code,
      });
      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(CreateFunctionCommand);
      return cmd.input;
    }

    async function updateCodeInput(
      code: Record<string, unknown>,
      previousCode: Record<string, unknown>
    ) {
      mockLambdaSend
        .mockResolvedValueOnce({}) // UpdateFunctionCode
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } }) // waiter
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-5300',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-5300',
          },
        });
      await provider.update(
        'Fn',
        'fn-5300',
        'AWS::Lambda::Function',
        { Role: ROLE, Code: code },
        { Role: ROLE, Code: previousCode }
      );
      const codeCmds = mockLambdaSend.mock.calls
        .map((c) => c[0])
        .filter((cmd) => cmd instanceof UpdateFunctionCodeCommand);
      expect(codeCmds).toHaveLength(1);
      return codeCmds[0].input;
    }

    it('sends both on CreateFunction', async () => {
      const input = await createInput({
        S3Bucket: 'b',
        S3Key: 'k',
        S3ObjectVersion: 'v1',
        S3ObjectStorageMode: 'REFERENCE',
        SourceKMSKeyArn: KEY,
      });
      expect(input.Code).toEqual({
        S3Bucket: 'b',
        S3Key: 'k',
        S3ObjectVersion: 'v1',
        S3ObjectStorageMode: 'REFERENCE',
        SourceKMSKeyArn: KEY,
      });
    });

    it('leaves both off CreateFunction when the template omits them', async () => {
      const input = await createInput({ S3Bucket: 'b', S3Key: 'k' });
      expect(input.Code).toEqual({ S3Bucket: 'b', S3Key: 'k' });
    });

    it('sends both on UpdateFunctionCode when the code changes', async () => {
      const input = await updateCodeInput(
        { S3Bucket: 'b', S3Key: 'new-k', S3ObjectStorageMode: 'REFERENCE', SourceKMSKeyArn: KEY },
        { S3Bucket: 'b', S3Key: 'old-k', S3ObjectStorageMode: 'REFERENCE', SourceKMSKeyArn: KEY }
      );
      expect(input).toMatchObject({
        FunctionName: 'fn-5300',
        S3Bucket: 'b',
        S3Key: 'new-k',
        S3ObjectStorageMode: 'REFERENCE',
        SourceKMSKeyArn: KEY,
      });
    });

    it('a storage-mode-only change re-sends the code with the new mode', async () => {
      const input = await updateCodeInput(
        { S3Bucket: 'b', S3Key: 'k', S3ObjectStorageMode: 'REFERENCE' },
        { S3Bucket: 'b', S3Key: 'k', S3ObjectStorageMode: 'COPY' }
      );
      expect(input).toMatchObject({ S3Bucket: 'b', S3Key: 'k', S3ObjectStorageMode: 'REFERENCE' });
    });

    // The outcome matches CloudFormation's: a stack update dropping
    // SourceKMSKeyArn kept the key, and one dropping REFERENCE went back to
    // COPY (measured A/B, 2026-10-26).
    it('a removed mode or key is absent from UpdateFunctionCode, matching CloudFormation\'s outcome', async () => {
      const input = await updateCodeInput(
        { S3Bucket: 'b', S3Key: 'k' },
        { S3Bucket: 'b', S3Key: 'k', S3ObjectStorageMode: 'REFERENCE', SourceKMSKeyArn: KEY }
      );
      expect(input.S3ObjectStorageMode).toBeUndefined();
      expect(input.SourceKMSKeyArn).toBeUndefined();
      expect(input).toMatchObject({ S3Bucket: 'b', S3Key: 'k' });
    });
  });

  // Issue #609: backfill of native CreateFunction /
  // UpdateFunctionConfiguration config fields cdkd previously left unwired.
  // Trigger lineage for the CC-API-fallback integ fixtures + coverage-derived
  // tests: LoggingConfig (backfilled) → RecursiveLoop (backfilled next) →
  // RuntimeManagementConfig (backfilled next) → FunctionScalingConfig
  // (backfilled by go-to-k/cdkd#5637), which leaves Lambda with no SDK-unwired property:
  // those fixtures now use ApiGatewayV2 `Body`.
  describe('native config properties (issue #609)', () => {
    // The secondary setting reads a test does not queue answer empty: a
    // failed one now fails the whole read (go-to-k/cdkd#6759).
    beforeEach(() => {
      mockLambdaSend.mockResolvedValue({});
    });
    it('passes all six native config fields to CreateFunction (KmsKeyArn -> KMSKeyArn)', async () => {
      mockLambdaSend.mockResolvedValueOnce({
        FunctionName: 'fn-cfg',
        FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-cfg',
      });

      await provider.create('CfgFn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-cfg',
        Role: 'arn:aws:iam::123456789012:role/exec',
        Handler: 'index.handler',
        Runtime: 'nodejs20.x',
        Code: { S3Bucket: 'b', S3Key: 'k' },
        DeadLetterConfig: { TargetArn: 'arn:aws:sqs:us-east-1:123456789012:dlq' },
        KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/abc',
        FileSystemConfigs: [
          {
            Arn: 'arn:aws:elasticfilesystem:us-east-1:123456789012:access-point/fsap-1',
            LocalMountPath: '/mnt/data',
          },
        ],
        ImageConfig: {
          Command: ['app.handler'],
          EntryPoint: ['/lambda-entrypoint.sh'],
          WorkingDirectory: '/var/task',
        },
        SnapStart: { ApplyOn: 'PublishedVersions' },
        LoggingConfig: {
          LogFormat: 'JSON',
          ApplicationLogLevel: 'INFO',
          SystemLogLevel: 'INFO',
        },
      });

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(CreateFunctionCommand);
      expect(cmd.input.DeadLetterConfig).toEqual({
        TargetArn: 'arn:aws:sqs:us-east-1:123456789012:dlq',
      });
      // CFn names the property `KmsKeyArn`; the SDK input field is `KMSKeyArn`.
      expect(cmd.input.KMSKeyArn).toBe('arn:aws:kms:us-east-1:123456789012:key/abc');
      expect(cmd.input.FileSystemConfigs).toEqual([
        {
          Arn: 'arn:aws:elasticfilesystem:us-east-1:123456789012:access-point/fsap-1',
          LocalMountPath: '/mnt/data',
        },
      ]);
      expect(cmd.input.ImageConfig).toEqual({
        Command: ['app.handler'],
        EntryPoint: ['/lambda-entrypoint.sh'],
        WorkingDirectory: '/var/task',
      });
      expect(cmd.input.SnapStart).toEqual({ ApplyOn: 'PublishedVersions' });
      expect(cmd.input.LoggingConfig).toEqual({
        LogFormat: 'JSON',
        ApplicationLogLevel: 'INFO',
        SystemLogLevel: 'INFO',
      });
    });

    it('omits the native config fields from CreateFunction input when not templated', async () => {
      mockLambdaSend.mockResolvedValueOnce({
        FunctionName: 'fn-bare',
        FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-bare',
      });

      await provider.create('BareFn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-bare',
        Role: 'arn:aws:iam::123456789012:role/exec',
        Handler: 'index.handler',
        Runtime: 'nodejs20.x',
        Code: { S3Bucket: 'b', S3Key: 'k' },
      });

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd.input.DeadLetterConfig).toBeUndefined();
      expect(cmd.input.KMSKeyArn).toBeUndefined();
      expect(cmd.input.FileSystemConfigs).toBeUndefined();
      expect(cmd.input.ImageConfig).toBeUndefined();
      expect(cmd.input.SnapStart).toBeUndefined();
      expect(cmd.input.LoggingConfig).toBeUndefined();
    });

    it('sends SnapStart + KmsKeyArn changes via UpdateFunctionConfiguration', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-cfg',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-cfg',
          },
        });

      await provider.update(
        'CfgFn',
        'fn-cfg',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          SnapStart: { ApplyOn: 'PublishedVersions' },
          KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/new',
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          SnapStart: { ApplyOn: 'None' },
          KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/old',
        }
      );

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(cmd.input.SnapStart).toEqual({ ApplyOn: 'PublishedVersions' });
      expect(cmd.input.KMSKeyArn).toBe('arn:aws:kms:us-east-1:123456789012:key/new');
    });

    it('triggers an UpdateFunctionConfiguration when only DeadLetterConfig changes', async () => {
      // DeadLetterConfig must be in the configFields change-detection list so
      // a DLQ-only change is not silently no-op'd.
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-dlq',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-dlq',
          },
        });

      await provider.update(
        'DlqFn',
        'fn-dlq',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          DeadLetterConfig: { TargetArn: 'arn:aws:sqs:us-east-1:123456789012:dlq2' },
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          DeadLetterConfig: { TargetArn: 'arn:aws:sqs:us-east-1:123456789012:dlq1' },
        }
      );

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(cmd.input.DeadLetterConfig).toEqual({
        TargetArn: 'arn:aws:sqs:us-east-1:123456789012:dlq2',
      });
    });

    it('sends explicit reset values when the six fields are removed on update', async () => {
      // UpdateFunctionConfiguration treats an absent field as "no change", so
      // dropping a previously-set field must send a reset value or AWS keeps
      // the old one. Exercises FileSystemConfigs / ImageConfig change-detection
      // too (otherwise only covered indirectly via the shared configFields loop).
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-clear',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-clear',
          },
        });

      await provider.update(
        'ClearFn',
        'fn-clear',
        'AWS::Lambda::Function',
        {
          // All five fields removed from the template.
          Role: 'arn:aws:iam::123456789012:role/exec',
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          DeadLetterConfig: { TargetArn: 'arn:aws:sqs:us-east-1:123456789012:dlq' },
          KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/abc',
          FileSystemConfigs: [
            {
              Arn: 'arn:aws:elasticfilesystem:us-east-1:123456789012:access-point/fsap-1',
              LocalMountPath: '/mnt/data',
            },
          ],
          ImageConfig: { Command: ['app.handler'] },
          SnapStart: { ApplyOn: 'PublishedVersions' },
          LoggingConfig: {
            LogFormat: 'JSON',
            ApplicationLogLevel: 'INFO',
            SystemLogLevel: 'INFO',
          },
        }
      );

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(cmd.input.DeadLetterConfig).toEqual({ TargetArn: '' });
      expect(cmd.input.KMSKeyArn).toBe('');
      expect(cmd.input.FileSystemConfigs).toEqual([]);
      expect(cmd.input.ImageConfig).toEqual({});
      expect(cmd.input.SnapStart).toEqual({ ApplyOn: 'None' });
      // LoggingConfig resets to the Text-format default on removal.
      expect(cmd.input.LoggingConfig).toEqual({ LogFormat: 'Text' });
    });

    it('passes a kept-but-partial ImageConfig through verbatim (issue #1225)', async () => {
      // A sub-field dropped from a KEPT ImageConfig block is whole-object
      // REPLACE on UpdateFunctionConfiguration, and CloudFormation reaches the
      // same end state (live A/B 2026-08-11 — see the ImageConfig comment in
      // lambda-function/update.ts). So the provider must NOT synthesize
      // per-sub-field clear values: the new block goes out as-is, and AWS
      // clears whatever it omits.
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-partial',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-partial',
          },
        });

      await provider.update(
        'PartialImageFn',
        'fn-partial',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          ImageConfig: { EntryPoint: ['/lambda-entrypoint.sh'] },
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          ImageConfig: {
            EntryPoint: ['/lambda-entrypoint.sh'],
            Command: ['app.handler'],
            WorkingDirectory: '/var/task',
          },
        }
      );

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(cmd.input.ImageConfig).toEqual({ EntryPoint: ['/lambda-entrypoint.sh'] });
    });

    it('omits the six fields entirely when neither previous nor new sets them', async () => {
      // No reset value should be synthesized when a field was never present —
      // sending an empty reset would be a spurious no-op (or, for ImageConfig
      // on a ZIP function, an invalid input).
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-none',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-none',
          },
        });

      await provider.update(
        'NoneFn',
        'fn-none',
        'AWS::Lambda::Function',
        { Role: 'arn:aws:iam::123456789012:role/exec', Timeout: 30 },
        { Role: 'arn:aws:iam::123456789012:role/exec', Timeout: 10 }
      );

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd.input.DeadLetterConfig).toBeUndefined();
      expect(cmd.input.KMSKeyArn).toBeUndefined();
      expect(cmd.input.FileSystemConfigs).toBeUndefined();
      expect(cmd.input.ImageConfig).toBeUndefined();
      expect(cmd.input.SnapStart).toBeUndefined();
      expect(cmd.input.LoggingConfig).toBeUndefined();
    });

    it('sends CFn-default resets when core config fields are removed on update (issue #1155)', async () => {
      // Removing Timeout / MemorySize / Description / Environment / Layers /
      // TracingConfig / EphemeralStorage from the template previously passed
      // `undefined` straight through, which UpdateFunctionConfiguration reads
      // as "no change" — the old value stayed live while CFn would reset it
      // to the property default. Confirmed live on 2026-07-22 (issue #1155).
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-core-clear',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-core-clear',
          },
        });

      await provider.update(
        'CoreClearFn',
        'fn-core-clear',
        'AWS::Lambda::Function',
        {
          // All seven fields removed from the template.
          Role: 'arn:aws:iam::123456789012:role/exec',
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Timeout: 30,
          MemorySize: 256,
          Description: 'old description',
          Environment: { Variables: { FOO: 'bar' } },
          Layers: ['arn:aws:lambda:us-east-1:123456789012:layer:l1:1'],
          TracingConfig: { Mode: 'Active' },
          EphemeralStorage: { Size: 2048 },
        }
      );

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(cmd.input.Timeout).toBe(3);
      expect(cmd.input.MemorySize).toBe(128);
      expect(cmd.input.Description).toBe('');
      expect(cmd.input.Environment).toEqual({ Variables: {} });
      expect(cmd.input.Layers).toEqual([]);
      expect(cmd.input.TracingConfig).toEqual({ Mode: 'PassThrough' });
      expect(cmd.input.EphemeralStorage).toEqual({ Size: 512 });
    });

    it('the engine-injected path sends the same resets with the same SDK call count (issue #1160)', async () => {
      // What the deploy engine does: `prepareRemovalForUpdate` injects the
      // declared resets and sets `removedProperties`, so update() takes them
      // from the bag. The wire and the number of SDK calls must match the
      // direct-call test above exactly: the mechanism adds no AWS call.
      const prime = (): void => {
        mockLambdaSend
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
          .mockResolvedValueOnce({
            Configuration: {
              FunctionName: 'fn-core-clear',
              FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-core-clear',
            },
          });
      };
      const desired = { Role: 'arn:aws:iam::123456789012:role/exec' };
      const previous = {
        Role: 'arn:aws:iam::123456789012:role/exec',
        Timeout: 30,
        MemorySize: 256,
        Description: 'old description',
        Environment: { Variables: { FOO: 'bar' } },
        Layers: ['arn:aws:lambda:us-east-1:123456789012:layer:l1:1'],
        TracingConfig: { Mode: 'Active' },
        EphemeralStorage: { Size: 2048 },
      };

      prime();
      await provider.update('CoreClearFn', 'fn-core-clear', 'AWS::Lambda::Function', desired, previous);
      const directCalls = mockLambdaSend.mock.calls.length;
      const directInput = mockLambdaSend.mock.calls[0][0].input;
      mockLambdaSend.mockClear();

      prime();
      const removal = prepareRemovalForUpdate(provider, 'AWS::Lambda::Function', desired, previous);
      await provider.update(
        'CoreClearFn',
        'fn-core-clear',
        'AWS::Lambda::Function',
        removal.properties,
        previous,
        removal.context
      );

      expect(mockLambdaSend.mock.calls.length).toBe(directCalls);
      expect(mockLambdaSend.mock.calls[0][0].input).toEqual(directInput);
      expect(directInput.Timeout).toBe(3);
    });

    it('normalizes a Variables-less Environment block to an explicit clear (issue #1158)', async () => {
      // `Environment: {}` (present, no Variables key) passed through verbatim
      // does NOT clear live env vars — the API keeps the old Variables when
      // the input Environment carries none (live-verified 2026-07-22). The
      // template's declarative meaning is "no env vars", so the provider must
      // send {Variables: {}}.
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-env-shape',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-env-shape',
          },
        });

      await provider.update(
        'EnvShapeFn',
        'fn-env-shape',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Environment: {},
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Environment: { Variables: { FOO: 'bar' } },
        }
      );

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(cmd.input.Environment).toEqual({ Variables: {} });
    });

    it('passes a populated Environment block through without normalization', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-env-keep',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-env-keep',
          },
        });

      await provider.update(
        'EnvKeepFn',
        'fn-env-keep',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Environment: { Variables: { KEEP: 'yes' } },
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Environment: { Variables: { KEEP: 'yes', DROP: 'no' } },
        }
      );

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(cmd.input.Environment).toEqual({ Variables: { KEEP: 'yes' } });
    });

    it('passes still-present fields through unchanged while resetting only the removed ones', async () => {
      // A kept field must reach AWS with its (possibly changed) template
      // value, never a reset — guards clearOnUpdateRemoval's branch order
      // (returning clearValue whenever previousValue is set would pass the
      // all-removed test above but reset every kept field on real updates).
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-mixed',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-mixed',
          },
        });

      await provider.update(
        'MixedFn',
        'fn-mixed',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Timeout: 30, // kept, unchanged
          MemorySize: 512, // kept, changed 256 -> 512
          // Environment + EphemeralStorage removed.
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Timeout: 30,
          MemorySize: 256,
          Environment: { Variables: { FOO: 'bar' } },
          EphemeralStorage: { Size: 2048 },
        }
      );

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(cmd.input.Timeout).toBe(30);
      expect(cmd.input.MemorySize).toBe(512);
      expect(cmd.input.Environment).toEqual({ Variables: {} });
      expect(cmd.input.EphemeralStorage).toEqual({ Size: 512 });
    });

    it('omits the core config fields entirely when neither previous nor new sets them', async () => {
      // Never-present fields must stay absent — synthesizing a reset for a
      // field that was never set would be a spurious (and noisy) write.
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-core-none',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-core-none',
          },
        });

      await provider.update(
        'CoreNoneFn',
        'fn-core-none',
        'AWS::Lambda::Function',
        { Role: 'arn:aws:iam::123456789012:role/exec', Handler: 'index.handler2' },
        { Role: 'arn:aws:iam::123456789012:role/exec', Handler: 'index.handler' }
      );

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(cmd.input.Timeout).toBeUndefined();
      expect(cmd.input.MemorySize).toBeUndefined();
      expect(cmd.input.Description).toBeUndefined();
      expect(cmd.input.Environment).toBeUndefined();
      expect(cmd.input.Layers).toBeUndefined();
      expect(cmd.input.TracingConfig).toBeUndefined();
      expect(cmd.input.EphemeralStorage).toBeUndefined();
    });

    it('sends a LoggingConfig change via UpdateFunctionConfiguration', async () => {
      // LoggingConfig must be in the configFields change-detection list so a
      // log-format-only change is not silently no-op'd.
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-log',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-log',
          },
        });

      await provider.update(
        'LogFn',
        'fn-log',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          LoggingConfig: {
            LogFormat: 'JSON',
            ApplicationLogLevel: 'DEBUG',
            SystemLogLevel: 'INFO',
          },
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          LoggingConfig: { LogFormat: 'Text' },
        }
      );

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(cmd.input.LoggingConfig).toEqual({
        LogFormat: 'JSON',
        ApplicationLogLevel: 'DEBUG',
        SystemLogLevel: 'INFO',
      });
    });

    // RecursiveLoop is set via a SEPARATE post-create control-plane API
    // (PutFunctionRecursionConfig), not on CreateFunction. The tests below
    // exercise the create-path atomicity (delete-on-failure) + the update
    // diff-gate + the readback emit-when-present.
    it('create(): calls PutFunctionRecursionConfig after CreateFunction when RecursiveLoop is set', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({
          FunctionName: 'fn-rl',
          FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-rl',
        })
        .mockResolvedValueOnce({}); // PutFunctionRecursionConfig

      await provider.create('RlFn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-rl',
        Role: 'arn:aws:iam::123456789012:role/exec',
        Handler: 'index.handler',
        Runtime: 'nodejs20.x',
        Code: { S3Bucket: 'b', S3Key: 'k' },
        RecursiveLoop: 'Allow',
      });

      // Exactly 2 SDK calls: CreateFunction + PutFunctionRecursionConfig.
      // A regression that issued a duplicate Put (or any extra read)
      // would slip past the .find() check below; the count gate catches it.
      expect(mockLambdaSend).toHaveBeenCalledTimes(2);
      const calls = mockLambdaSend.mock.calls;
      expect(calls[0]?.[0]).toBeInstanceOf(CreateFunctionCommand);
      expect(calls[1]?.[0]).toBeInstanceOf(PutFunctionRecursionConfigCommand);
      const putInput = (calls[1]?.[0] as PutFunctionRecursionConfigCommand).input;
      expect(putInput).toEqual({ FunctionName: 'fn-rl', RecursiveLoop: 'Allow' });
    });

    it('create(): omits PutFunctionRecursionConfig when RecursiveLoop is absent', async () => {
      mockLambdaSend.mockResolvedValueOnce({
        FunctionName: 'fn-no-rl',
        FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-no-rl',
      });

      await provider.create('NoRlFn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-no-rl',
        Role: 'arn:aws:iam::123456789012:role/exec',
        Handler: 'index.handler',
        Runtime: 'nodejs20.x',
        Code: { S3Bucket: 'b', S3Key: 'k' },
      });

      const putCalls = mockLambdaSend.mock.calls.filter(
        (c) => c[0] instanceof PutFunctionRecursionConfigCommand
      );
      expect(putCalls).toHaveLength(0);
    });

    it('create(): rolls back via DeleteFunction when PutFunctionRecursionConfig fails (atomicity)', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({
          FunctionName: 'fn-rl-fail',
          FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-rl-fail',
        })
        .mockRejectedValueOnce(new Error('PutFunctionRecursionConfig denied'))
        .mockResolvedValueOnce({}); // DeleteFunction cleanup

      // The throw must be ProvisioningError (the deploy-engine retry
      // classifier discriminates by class), not a bare Error.
      await expect(
        provider.create('RlFailFn', 'AWS::Lambda::Function', {
          FunctionName: 'fn-rl-fail',
          Role: 'arn:aws:iam::123456789012:role/exec',
          Handler: 'index.handler',
          Runtime: 'nodejs20.x',
          Code: { S3Bucket: 'b', S3Key: 'k' },
          RecursiveLoop: 'Allow',
        })
      ).rejects.toThrow(ProvisioningError);

      // Exactly 3 SDK calls: CreateFunction + Put (fails) + DeleteFunction cleanup.
      expect(mockLambdaSend).toHaveBeenCalledTimes(3);
      const calls = mockLambdaSend.mock.calls;
      expect(calls[0]?.[0]).toBeInstanceOf(CreateFunctionCommand);
      expect(calls[1]?.[0]).toBeInstanceOf(PutFunctionRecursionConfigCommand);
      expect(calls[2]?.[0]).toBeInstanceOf(DeleteFunctionCommand);
      const deleteInput = (calls[2]?.[0] as DeleteFunctionCommand).input;
      expect(deleteInput).toEqual({ FunctionName: 'fn-rl-fail' });
    });

    it('update(): emits PutFunctionRecursionConfig when RecursiveLoop changes', async () => {
      // RecursiveLoop-only change. Expected SDK sequence:
      //   1) PutFunctionRecursionConfig
      //   2) GetFunction (final attribute fetch)
      // No UpdateFunctionConfiguration call because no field in configFields
      // changed, only RecursiveLoop (which has its own SDK API).
      // applyTagDiff computes from in-memory old/new tags and only issues
      // TagResource / UntagResource calls when there are changes (no
      // ListTags read).
      mockLambdaSend
        .mockResolvedValueOnce({}) // PutFunctionRecursionConfig
        .mockResolvedValueOnce({
          Configuration: { FunctionArn: 'arn', FunctionName: 'fn' },
        });

      await provider.update(
        'RlFn',
        'fn',
        'AWS::Lambda::Function',
        { RecursiveLoop: 'Allow' },
        { RecursiveLoop: 'Terminate' }
      );

      expect(mockLambdaSend).toHaveBeenCalledTimes(2);
      const putCalls = mockLambdaSend.mock.calls.filter(
        (c) => c[0] instanceof PutFunctionRecursionConfigCommand
      );
      expect(putCalls).toHaveLength(1);
      expect((putCalls[0]![0] as PutFunctionRecursionConfigCommand).input).toEqual({
        FunctionName: 'fn',
        RecursiveLoop: 'Allow',
      });
    });

    it('update(): fresh-add (undefined -> Allow) on existing function calls PutFunctionRecursionConfig', async () => {
      // Common real-world trigger path: user adds `recursiveLoop` to their
      // CDK code for a pre-existing Lambda. prev is absent, new is set.
      mockLambdaSend
        .mockResolvedValueOnce({}) // PutFunctionRecursionConfig
        .mockResolvedValueOnce({
          Configuration: { FunctionArn: 'arn', FunctionName: 'fn' },
        });

      await provider.update(
        'RlFn',
        'fn',
        'AWS::Lambda::Function',
        { RecursiveLoop: 'Allow' },
        {} // no RecursiveLoop in prev
      );

      const putCalls = mockLambdaSend.mock.calls.filter(
        (c) => c[0] instanceof PutFunctionRecursionConfigCommand
      );
      expect(putCalls).toHaveLength(1);
      expect((putCalls[0]![0] as PutFunctionRecursionConfigCommand).input).toEqual({
        FunctionName: 'fn',
        RecursiveLoop: 'Allow',
      });
    });

    it('update(): removing RecursiveLoop (Allow -> undefined) resets it to Terminate (#6996)', async () => {
      // CloudFormation resets a removed RecursiveLoop to its default,
      // `Terminate` (measured on a CFn A/B stack), turning recursive-loop
      // detection back on. The `removalDefaults` declaration injects it.
      mockLambdaSend
        .mockResolvedValueOnce({}) // PutFunctionRecursionConfig
        .mockResolvedValueOnce({
          Configuration: { FunctionArn: 'arn', FunctionName: 'fn' },
        });

      await provider.update(
        'RlFn',
        'fn',
        'AWS::Lambda::Function',
        {}, // no RecursiveLoop in new
        { RecursiveLoop: 'Allow' }
      );

      const putCalls = mockLambdaSend.mock.calls.filter(
        (c) => c[0] instanceof PutFunctionRecursionConfigCommand
      );
      expect(putCalls).toHaveLength(1);
      expect((putCalls[0]![0] as PutFunctionRecursionConfigCommand).input).toEqual({
        FunctionName: 'fn',
        RecursiveLoop: 'Terminate',
      });
    });

    it('update(): removing RecursiveLoop that was already Terminate sends nothing', async () => {
      mockLambdaSend.mockResolvedValueOnce({
        Configuration: { FunctionArn: 'arn', FunctionName: 'fn' },
      });

      await provider.update(
        'RlFn',
        'fn',
        'AWS::Lambda::Function',
        {},
        { RecursiveLoop: 'Terminate' }
      );

      const putCalls = mockLambdaSend.mock.calls.filter(
        (c) => c[0] instanceof PutFunctionRecursionConfigCommand
      );
      expect(putCalls).toHaveLength(0);
    });

    it('declares RecursiveLoop: Terminate as its removal default (#6996)', () => {
      expect(provider.removalDefaults.get('AWS::Lambda::Function')?.get('RecursiveLoop')).toBe(
        'Terminate'
      );
    });

    it('update(): unchanged RecursiveLoop produces zero PutFunctionRecursionConfig calls', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({
          Configuration: { FunctionArn: 'arn', FunctionName: 'fn' },
        })
        .mockResolvedValueOnce({ Tags: {} });

      await provider.update(
        'RlFn',
        'fn',
        'AWS::Lambda::Function',
        { RecursiveLoop: 'Allow' },
        { RecursiveLoop: 'Allow' }
      );

      const putCalls = mockLambdaSend.mock.calls.filter(
        (c) => c[0] instanceof PutFunctionRecursionConfigCommand
      );
      expect(putCalls).toHaveLength(0);
    });

    it('readCurrentState(): emits RecursiveLoop when GetFunctionRecursionConfig returns a value', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn',
            Runtime: 'nodejs20.x',
            Handler: 'index.handler',
          },
          Tags: {},
        })
        .mockResolvedValueOnce({ RecursiveLoop: 'Allow' }); // GetFunctionRecursionConfig

      const observed = bagOf(await provider.readCurrentState(
        'fn',
        'RlFn',
        'AWS::Lambda::Function'
      ));
      expect(observed!['RecursiveLoop']).toBe('Allow');

      const getRlCall = mockLambdaSend.mock.calls.find(
        (c) => c[0] instanceof GetFunctionRecursionConfigCommand
      );
      expect(getRlCall).toBeDefined();
    });

    it('readCurrentState(): omits RecursiveLoop when GetFunctionRecursionConfig returns undefined', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn',
            Runtime: 'nodejs20.x',
            Handler: 'index.handler',
          },
          Tags: {},
        })
        .mockResolvedValueOnce({}); // RecursiveLoop undefined

      const observed = await provider.readCurrentState(
        'fn',
        'RlFn',
        'AWS::Lambda::Function'
      );
      expect(observed!).not.toHaveProperty('RecursiveLoop');
    });

    // ReservedConcurrentExecutions: same post-create control-plane shape as
    // RecursiveLoop (separate Put/Get/Delete API) but with a meaningful 0
    // value (zero concurrency = full throttle), an UPDATE-time clear
    // sentinel (DeleteFunctionConcurrency on prev set + next undefined),
    // and an emit-when-present readback.

    it('create(): calls PutFunctionConcurrency after CreateFunction when ReservedConcurrentExecutions is set', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({
          FunctionName: 'fn-pc',
          FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-pc',
        })
        .mockResolvedValueOnce({}); // PutFunctionConcurrency

      await provider.create('PcFn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-pc',
        Role: 'arn:aws:iam::123456789012:role/exec',
        Handler: 'index.handler',
        Runtime: 'nodejs20.x',
        Code: { S3Bucket: 'b', S3Key: 'k' },
        ReservedConcurrentExecutions: 50,
      });

      expect(mockLambdaSend).toHaveBeenCalledTimes(2);
      const putCall = mockLambdaSend.mock.calls.find(
        (c) => c[0] instanceof PutFunctionConcurrencyCommand
      );
      expect(putCall).toBeDefined();
      expect((putCall![0] as PutFunctionConcurrencyCommand).input).toEqual({
        FunctionName: 'fn-pc',
        ReservedConcurrentExecutions: 50,
      });
    });

    it('create(): preserves ReservedConcurrentExecutions=0 (zero is meaningful — full throttle)', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({
          FunctionName: 'fn-zero',
          FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-zero',
        })
        .mockResolvedValueOnce({});

      await provider.create('ZeroFn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-zero',
        Role: 'arn:aws:iam::123456789012:role/exec',
        Handler: 'index.handler',
        Runtime: 'nodejs20.x',
        Code: { S3Bucket: 'b', S3Key: 'k' },
        ReservedConcurrentExecutions: 0,
      });

      const putCall = mockLambdaSend.mock.calls.find(
        (c) => c[0] instanceof PutFunctionConcurrencyCommand
      );
      expect((putCall![0] as PutFunctionConcurrencyCommand).input).toEqual({
        FunctionName: 'fn-zero',
        ReservedConcurrentExecutions: 0,
      });
    });

    it('create(): omits PutFunctionConcurrency when ReservedConcurrentExecutions is absent', async () => {
      mockLambdaSend.mockResolvedValueOnce({
        FunctionName: 'fn-no-pc',
        FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-no-pc',
      });

      await provider.create('NoPcFn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-no-pc',
        Role: 'arn:aws:iam::123456789012:role/exec',
        Handler: 'index.handler',
        Runtime: 'nodejs20.x',
        Code: { S3Bucket: 'b', S3Key: 'k' },
      });

      const putCalls = mockLambdaSend.mock.calls.filter(
        (c) => c[0] instanceof PutFunctionConcurrencyCommand
      );
      expect(putCalls).toHaveLength(0);
    });

    it('create(): rolls back via DeleteFunction when PutFunctionConcurrency fails (atomicity)', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({
          FunctionName: 'fn-pc-fail',
          FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-pc-fail',
        })
        .mockRejectedValueOnce(new Error('PutFunctionConcurrency denied'))
        .mockResolvedValueOnce({}); // DeleteFunction cleanup

      await expect(
        provider.create('PcFailFn', 'AWS::Lambda::Function', {
          FunctionName: 'fn-pc-fail',
          Role: 'arn:aws:iam::123456789012:role/exec',
          Handler: 'index.handler',
          Runtime: 'nodejs20.x',
          Code: { S3Bucket: 'b', S3Key: 'k' },
          ReservedConcurrentExecutions: 50,
        })
      ).rejects.toThrow(ProvisioningError);

      expect(mockLambdaSend).toHaveBeenCalledTimes(3);
      const calls = mockLambdaSend.mock.calls;
      expect(calls[0]?.[0]).toBeInstanceOf(CreateFunctionCommand);
      expect(calls[1]?.[0]).toBeInstanceOf(PutFunctionConcurrencyCommand);
      expect(calls[2]?.[0]).toBeInstanceOf(DeleteFunctionCommand);
    });

    it('update(): emits PutFunctionConcurrency when ReservedConcurrentExecutions changes', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({}) // PutFunctionConcurrency
        .mockResolvedValueOnce({
          Configuration: { FunctionArn: 'arn', FunctionName: 'fn' },
        });

      await provider.update(
        'PcFn',
        'fn',
        'AWS::Lambda::Function',
        { ReservedConcurrentExecutions: 100 },
        { ReservedConcurrentExecutions: 50 }
      );

      const putCalls = mockLambdaSend.mock.calls.filter(
        (c) => c[0] instanceof PutFunctionConcurrencyCommand
      );
      expect(putCalls).toHaveLength(1);
      expect((putCalls[0]![0] as PutFunctionConcurrencyCommand).input).toEqual({
        FunctionName: 'fn',
        ReservedConcurrentExecutions: 100,
      });
    });

    it('update(): removing ReservedConcurrentExecutions (number -> undefined) calls DeleteFunctionConcurrency (clear sentinel)', async () => {
      // Unlike RecursiveLoop (which has no AWS clear API and just leaves
      // the last-set value pinned), ReservedConcurrentExecutions DOES
      // have a clear API. A user dropping the template prop after
      // previously setting it should actually un-throttle the function.
      mockLambdaSend
        .mockResolvedValueOnce({}) // DeleteFunctionConcurrency
        .mockResolvedValueOnce({
          Configuration: { FunctionArn: 'arn', FunctionName: 'fn' },
        });

      await provider.update(
        'PcFn',
        'fn',
        'AWS::Lambda::Function',
        {},
        { ReservedConcurrentExecutions: 50 }
      );

      const deleteCalls = mockLambdaSend.mock.calls.filter(
        (c) => c[0] instanceof DeleteFunctionConcurrencyCommand
      );
      expect(deleteCalls).toHaveLength(1);
      expect((deleteCalls[0]![0] as DeleteFunctionConcurrencyCommand).input).toEqual({
        FunctionName: 'fn',
      });
    });

    it('update(): unchanged ReservedConcurrentExecutions produces zero Put/Delete calls', async () => {
      mockLambdaSend.mockResolvedValueOnce({
        Configuration: { FunctionArn: 'arn', FunctionName: 'fn' },
      });

      await provider.update(
        'PcFn',
        'fn',
        'AWS::Lambda::Function',
        { ReservedConcurrentExecutions: 50 },
        { ReservedConcurrentExecutions: 50 }
      );

      const putCalls = mockLambdaSend.mock.calls.filter(
        (c) => c[0] instanceof PutFunctionConcurrencyCommand
      );
      const deleteCalls = mockLambdaSend.mock.calls.filter(
        (c) => c[0] instanceof DeleteFunctionConcurrencyCommand
      );
      expect(putCalls).toHaveLength(0);
      expect(deleteCalls).toHaveLength(0);
    });

    it('readCurrentState(): emits ReservedConcurrentExecutions when GetFunctionConcurrency returns a value', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn',
            Runtime: 'nodejs20.x',
            Handler: 'index.handler',
          },
          Tags: {},
        })
        .mockResolvedValueOnce({}) // GetFunctionRecursionConfig (undefined)
        .mockResolvedValueOnce({ ReservedConcurrentExecutions: 50 }); // GetFunctionConcurrency

      const observed = bagOf(await provider.readCurrentState(
        'fn',
        'PcFn',
        'AWS::Lambda::Function'
      ));
      expect(observed!['ReservedConcurrentExecutions']).toBe(50);
    });

    it('readCurrentState(): omits ReservedConcurrentExecutions when GetFunctionConcurrency returns no value (typical un-throttled function)', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn',
            Runtime: 'nodejs20.x',
            Handler: 'index.handler',
          },
          Tags: {},
        })
        .mockResolvedValueOnce({}) // GetFunctionRecursionConfig (undefined)
        .mockResolvedValueOnce({}); // GetFunctionConcurrency (no field)

      const observed = await provider.readCurrentState(
        'fn',
        'PcFn',
        'AWS::Lambda::Function'
      );
      expect(observed!).not.toHaveProperty('ReservedConcurrentExecutions');
    });
  });

  describe('update', () => {
    it('sends VpcConfig change via UpdateFunctionConfiguration', async () => {
      // 1) UpdateFunctionConfiguration
      // 2) GetFunction (waitUntilFunctionUpdatedV2 — LastUpdateStatus=Successful)
      // 3) GetFunction (final attribute fetch)
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-vpc',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-vpc',
          },
        });

      const result = await provider.update(
        'VpcFn',
        'fn-vpc',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          VpcConfig: {
            SubnetIds: ['subnet-new'],
            SecurityGroupIds: ['sg-new'],
          },
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          VpcConfig: {
            SubnetIds: ['subnet-old'],
            SecurityGroupIds: ['sg-old'],
          },
        }
      );

      expect(result.physicalId).toBe('fn-vpc');
      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(cmd.input.VpcConfig).toEqual({
        SubnetIds: ['subnet-new'],
        SecurityGroupIds: ['sg-new'],
      });
    });

    it('detaches the function from a VPC by sending empty arrays when VpcConfig is removed', async () => {
      // UpdateFunctionConfiguration treats an absent VpcConfig as "no
      // change", so we must explicitly send empty SubnetIds and
      // SecurityGroupIds to detach a function from its VPC.
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-detach',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-detach',
          },
        });

      await provider.update(
        'VpcFn',
        'fn-detach',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          // VpcConfig intentionally absent.
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          VpcConfig: {
            SubnetIds: ['subnet-old'],
            SecurityGroupIds: ['sg-old'],
          },
        }
      );

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(cmd.input.VpcConfig).toEqual({
        SubnetIds: [],
        SecurityGroupIds: [],
      });
    });

    it('does not send VpcConfig at all when neither previous nor new has VpcConfig', async () => {
      // Force a config update by changing Timeout, then verify the input
      // does not include a synthetic empty VpcConfig.
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-no-vpc',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-no-vpc',
          },
        });

      await provider.update(
        'NoVpcFn',
        'fn-no-vpc',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Timeout: 30,
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Timeout: 10,
        }
      );

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(cmd.input.VpcConfig).toBeUndefined();
    });

    it('waits for LastUpdateStatus === Successful between UpdateFunctionConfiguration and UpdateFunctionCode', async () => {
      // UpdateFunctionConfiguration is async; calling UpdateFunctionCode
      // before LastUpdateStatus flips to Successful triggers the same
      // "function is currently in the following state" rejection that
      // bites Custom Resource Invokes after CreateFunction. Verify the
      // ordering: Update -> wait -> Update -> wait -> attribute fetch.
      mockLambdaSend
        .mockResolvedValueOnce({}) // UpdateFunctionConfiguration
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } }) // waiter #1
        .mockResolvedValueOnce({}) // UpdateFunctionCode
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } }) // waiter #2
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-both',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-both',
          },
        });

      await provider.update(
        'Fn',
        'fn-both',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Timeout: 60,
          Code: { S3Bucket: 'new-b', S3Key: 'new-k' },
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Timeout: 30,
          Code: { S3Bucket: 'old-b', S3Key: 'old-k' },
        }
      );

      expect(mockLambdaSend).toHaveBeenCalledTimes(5);
      expect(mockLambdaSend.mock.calls[0][0]).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      // calls[1] is the waiter's GetFunction.
      expect(mockLambdaSend.mock.calls[2][0]).toBeInstanceOf(UpdateFunctionCodeCommand);
      // calls[3] is the second waiter's GetFunction.
    });

    it('fires UpdateFunctionCode with Architectures on an arch-only switch (code unchanged)', async () => {
      // Architectures rides on UpdateFunctionCode, so an x86_64 -> arm64
      // switch with byte-identical code must still issue UpdateFunctionCode
      // (it was previously silently dropped).
      mockLambdaSend
        .mockResolvedValueOnce({}) // UpdateFunctionCode
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } }) // waiter
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-arch',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-arch',
          },
        });

      await provider.update(
        'Fn',
        'fn-arch',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'b', S3Key: 'k' },
          Architectures: ['arm64'],
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'b', S3Key: 'k' },
          Architectures: ['x86_64'],
        }
      );

      const codeCmd = mockLambdaSend.mock.calls[0][0];
      expect(codeCmd).toBeInstanceOf(UpdateFunctionCodeCommand);
      expect(codeCmd.input.Architectures).toEqual(['arm64']);
      expect(codeCmd.input.S3Bucket).toBe('b');
      expect(codeCmd.input.S3Key).toBe('k');
    });

    it('omits Architectures from UpdateFunctionCode when only the code changed', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({}) // UpdateFunctionCode
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } }) // waiter
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-code',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-code',
          },
        });

      await provider.update(
        'Fn',
        'fn-code',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'new-b', S3Key: 'new-k' },
          Architectures: ['x86_64'],
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'old-b', S3Key: 'old-k' },
          Architectures: ['x86_64'],
        }
      );

      const codeCmd = mockLambdaSend.mock.calls[0][0];
      expect(codeCmd).toBeInstanceOf(UpdateFunctionCodeCommand);
      expect(codeCmd.input.Architectures).toBeUndefined();
    });

    it('reverts to x86_64 when the Architectures property is removed', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({}) // UpdateFunctionCode
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } }) // waiter
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-revert',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-revert',
          },
        });

      await provider.update(
        'Fn',
        'fn-revert',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'b', S3Key: 'k' },
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'b', S3Key: 'k' },
          Architectures: ['arm64'],
        }
      );

      const codeCmd = mockLambdaSend.mock.calls[0][0];
      expect(codeCmd).toBeInstanceOf(UpdateFunctionCodeCommand);
      expect(codeCmd.input.Architectures).toEqual(['x86_64']);
    });

    it('fires UpdateFunctionCode when the arch is added from absent (default x86_64 -> arm64)', async () => {
      // The most common real-world edit: the template had no explicit
      // architecture (Lambda default x86_64) and the user adds arm64. Both
      // comparison sides are normalized, so this must be detected as a
      // change even though previousProperties carries no Architectures key.
      mockLambdaSend
        .mockResolvedValueOnce({}) // UpdateFunctionCode
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } }) // waiter
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-add-arch',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-add-arch',
          },
        });

      await provider.update(
        'Fn',
        'fn-add-arch',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'b', S3Key: 'k' },
          Architectures: ['arm64'],
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'b', S3Key: 'k' },
        }
      );

      const codeCmd = mockLambdaSend.mock.calls[0][0];
      expect(codeCmd).toBeInstanceOf(UpdateFunctionCodeCommand);
      expect(codeCmd.input.Architectures).toEqual(['arm64']);
    });

    it('treats an explicit-x86_64 <-> absent transition as no change (no needless code redeploy)', async () => {
      // Both sides mean the Lambda default architecture; a template edit
      // that merely adds or removes the explicit ['x86_64'] must not fire
      // UpdateFunctionCode when the code is unchanged.
      mockLambdaSend.mockResolvedValueOnce({
        Configuration: {
          FunctionName: 'fn-noop',
          FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-noop',
        },
      }); // final attribute fetch (no config / code mutation expected before it)
      await provider.update(
        'Fn',
        'fn-noop',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'b', S3Key: 'k' },
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'b', S3Key: 'k' },
          Architectures: ['x86_64'],
        }
      );

      const codeCall = mockLambdaSend.mock.calls.find(
        (c) => c[0] instanceof UpdateFunctionCodeCommand
      );
      expect(codeCall).toBeUndefined();
    });

    it('treats an empty-array previous Architectures ([]) as the default x86_64 (drift-baseline no-op)', async () => {
      // readCurrentState emits `Architectures: []` when GetFunction omits the
      // field (a non-arm64 function), so a drift-baseline UPDATE compares
      // previous `[]` against a template default `['x86_64']`. normalizeArchitectures
      // maps both to ['x86_64'], so this must be a no-op — not a needless
      // arch-switch code redeploy.
      mockLambdaSend.mockResolvedValueOnce({
        Configuration: {
          FunctionName: 'fn-empty-arch',
          FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-empty-arch',
        },
      }); // final attribute fetch (no config / code mutation expected before it)
      await provider.update(
        'Fn',
        'fn-empty-arch',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'b', S3Key: 'k' },
          Architectures: ['x86_64'],
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'b', S3Key: 'k' },
          Architectures: [],
        }
      );

      const codeCall = mockLambdaSend.mock.calls.find(
        (c) => c[0] instanceof UpdateFunctionCodeCommand
      );
      expect(codeCall).toBeUndefined();
    });

    it('fires ONE UpdateFunctionCode carrying both the new code and the new Architectures on a combined arch+code change', async () => {
      // A code change and an arch switch both ride on UpdateFunctionCode; the
      // provider folds them into a single call so the deploy does not issue
      // two code deployments.
      mockLambdaSend
        .mockResolvedValueOnce({}) // UpdateFunctionCode
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } }) // waiter
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-combo',
            FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:fn-combo',
          },
        }); // final attribute fetch
      await provider.update(
        'Fn',
        'fn-combo',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'b', S3Key: 'k-new' },
          Architectures: ['arm64'],
        },
        {
          Role: 'arn:aws:iam::123456789012:role/exec',
          Code: { S3Bucket: 'b', S3Key: 'k-old' },
          Architectures: ['x86_64'],
        }
      );

      const codeCalls = mockLambdaSend.mock.calls.filter(
        (c) => c[0] instanceof UpdateFunctionCodeCommand
      );
      expect(codeCalls).toHaveLength(1);
      const codeCmd = codeCalls[0]?.[0] as UpdateFunctionCodeCommand;
      expect(codeCmd.input.S3Key).toBe('k-new');
      expect(codeCmd.input.Architectures).toEqual(['arm64']);
    });

    it('throws ProvisioningError when the post-update waiter sees LastUpdateStatus === Failed', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({}) // UpdateFunctionConfiguration
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Failed' } });

      await expect(
        provider.update(
          'Fn',
          'fn-bad',
          'AWS::Lambda::Function',
          {
            Role: 'arn:aws:iam::123456789012:role/exec',
            Timeout: 60,
          },
          {
            Role: 'arn:aws:iam::123456789012:role/exec',
            Timeout: 30,
          }
        )
      ).rejects.toThrow(/update did not complete/);
    });
  });

  describe('delete', () => {
    it('skips VPC handling when no VpcConfig is provided', async () => {
      mockLambdaSend.mockResolvedValueOnce({});

      await provider.delete('Fn', 'fn-no-vpc', 'AWS::Lambda::Function', {});

      expect(mockLambdaSend).toHaveBeenCalledTimes(1);
      expect(mockLambdaSend.mock.calls[0][0]).toBeInstanceOf(DeleteFunctionCommand);
      expect(mockEc2Send).not.toHaveBeenCalled();
    });

    it('skips VPC handling when VpcConfig has empty SubnetIds', async () => {
      mockLambdaSend.mockResolvedValueOnce({});

      await provider.delete('Fn', 'fn-empty', 'AWS::Lambda::Function', {
        VpcConfig: { SubnetIds: [], SecurityGroupIds: [] },
      });

      expect(mockLambdaSend).toHaveBeenCalledTimes(1);
      expect(mockEc2Send).not.toHaveBeenCalled();
    });

    it('pre-detaches VPC config (UpdateFunctionConfiguration with empty arrays) and waits for Active before DeleteFunction', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({}) // UpdateFunctionConfiguration (pre-detach)
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } }) // GetFunction (wait)
        .mockResolvedValueOnce({}); // DeleteFunction
      mockEc2Send.mockResolvedValueOnce({ NetworkInterfaces: [] });

      const promise = provider.delete('Fn', 'fn-vpc', 'AWS::Lambda::Function', {
        VpcConfig: { SubnetIds: ['subnet-aaa'], SecurityGroupIds: ['sg-1'] },
      });
      await vi.advanceTimersByTimeAsync(15_000);
      await promise;

      expect(mockLambdaSend).toHaveBeenCalledTimes(3);
      const updateCmd = mockLambdaSend.mock.calls[0][0];
      expect(updateCmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(updateCmd.input.VpcConfig).toEqual({ SubnetIds: [], SecurityGroupIds: [] });
      expect(mockLambdaSend.mock.calls[2][0]).toBeInstanceOf(DeleteFunctionCommand);
    });

    it('clears an EFS mount in the same pre-detach call, which Lambda otherwise refuses', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({}) // UpdateFunctionConfiguration (pre-detach)
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } }) // GetFunction (wait)
        .mockResolvedValueOnce({}); // DeleteFunction
      mockEc2Send.mockResolvedValueOnce({ NetworkInterfaces: [] });

      const promise = provider.delete('Fn', 'fn-efs', 'AWS::Lambda::Function', {
        VpcConfig: { SubnetIds: ['subnet-aaa'], SecurityGroupIds: ['sg-1'] },
        FileSystemConfigs: [
          {
            Arn: 'arn:aws:elasticfilesystem:us-east-1:123456789012:access-point/fsap-1',
            LocalMountPath: '/mnt/data',
          },
        ],
      });
      await vi.advanceTimersByTimeAsync(15_000);
      await promise;

      const updateCmd = mockLambdaSend.mock.calls[0][0];
      expect(updateCmd).toBeInstanceOf(UpdateFunctionConfigurationCommand);
      expect(updateCmd.input).toEqual({
        FunctionName: 'fn-efs',
        VpcConfig: { SubnetIds: [], SecurityGroupIds: [] },
        FileSystemConfigs: [],
      });
      expect(mockLambdaSend.mock.calls[2][0]).toBeInstanceOf(DeleteFunctionCommand);
    });

    it('returns early when pre-detach hits ResourceNotFoundException (function already gone)', async () => {
      mockLambdaSend.mockRejectedValueOnce(
        new ResourceNotFoundException({
          message: 'Function not found',
          $metadata: {},
        })
      );

      await provider.delete('Fn', 'fn-gone', 'AWS::Lambda::Function', {
        VpcConfig: { SubnetIds: ['subnet-aaa'], SecurityGroupIds: ['sg-1'] },
      });

      expect(mockLambdaSend).toHaveBeenCalledTimes(1);
      expect(mockEc2Send).not.toHaveBeenCalled();
    });

    it('continues with DeleteFunction when pre-detach fails with non-NotFound error', async () => {
      mockLambdaSend
        .mockRejectedValueOnce(new Error('Throttling'))
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } }) // GetFunction (wait still runs)
        .mockResolvedValueOnce({}); // DeleteFunction
      mockEc2Send.mockResolvedValueOnce({ NetworkInterfaces: [] });

      const promise = provider.delete('Fn', 'fn-vpc', 'AWS::Lambda::Function', {
        VpcConfig: { SubnetIds: ['subnet-aaa'], SecurityGroupIds: ['sg-1'] },
      });
      await vi.advanceTimersByTimeAsync(15_000);
      await promise;

      expect(mockLambdaSend).toHaveBeenCalledTimes(3);
      expect(mockLambdaSend.mock.calls[2][0]).toBeInstanceOf(DeleteFunctionCommand);
    });

    it('after DeleteFunction sleeps then lists once and per-ENI deletes in parallel', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({}) // UpdateFunctionConfiguration (pre-detach)
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } }) // GetFunction (wait)
        .mockResolvedValueOnce({}); // DeleteFunction

      mockEc2Send
        .mockResolvedValueOnce({
          NetworkInterfaces: [
            {
              NetworkInterfaceId: 'eni-aaa',
              Description: 'AWS Lambda VPC ENI-fn-vpc',
              Status: 'available',
            },
          ],
        })
        .mockResolvedValueOnce({}); // DeleteNetworkInterface success

      const promise = provider.delete('Fn', 'fn-vpc', 'AWS::Lambda::Function', {
        VpcConfig: { SubnetIds: ['subnet-aaa'], SecurityGroupIds: ['sg-1'] },
      });

      // Advance past the initial 10s sleep so list+delete fire.
      await vi.advanceTimersByTimeAsync(15_000);
      await promise;

      // 1 list + 1 DeleteNetworkInterface (no re-list in delstack pattern).
      expect(mockEc2Send).toHaveBeenCalledTimes(2);
      expect(mockEc2Send.mock.calls[0][0]).toBeInstanceOf(DescribeNetworkInterfacesCommand);
    });

    it('matches ENIs whose Description token is a hyphen-prefix of the physical function name (CDK suffix)', async () => {
      const physicalName = 'CdkdBenchCdkSample-ApiFunction-zZBaJTabq03f';
      const eniDescription = 'AWS Lambda VPC ENI-CdkdBenchCdkSample-ApiFunction';

      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({});

      mockEc2Send
        .mockResolvedValueOnce({
          NetworkInterfaces: [
            {
              NetworkInterfaceId: 'eni-cdk',
              Description: eniDescription,
              Status: 'available',
            },
          ],
        })
        .mockResolvedValueOnce({}); // DeleteNetworkInterface

      const promise = provider.delete('Fn', physicalName, 'AWS::Lambda::Function', {
        VpcConfig: { SubnetIds: ['subnet-aaa'], SecurityGroupIds: ['sg-1'] },
      });
      await vi.advanceTimersByTimeAsync(15_000);
      await promise;

      expect(mockEc2Send).toHaveBeenCalledTimes(2);
    });

    it('rejects ENIs where the function name appears only as a non-hyphen-bounded prefix', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({});

      mockEc2Send.mockResolvedValueOnce({
        NetworkInterfaces: [
          {
            NetworkInterfaceId: 'eni-myfn',
            Description: 'AWS Lambda VPC ENI-myfn-abc123',
            Status: 'available',
          },
        ],
      });

      const promise = provider.delete('Fn', 'fn', 'AWS::Lambda::Function', {
        VpcConfig: { SubnetIds: ['subnet-aaa'], SecurityGroupIds: ['sg-1'] },
      });
      await vi.advanceTimersByTimeAsync(15_000);
      await promise;

      // Only the list — no DeleteNetworkInterface because the token doesn't match.
      expect(mockEc2Send).toHaveBeenCalledTimes(1);
    });

    it('paginates DescribeNetworkInterfaces using NextToken', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({});

      mockEc2Send
        .mockResolvedValueOnce({
          NetworkInterfaces: [
            {
              NetworkInterfaceId: 'eni-x',
              Description: 'AWS Lambda VPC ENI-other-fn-xxx',
              Status: 'available',
            },
          ],
          NextToken: 'page2',
        })
        .mockResolvedValueOnce({ NetworkInterfaces: [] });

      const promise = provider.delete('Fn', 'fn-vpc', 'AWS::Lambda::Function', {
        VpcConfig: { SubnetIds: ['subnet-aaa'], SecurityGroupIds: ['sg-1'] },
      });
      await vi.advanceTimersByTimeAsync(15_000);
      await promise;

      expect(mockEc2Send).toHaveBeenCalledTimes(2);
      expect(mockEc2Send.mock.calls[1][0].input.NextToken).toBe('page2');
    });

    it('retries DeleteNetworkInterface within the per-ENI budget when AWS reports in-use', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({});

      mockEc2Send
        .mockResolvedValueOnce({
          NetworkInterfaces: [
            {
              NetworkInterfaceId: 'eni-inuse',
              Description: 'AWS Lambda VPC ENI-fn-vpc',
              Status: 'in-use',
            },
          ],
        })
        .mockRejectedValueOnce(new Error('InvalidParameterValue: in-use'))
        .mockResolvedValueOnce({}); // 2nd attempt succeeds (AWS detached)

      const promise = provider.delete('Fn', 'fn-vpc', 'AWS::Lambda::Function', {
        VpcConfig: { SubnetIds: ['subnet-aaa'], SecurityGroupIds: ['sg-1'] },
      });
      // Past initial sleep (10s) + one 15s retry interval.
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(promise).resolves.toBeUndefined();
    });

    it('warns and resolves when DeleteNetworkInterface budget runs out', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({});

      mockEc2Send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'DescribeNetworkInterfacesCommand') {
          return {
            NetworkInterfaces: [
              {
                NetworkInterfaceId: 'eni-stuck',
                Description: 'AWS Lambda VPC ENI-fn-vpc',
                Status: 'in-use',
              },
            ],
          };
        }
        throw new Error('In-use');
      });

      const promise = provider.delete('Fn', 'fn-vpc', 'AWS::Lambda::Function', {
        VpcConfig: { SubnetIds: ['subnet-aaa'], SecurityGroupIds: ['sg-1'] },
      });
      // Past initial sleep + the 30-minute per-ENI budget.
      await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
      await expect(promise).resolves.toBeUndefined();
    });

    // go-to-k/cdkd#5276: the per-ENI budget equalled the default per-resource
    // deadline, so a slow hyperplane release failed the delete at the engine's
    // deadline before the give-up could hand the ENI to the Subnet / SG deletes.
    describe('ENI phase ends before the per-resource deadline (#5276)', () => {
      const stuckEni = () =>
        mockEc2Send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
          if (cmd.constructor.name === 'DescribeNetworkInterfacesCommand') {
            return {
              NetworkInterfaces: [
                {
                  NetworkInterfaceId: 'eni-stuck',
                  Description: 'AWS Lambda VPC ENI-fn-vpc',
                  Status: 'in-use',
                },
              ],
            };
          }
          throw new Error('InvalidParameterValue: in-use');
        });

      const MIN = 60 * 1000;
      const runDelete = () => {
        mockLambdaSend
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
          .mockResolvedValueOnce({});
        return provider.delete('Fn', 'fn-vpc', 'AWS::Lambda::Function', {
          VpcConfig: { SubnetIds: ['subnet-aaa'], SecurityGroupIds: ['sg-1'] },
        });
      };
      // `beforeDelete` stands for engine time spent inside the same deadline
      // before delete() runs (a create-first replacement's create, a retry).
      const startDelete = (timeoutMs?: number, beforeDeleteMs = 0) => {
        let settled = false;
        const operation = async () => {
          if (beforeDeleteMs > 0) await new Promise((r) => setTimeout(r, beforeDeleteMs));
          return runDelete();
        };
        const promise = (
          timeoutMs === undefined
            ? operation()
            : withResourceDeadline(operation, {
                warnAfterMs: 1000,
                timeoutMs,
                onTimeout: () => new Error('engine deadline fired'),
              })
        ).finally(() => {
          settled = true;
        });
        return { promise, isSettled: () => settled };
      };

      it('at the default 30m deadline, gives up 2m before it rather than at the 30m budget', async () => {
        stuckEni();
        const { promise, isSettled } = startDelete(30 * MIN);

        await vi.advanceTimersByTimeAsync(27 * MIN);
        expect(isSettled()).toBe(false);
        await vi.advanceTimersByTimeAsync(MIN);
        expect(isSettled()).toBe(true);
        await expect(promise).resolves.toBeUndefined();
        expect(mockLoggerWarn).toHaveBeenCalledWith(expect.stringContaining('Gave up deleting ENI'));
      });

      it('follows a shorter --resource-timeout', async () => {
        stuckEni();
        const { promise, isSettled } = startDelete(10 * MIN);

        await vi.advanceTimersByTimeAsync(7 * MIN);
        expect(isSettled()).toBe(false);
        await vi.advanceTimersByTimeAsync(MIN);
        expect(isSettled()).toBe(true);
        await expect(promise).resolves.toBeUndefined();
      });

      it('counts deadline time spent before delete() ran', async () => {
        stuckEni();
        const { promise, isSettled } = startDelete(30 * MIN, 10 * MIN);

        await vi.advanceTimersByTimeAsync(27 * MIN);
        expect(isSettled()).toBe(false);
        await vi.advanceTimersByTimeAsync(MIN);
        expect(isSettled()).toBe(true);
        await expect(promise).resolves.toBeUndefined();
      });

      it('keeps the 30m per-ENI budget when the deadline is longer', async () => {
        stuckEni();
        const { promise, isSettled } = startDelete(60 * MIN);

        await vi.advanceTimersByTimeAsync(29 * MIN);
        expect(isSettled()).toBe(false);
        await vi.advanceTimersByTimeAsync(2 * MIN);
        expect(isSettled()).toBe(true);
        await expect(promise).resolves.toBeUndefined();
      });

      it('keeps the 30m per-ENI budget outside any deadline (rollback replay)', async () => {
        stuckEni();
        const { promise, isSettled } = startDelete();

        await vi.advanceTimersByTimeAsync(29 * MIN);
        expect(isSettled()).toBe(false);
        await vi.advanceTimersByTimeAsync(2 * MIN);
        expect(isSettled()).toBe(true);
        await expect(promise).resolves.toBeUndefined();
      });
    });

    it('returns gracefully when the initial DescribeNetworkInterfaces fails', async () => {
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({});

      mockEc2Send.mockRejectedValueOnce(new Error('ThrottlingException'));

      const promise = provider.delete('Fn', 'fn-vpc', 'AWS::Lambda::Function', {
        VpcConfig: { SubnetIds: ['subnet-aaa'], SecurityGroupIds: ['sg-1'] },
      });
      await vi.advanceTimersByTimeAsync(15_000);
      // Subnet/SG provider will retry from its side, so list-failure is non-fatal.
      await expect(promise).resolves.toBeUndefined();
      expect(mockEc2Send).toHaveBeenCalledTimes(1);
    });
  });

  describe('delete region verification', () => {
    // The PR-2 contract: a `*NotFound` error must not be treated as
    // idempotent delete success when the AWS client's region differs from
    // the region recorded in stack state. Otherwise a destroy run with the
    // wrong region silently strips every resource from state and orphans
    // the actual AWS resources in the real region (the originating bug).

    it('treats NotFound as success when context.expectedRegion matches client region', async () => {
      mockLambdaSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ message: 'Function not found', $metadata: {} })
      );

      // Mocked client.config.region() returns 'us-east-1' (see mock above).
      await expect(
        provider.delete(
          'Fn',
          'fn-gone',
          'AWS::Lambda::Function',
          {},
          { expectedRegion: 'us-east-1' }
        )
      ).resolves.toBeUndefined();
      expect(mockLambdaSend).toHaveBeenCalledTimes(1);
    });

    it('throws ProvisioningError on NotFound when context.expectedRegion does not match client region', async () => {
      mockLambdaSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ message: 'Function not found', $metadata: {} })
      );

      await expect(
        provider.delete(
          'Fn',
          'fn-gone',
          'AWS::Lambda::Function',
          {},
          { expectedRegion: 'us-west-2' }
        )
      ).rejects.toThrow(/us-east-1.*us-west-2|us-west-2.*us-east-1/);
    });

    it('preserves existing idempotent NotFound behavior when context is omitted', async () => {
      mockLambdaSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ message: 'Function not found', $metadata: {} })
      );

      // No context argument -> back-compat path, NotFound silently succeeds.
      await expect(
        provider.delete('Fn', 'fn-gone', 'AWS::Lambda::Function', {})
      ).resolves.toBeUndefined();
    });
  });

  describe('getAttribute', () => {
    it('returns Arn from GetFunction', async () => {
      mockLambdaSend.mockResolvedValueOnce({
        Configuration: { FunctionArn: 'arn:aws:lambda:us-east-1:123:function:my-fn' },
      });

      const result = await provider.getAttribute('my-fn', 'AWS::Lambda::Function', 'Arn');
      expect(result).toBe('arn:aws:lambda:us-east-1:123:function:my-fn');
    });

    it('returns undefined for unknown attribute without calling AWS', async () => {
      const result = await provider.getAttribute('my-fn', 'AWS::Lambda::Function', 'Unknown');
      expect(result).toBeUndefined();
      expect(mockLambdaSend).not.toHaveBeenCalled();
    });

    it('returns undefined when function does not exist', async () => {
      mockLambdaSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ message: 'not found', $metadata: {} })
      );

      const result = await provider.getAttribute('missing-fn', 'AWS::Lambda::Function', 'Arn');
      expect(result).toBeUndefined();
    });

    it('returns SnapStartResponse.ApplyOn from GetFunction.Configuration.SnapStart.ApplyOn', async () => {
      mockLambdaSend.mockResolvedValueOnce({
        Configuration: {
          FunctionArn: 'arn:aws:lambda:us-east-1:123:function:my-fn',
          SnapStart: { ApplyOn: 'PublishedVersions', OptimizationStatus: 'On' },
        },
      });

      const result = await provider.getAttribute(
        'my-fn',
        'AWS::Lambda::Function',
        'SnapStartResponse.ApplyOn'
      );
      expect(result).toBe('PublishedVersions');
    });

    it('returns SnapStartResponse.OptimizationStatus from GetFunction.Configuration.SnapStart.OptimizationStatus', async () => {
      mockLambdaSend.mockResolvedValueOnce({
        Configuration: {
          FunctionArn: 'arn:aws:lambda:us-east-1:123:function:my-fn',
          SnapStart: { ApplyOn: 'PublishedVersions', OptimizationStatus: 'On' },
        },
      });

      const result = await provider.getAttribute(
        'my-fn',
        'AWS::Lambda::Function',
        'SnapStartResponse.OptimizationStatus'
      );
      expect(result).toBe('On');
    });
  });

  describe('inline Code.ZipFile', () => {
    // Reads the first entry's filename out of the hand-rolled ZIP that
    // createZipFromInlineCode emits. Layout: local file header at offset 0,
    // filename length at byte 26 (uint16 LE), filename at byte 30.
    function readZipEntryName(buf: Uint8Array): string {
      const view = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
      const nameLen = view.readUInt16LE(26);
      return view.subarray(30, 30 + nameLen).toString('utf-8');
    }

    function readZipEntryBody(buf: Uint8Array): string {
      const view = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
      const compressedSize = view.readUInt32LE(18);
      const nameLen = view.readUInt16LE(26);
      const extraLen = view.readUInt16LE(28);
      const dataStart = 30 + nameLen + extraLen;
      const compressed = view.subarray(dataStart, dataStart + compressedSize);
      return zlib.inflateRawSync(compressed).toString('utf-8');
    }

    describe('inlineCodeFileNameForRuntime helper', () => {
      it('returns index.py for python runtimes', () => {
        expect(inlineCodeFileNameForRuntime('python3.12')).toBe('index.py');
        expect(inlineCodeFileNameForRuntime('python3.9')).toBe('index.py');
      });

      it('returns index.js for nodejs runtimes', () => {
        expect(inlineCodeFileNameForRuntime('nodejs20.x')).toBe('index.js');
        expect(inlineCodeFileNameForRuntime('nodejs22.x')).toBe('index.js');
      });

      it('defaults to index.js for undefined or unknown runtimes', () => {
        // Code.fromInline only supports nodejs + python; an unknown runtime
        // here means a hand-crafted template. Default to nodejs because
        // it's the most common in CDK apps.
        expect(inlineCodeFileNameForRuntime(undefined)).toBe('index.js');
        expect(inlineCodeFileNameForRuntime('ruby3.2')).toBe('index.js');
      });
    });

    it('zips inline ZipFile as index.js for nodejs runtime', async () => {
      // Regression test: previously the file was hardcoded as index.py
      // regardless of runtime, breaking nodejs Lambdas with
      // "Runtime.ImportModuleError: Cannot find module 'index'" because
      // the runtime expects index.js / index.mjs and finds neither.
      mockLambdaSend.mockResolvedValueOnce({
        FunctionName: 'fn-inline-node',
        FunctionArn: 'arn:aws:lambda:us-east-1:123:function:fn-inline-node',
      });

      const inlineSource = "exports.handler = async () => ({ statusCode: 200 });\n";
      await provider.create('Fn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-inline-node',
        Role: 'arn:aws:iam::123:role/exec',
        Handler: 'index.handler',
        Runtime: 'nodejs20.x',
        Code: { ZipFile: inlineSource },
      });

      const cmd = mockLambdaSend.mock.calls[0][0];
      expect(cmd).toBeInstanceOf(CreateFunctionCommand);
      const zipBuf = cmd.input.Code.ZipFile as Uint8Array;
      expect(readZipEntryName(zipBuf)).toBe('index.js');
      expect(readZipEntryBody(zipBuf)).toBe(inlineSource);
    });

    it('zips inline ZipFile as index.py for python runtime', async () => {
      mockLambdaSend.mockResolvedValueOnce({
        FunctionName: 'fn-inline-py',
        FunctionArn: 'arn:aws:lambda:us-east-1:123:function:fn-inline-py',
      });

      const inlineSource = "def handler(event, context):\n    return {'statusCode': 200}\n";
      await provider.create('Fn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-inline-py',
        Role: 'arn:aws:iam::123:role/exec',
        Handler: 'index.handler',
        Runtime: 'python3.12',
        Code: { ZipFile: inlineSource },
      });

      const cmd = mockLambdaSend.mock.calls[0][0];
      const zipBuf = cmd.input.Code.ZipFile as Uint8Array;
      expect(readZipEntryName(zipBuf)).toBe('index.py');
      expect(readZipEntryBody(zipBuf)).toBe(inlineSource);
    });

    it('zips inline ZipFile as index.js when runtime is omitted (safe default)', async () => {
      mockLambdaSend.mockResolvedValueOnce({
        FunctionName: 'fn-no-runtime',
        FunctionArn: 'arn:aws:lambda:us-east-1:123:function:fn-no-runtime',
      });

      await provider.create('Fn', 'AWS::Lambda::Function', {
        FunctionName: 'fn-no-runtime',
        Role: 'arn:aws:iam::123:role/exec',
        Handler: 'index.handler',
        Code: { ZipFile: "exports.handler = async () => ({});\n" },
      });

      const cmd = mockLambdaSend.mock.calls[0][0];
      const zipBuf = cmd.input.Code.ZipFile as Uint8Array;
      expect(readZipEntryName(zipBuf)).toBe('index.js');
    });

    it('uses python extension on UpdateFunctionCode when runtime is python', async () => {
      // 1) UpdateFunctionCode (Code changed)
      // 2) GetFunction (waitUntilFunctionUpdatedV2)
      // 3) GetFunction (final attribute fetch)
      mockLambdaSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({
          Configuration: {
            FunctionName: 'fn-py',
            FunctionArn: 'arn:aws:lambda:us-east-1:123:function:fn-py',
          },
        });

      await provider.update(
        'Fn',
        'fn-py',
        'AWS::Lambda::Function',
        {
          Role: 'arn:aws:iam::123:role/exec',
          Runtime: 'python3.12',
          Code: { ZipFile: "def handler(e, c): return {}\n" },
        },
        {
          Role: 'arn:aws:iam::123:role/exec',
          Runtime: 'python3.12',
          Code: { ZipFile: "def handler(e, c): pass\n" },
        }
      );

      const updateCmd = mockLambdaSend.mock.calls[0][0];
      expect(updateCmd).toBeInstanceOf(UpdateFunctionCodeCommand);
      const zipBuf = updateCmd.input.ZipFile as Uint8Array;
      expect(readZipEntryName(zipBuf)).toBe('index.py');
    });
  });
});

// Issue #1134: the `aws:cdk:path` tag walk is removed. AWS rejects
// `aws:`-prefixed tag writes, so that tag never exists on a real resource and
// the walk could not match. import() now resolves only from an explicit
// `--resource` / `Properties.FunctionName`; anything else returns null without
// a lookup.
describe('LambdaFunctionProvider import', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Drop once-queued responses leaked by earlier tests - clearAllMocks()
    // clears calls but NOT unconsumed mockResolvedValueOnce entries.
    mockLambdaSend.mockReset();
  });

  const importInput = () => ({
    logicalId: 'MyFunction',
    resourceType: 'AWS::Lambda::Function',
    stackName: 'MyStack',
    region: 'us-east-1',
    properties: {},
  });

  it('returns null without any AWS call when no explicit id is given', async () => {
    const provider = new LambdaFunctionProvider();
    const result = await provider.import(importInput());

    expect(result).toBeNull();
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });
});
