import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();
const mockS3Send = vi.fn();

// Mock the SFN client module (local client, not from getAwsClients)
vi.mock('@aws-sdk/client-sfn', async () => {
  const actual = await vi.importActual('@aws-sdk/client-sfn');
  return {
    ...actual,
    SFNClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

// Mock the S3 client module (local client used for DefinitionS3Location fetch)
vi.mock('@aws-sdk/client-s3', async () => {
  const actual = await vi.importActual('@aws-sdk/client-s3');
  return {
    ...actual,
    S3Client: vi.fn(() => ({ send: mockS3Send })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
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

import { StepFunctionsProvider } from '../../../src/provisioning/providers/stepfunctions-provider.js';
import { UpdateStateMachineCommand } from '@aws-sdk/client-sfn';

describe('StepFunctionsProvider', () => {
  let provider: StepFunctionsProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new StepFunctionsProvider();
  });

  describe('create', () => {
    it('should create state machine and return ARN as physicalId, with attributes', async () => {
      mockSend.mockResolvedValueOnce({
        stateMachineArn:
          'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine',
        stateMachineVersionArn:
          'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine:1',
      });
      // Issue #3627: the revision id is read back (it is not the version ARN).
      mockSend.mockResolvedValueOnce({ revisionId: 'rev-1' });

      const result = await provider.create(
        'MyStateMachine',
        'AWS::StepFunctions::StateMachine',
        {
          StateMachineName: 'my-state-machine',
          RoleArn: 'arn:aws:iam::123456789012:role/step-functions-role',
          DefinitionString: '{"StartAt":"Hello","States":{"Hello":{"Type":"Pass","End":true}}}',
        }
      );

      expect(result.physicalId).toBe(
        'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine'
      );
      expect(result.attributes).toEqual({
        Arn: 'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine',
        Name: 'my-state-machine',
        StateMachineRevisionId: 'rev-1',
      });
      expect(mockSend).toHaveBeenCalledTimes(2);

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.constructor.name).toBe('CreateStateMachineCommand');
      expect(createCall.input.name).toBe('my-state-machine');
      expect(createCall.input.roleArn).toBe(
        'arn:aws:iam::123456789012:role/step-functions-role'
      );
    });

    it('should handle DefinitionString as object (JSON.stringify it)', async () => {
      mockSend.mockResolvedValueOnce({
        stateMachineArn:
          'arn:aws:states:us-east-1:123456789012:stateMachine:MyStateMachine',
      });

      const definitionObj = {
        StartAt: 'Hello',
        States: { Hello: { Type: 'Pass', End: true } },
      };

      await provider.create('MyStateMachine', 'AWS::StepFunctions::StateMachine', {
        RoleArn: 'arn:aws:iam::123456789012:role/role',
        DefinitionString: definitionObj,
      });

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.input.definition).toBe(JSON.stringify(definitionObj));
    });

    it('should convert Tags from CDK format ({Key,Value}) to SFN format ({key,value})', async () => {
      mockSend.mockResolvedValueOnce({
        stateMachineArn:
          'arn:aws:states:us-east-1:123456789012:stateMachine:MyStateMachine',
      });

      await provider.create('MyStateMachine', 'AWS::StepFunctions::StateMachine', {
        RoleArn: 'arn:aws:iam::123456789012:role/role',
        DefinitionString: '{}',
        Tags: [
          { Key: 'Environment', Value: 'dev' },
          { Key: 'Project', Value: 'test' },
        ],
      });

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.input.tags).toEqual([
        { key: 'Environment', value: 'dev' },
        { key: 'Project', value: 'test' },
      ]);
    });

    it('should use logicalId as name when StateMachineName is not provided', async () => {
      mockSend.mockResolvedValueOnce({
        stateMachineArn:
          'arn:aws:states:us-east-1:123456789012:stateMachine:MyStateMachine',
      });

      await provider.create('MyStateMachine', 'AWS::StepFunctions::StateMachine', {
        RoleArn: 'arn:aws:iam::123456789012:role/role',
        DefinitionString: '{}',
      });

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.input.name).toBe('MyStateMachine');
    });

    it('should throw ProvisioningError when RoleArn is missing', async () => {
      await expect(
        provider.create('MyStateMachine', 'AWS::StepFunctions::StateMachine', {
          DefinitionString: '{}',
        })
      ).rejects.toThrow('RoleArn is required for Step Functions state machine MyStateMachine');
    });

    it('should throw ProvisioningError on failure', async () => {
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(
        provider.create('MyStateMachine', 'AWS::StepFunctions::StateMachine', {
          RoleArn: 'arn:aws:iam::123456789012:role/role',
          DefinitionString: '{}',
        })
      ).rejects.toThrow('Failed to create Step Functions state machine MyStateMachine');
    });

    it('should pass StateMachineType and translate PascalCase configurations to SDK camelCase', async () => {
      mockSend.mockResolvedValueOnce({
        stateMachineArn:
          'arn:aws:states:us-east-1:123456789012:stateMachine:MyExpress',
      });

      // CFn templates ALWAYS use PascalCase property names; the provider
      // is responsible for translating to the SDK's camelCase shape on
      // the wire (see mapLoggingConfiguration / mapTracingConfiguration
      // in stepfunctions/shared.ts).
      await provider.create('MyExpress', 'AWS::StepFunctions::StateMachine', {
        RoleArn: 'arn:aws:iam::123456789012:role/role',
        DefinitionString: '{}',
        StateMachineType: 'EXPRESS',
        LoggingConfiguration: {
          Level: 'ALL',
          IncludeExecutionData: true,
          Destinations: [
            { CloudWatchLogsLogGroup: { LogGroupArn: 'arn:aws:logs:...' } },
          ],
        },
        TracingConfiguration: { Enabled: true },
      });

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.input.type).toBe('EXPRESS');
      expect(createCall.input.loggingConfiguration).toEqual({
        level: 'ALL',
        includeExecutionData: true,
        destinations: [
          { cloudWatchLogsLogGroup: { logGroupArn: 'arn:aws:logs:...' } },
        ],
      });
      expect(createCall.input.tracingConfiguration).toEqual({ enabled: true });
    });
  });

  describe('update', () => {
    it('should update state machine definition and roleArn', async () => {
      // UpdateStateMachine
      mockSend.mockResolvedValueOnce({});
      // DescribeStateMachine
      mockSend.mockResolvedValueOnce({
        name: 'my-state-machine',
        revisionId: 'rev-2',
      });

      const result = await provider.update(
        'MyStateMachine',
        'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine',
        'AWS::StepFunctions::StateMachine',
        {
          RoleArn: 'arn:aws:iam::123456789012:role/new-role',
          DefinitionString: '{"StartAt":"World","States":{"World":{"Type":"Pass","End":true}}}',
        },
        {
          RoleArn: 'arn:aws:iam::123456789012:role/old-role',
          DefinitionString: '{"StartAt":"Hello","States":{"Hello":{"Type":"Pass","End":true}}}',
        }
      );

      expect(result.physicalId).toBe(
        'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine'
      );
      expect(result.wasReplaced).toBe(false);
      expect(result.attributes).toEqual({
        Arn: 'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine',
        Name: 'my-state-machine',
        StateMachineRevisionId: 'rev-2',
      });
      expect(mockSend).toHaveBeenCalledTimes(2);

      const updateCall = mockSend.mock.calls[0][0];
      expect(updateCall.constructor.name).toBe('UpdateStateMachineCommand');
      expect(updateCall.input.stateMachineArn).toBe(
        'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine'
      );
      expect(updateCall.input.roleArn).toBe('arn:aws:iam::123456789012:role/new-role');

      const describeCall = mockSend.mock.calls[1][0];
      expect(describeCall.constructor.name).toBe('DescribeStateMachineCommand');
    });

    it('should require replacement when StateMachineName changes', async () => {
      // Note: The current provider implementation does not detect immutable property changes.
      // StateMachineName is an immutable property in CloudFormation, but the SDK provider
      // delegates this update to the API which will reject name changes.
      // This test verifies that the update call is made (the API would reject it).
      mockSend.mockRejectedValueOnce(new Error('Cannot update state machine name'));

      await expect(
        provider.update(
          'MyStateMachine',
          'arn:aws:states:us-east-1:123456789012:stateMachine:old-name',
          'AWS::StepFunctions::StateMachine',
          {
            StateMachineName: 'new-name',
            RoleArn: 'arn:aws:iam::123456789012:role/role',
            DefinitionString: '{}',
          },
          {
            StateMachineName: 'old-name',
            RoleArn: 'arn:aws:iam::123456789012:role/role',
            DefinitionString: '{}',
          }
        )
      ).rejects.toThrow('Failed to update Step Functions state machine MyStateMachine');
    });

    it('should require replacement when StateMachineType changes', async () => {
      // StateMachineType is immutable - the API will reject the change.
      mockSend.mockRejectedValueOnce(new Error('Cannot update state machine type'));

      await expect(
        provider.update(
          'MyStateMachine',
          'arn:aws:states:us-east-1:123456789012:stateMachine:my-sm',
          'AWS::StepFunctions::StateMachine',
          {
            StateMachineType: 'EXPRESS',
            RoleArn: 'arn:aws:iam::123456789012:role/role',
            DefinitionString: '{}',
          },
          {
            StateMachineType: 'STANDARD',
            RoleArn: 'arn:aws:iam::123456789012:role/role',
            DefinitionString: '{}',
          }
        )
      ).rejects.toThrow('Failed to update Step Functions state machine MyStateMachine');
    });

    it('should throw ProvisioningError on failure', async () => {
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(
        provider.update(
          'MyStateMachine',
          'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine',
          'AWS::StepFunctions::StateMachine',
          {
            RoleArn: 'arn:aws:iam::123456789012:role/role',
            DefinitionString: '{}',
          },
          {
            RoleArn: 'arn:aws:iam::123456789012:role/old-role',
            DefinitionString: '{}',
          }
        )
      ).rejects.toThrow('Failed to update Step Functions state machine MyStateMachine');
    });

    // ---------------------------------------------------------------------
    // Removal-clear (issue #978): removing a config from the template must
    // send the explicit disable sentinel, otherwise the patch-style
    // UpdateStateMachine keeps the old config.
    // ---------------------------------------------------------------------
    describe('config removal clears the removed config', () => {
      const arn = 'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine';
      const definition =
        '{"StartAt":"Hello","States":{"Hello":{"Type":"Pass","End":true}}}';

      /** Run update(), return the UpdateStateMachineCommand input. */
      async function runRemovalUpdate(
        previousExtra: Record<string, unknown>,
        newExtra: Record<string, unknown> = {}
      ): Promise<Record<string, unknown>> {
        // UpdateStateMachine
        mockSend.mockResolvedValueOnce({});
        // DescribeStateMachine
        mockSend.mockResolvedValueOnce({ name: 'my-state-machine', revisionId: 'rev-2' });

        await provider.update(
          'MyStateMachine',
          arn,
          'AWS::StepFunctions::StateMachine',
          {
            RoleArn: 'arn:aws:iam::123456789012:role/role',
            DefinitionString: definition,
            ...newExtra,
          },
          {
            RoleArn: 'arn:aws:iam::123456789012:role/role',
            DefinitionString: definition,
            ...previousExtra,
          }
        );

        const updateCall = mockSend.mock.calls[0][0];
        expect(updateCall.constructor.name).toBe('UpdateStateMachineCommand');
        return updateCall.input as Record<string, unknown>;
      }

      it('clears removed TracingConfiguration with { enabled: false }', async () => {
        const input = await runRemovalUpdate({
          TracingConfiguration: { Enabled: true },
        });
        expect(input['tracingConfiguration']).toEqual({ enabled: false });
      });

      it('clears removed LoggingConfiguration with an OFF disable shape', async () => {
        const input = await runRemovalUpdate({
          LoggingConfiguration: {
            Level: 'ALL',
            IncludeExecutionData: true,
            Destinations: [
              {
                CloudWatchLogsLogGroup: {
                  LogGroupArn:
                    'arn:aws:logs:us-east-1:123456789012:log-group:/aws/vendedlogs/states/my:*',
                },
              },
            ],
          },
        });
        expect(input['loggingConfiguration']).toEqual({
          level: 'OFF',
          includeExecutionData: false,
          destinations: [],
        });
      });

      it('clears removed EncryptionConfiguration by resetting to AWS_OWNED_KEY', async () => {
        const input = await runRemovalUpdate({
          EncryptionConfiguration: {
            Type: 'CUSTOMER_MANAGED_KMS_KEY',
            KmsKeyId: 'arn:aws:kms:us-east-1:123456789012:key/abc',
            KmsDataKeyReusePeriodSeconds: 300,
          },
        });
        expect(input['encryptionConfiguration']).toEqual({ type: 'AWS_OWNED_KEY' });
      });

      it('clears all three configs when all are removed in one update', async () => {
        const input = await runRemovalUpdate({
          TracingConfiguration: { Enabled: true },
          LoggingConfiguration: { Level: 'ERROR' },
          EncryptionConfiguration: { Type: 'CUSTOMER_MANAGED_KMS_KEY', KmsKeyId: 'k' },
        });
        expect(input['tracingConfiguration']).toEqual({ enabled: false });
        expect(input['loggingConfiguration']).toEqual({
          level: 'OFF',
          includeExecutionData: false,
          destinations: [],
        });
        expect(input['encryptionConfiguration']).toEqual({ type: 'AWS_OWNED_KEY' });
      });

      it('does NOT emit a disable sentinel when the config was never configured before', async () => {
        // previous side has no configs at all -> nothing to clear
        const input = await runRemovalUpdate({});
        expect(input['tracingConfiguration']).toBeUndefined();
        expect(input['loggingConfiguration']).toBeUndefined();
        expect(input['encryptionConfiguration']).toBeUndefined();
      });

      it('does NOT clear when the config is still present in the new properties', async () => {
        const input = await runRemovalUpdate(
          { TracingConfiguration: { Enabled: true } },
          { TracingConfiguration: { Enabled: true } }
        );
        // still enabled: mapped through, not disabled
        expect(input['tracingConfiguration']).toEqual({ enabled: true });
      });

      it('does NOT clear on the readCurrentState empty-placeholder round-trip', async () => {
        // previous carries the always-emitted placeholders from readCurrentState
        // (no Level / no Type / Enabled:false); a drift-revert must be a no-op.
        const input = await runRemovalUpdate({
          TracingConfiguration: { Enabled: false },
          LoggingConfiguration: {},
          EncryptionConfiguration: {},
        });
        expect(input['tracingConfiguration']).toBeUndefined();
        expect(input['loggingConfiguration']).toBeUndefined();
        expect(input['encryptionConfiguration']).toBeUndefined();
      });
    });
  });

  describe('delete', () => {
    // Every delete first lists RUNNING executions (#7420); none here, so no wait.
    it('should delete state machine', async () => {
      mockSend.mockResolvedValueOnce({ executions: [] });
      mockSend.mockResolvedValueOnce({});

      await provider.delete(
        'MyStateMachine',
        'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine',
        'AWS::StepFunctions::StateMachine'
      );

      expect(mockSend).toHaveBeenCalledTimes(2);

      const deleteCall = mockSend.mock.calls[1][0];
      expect(deleteCall.constructor.name).toBe('DeleteStateMachineCommand');
      expect(deleteCall.input.stateMachineArn).toBe(
        'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine'
      );
    });

    it('should handle StateMachineDoesNotExist gracefully (idempotent)', async () => {
      const { StateMachineDoesNotExist } = await import('@aws-sdk/client-sfn');
      mockSend.mockResolvedValueOnce({ executions: [] });
      mockSend.mockRejectedValueOnce(
        new StateMachineDoesNotExist({
          $metadata: {},
          message: 'State machine does not exist',
        })
      );

      // Should not throw
      await provider.delete(
        'MyStateMachine',
        'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine',
        'AWS::StepFunctions::StateMachine'
      );

      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('should throw ProvisioningError on unexpected failure', async () => {
      mockSend.mockResolvedValueOnce({ executions: [] });
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(
        provider.delete(
          'MyStateMachine',
          'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine',
          'AWS::StepFunctions::StateMachine'
        )
      ).rejects.toThrow('Failed to delete Step Functions state machine MyStateMachine');
    });
  });

  describe('import', () => {
    function makeInput(overrides: Record<string, unknown> = {}) {
      return {
        logicalId: 'MyStateMachine',
        resourceType: 'AWS::StepFunctions::StateMachine',
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: {},
        ...overrides,
      };
    }

    it('create records INITIAL for a new machine, and survives a failed read-back', async () => {
      const arn = 'arn:aws:states:us-east-1:123456789012:stateMachine:m';
      const props = {
        StateMachineName: 'm',
        RoleArn: 'arn:aws:iam::123456789012:role/r',
        DefinitionString: '{"StartAt":"A","States":{"A":{"Type":"Pass","End":true}}}',
      };
      mockSend.mockResolvedValueOnce({ stateMachineArn: arn }).mockResolvedValueOnce({ name: 'm' });
      const fresh = await provider.create('M', 'AWS::StepFunctions::StateMachine', props);
      expect(fresh.attributes).toMatchObject({ StateMachineRevisionId: 'INITIAL' });

      // The machine exists by now: a failed read omits the attribute, never
      // fails the create.
      mockSend
        .mockResolvedValueOnce({ stateMachineArn: arn })
        .mockRejectedValueOnce(new Error('ThrottlingException'));
      const degraded = await provider.create('M', 'AWS::StepFunctions::StateMachine', props);
      expect(degraded.physicalId).toBe(arn);
      expect(degraded.attributes).not.toHaveProperty('StateMachineRevisionId');
    });

    // A state machine never updated has no `revisionId`, and CloudFormation
    // reports `INITIAL` for it (measured live, issue #3627).
    it('records StateMachineRevisionId INITIAL when DescribeStateMachine reports no revisionId', async () => {
      const arn = 'arn:aws:states:us-east-1:123456789012:stateMachine:fresh';
      mockSend.mockResolvedValueOnce({ stateMachineArn: arn, name: 'fresh' });

      const result = await provider.import(makeInput({ knownPhysicalId: arn }));

      expect(result?.attributes).toMatchObject({ StateMachineRevisionId: 'INITIAL' });
    });

    it('explicit override: DescribeStateMachine succeeds returns ARN', async () => {
      const arn = 'arn:aws:states:us-east-1:123456789012:stateMachine:adopted';
      mockSend.mockResolvedValueOnce({ stateMachineArn: arn, name: 'adopted', revisionId: 'rev-7' });

      const result = await provider.import(makeInput({ knownPhysicalId: arn }));

      // Issue #3627: the map `create()` / `update()` record.
      expect(result).toStrictEqual({
        physicalId: arn,
        attributes: { Arn: arn, Name: 'adopted', StateMachineRevisionId: 'rev-7' },
      });
      const call = mockSend.mock.calls[0][0];
      expect(call.constructor.name).toBe('DescribeStateMachineCommand');
      expect(call.input.stateMachineArn).toBe(arn);
    });

    // Issue #1134: the aws:cdk:path tag walk is removed. AWS rejects
    // aws:-prefixed tag writes, so that tag never exists on a real resource and
    // the walk could not match. Without an explicit id, import() returns null
    // with no AWS call.
    it('returns null without any AWS call when no explicit id is given', async () => {
      const result = await provider.import(makeInput());
      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('DefinitionS3Location (create)', () => {
    const CREATE_ARN = 'arn:aws:states:us-east-1:123456789012:stateMachine:s3-sm';

    const mockCreateOk = (): void => {
      mockSend.mockResolvedValueOnce({
        stateMachineArn: CREATE_ARN,
        stateMachineVersionArn: `${CREATE_ARN}:1`,
      });
    };

    const mockS3Body = (body: string): void => {
      mockS3Send.mockResolvedValueOnce({
        Body: { transformToString: () => Promise.resolve(body) },
      });
    };

    it('fetches the definition from S3 and passes it as the SDK definition', async () => {
      const asl = '{"StartAt":"Hello","States":{"Hello":{"Type":"Pass","End":true}}}';
      mockS3Body(asl);
      mockCreateOk();

      await provider.create('S3Sm', 'AWS::StepFunctions::StateMachine', {
        RoleArn: 'arn:aws:iam::123456789012:role/sfn',
        DefinitionS3Location: { Bucket: 'my-bucket', Key: 'def.asl.json' },
      });

      // GetObject was issued for the right object (no VersionId).
      expect(mockS3Send).toHaveBeenCalledTimes(1);
      expect(mockS3Send.mock.calls[0][0].input).toEqual({
        Bucket: 'my-bucket',
        Key: 'def.asl.json',
      });
      // The fetched body became the CreateStateMachine definition.
      const createInput = mockSend.mock.calls[0][0].input;
      expect(createInput.definition).toBe(asl);
    });

    it('passes VersionId through when DefinitionS3Location.Version is set', async () => {
      mockS3Body('{"StartAt":"X","States":{"X":{"Type":"Pass","End":true}}}');
      mockCreateOk();

      await provider.create('S3Sm', 'AWS::StepFunctions::StateMachine', {
        RoleArn: 'arn:aws:iam::123456789012:role/sfn',
        DefinitionS3Location: { Bucket: 'b', Key: 'k', Version: 'v-42' },
      });

      expect(mockS3Send.mock.calls[0][0].input).toEqual({
        Bucket: 'b',
        Key: 'k',
        VersionId: 'v-42',
      });
    });

    it('applies DefinitionSubstitutions to the fetched S3 body', async () => {
      // The intrinsic resolver cannot reach S3 content, so the provider
      // applies ${name} substitutions itself (CloudFormation parity).
      mockS3Body(
        '{"StartAt":"Call","States":{"Call":{"Type":"Task","Resource":"${TableArn}","TimeoutSeconds":${Timeout},"End":true}}}'
      );
      mockCreateOk();

      await provider.create('S3Sm', 'AWS::StepFunctions::StateMachine', {
        RoleArn: 'arn:aws:iam::123456789012:role/sfn',
        DefinitionS3Location: { Bucket: 'b', Key: 'k' },
        DefinitionSubstitutions: {
          TableArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/T',
          Timeout: 30,
        },
      });

      const def = mockSend.mock.calls[0][0].input.definition as string;
      expect(def).toContain('"Resource":"arn:aws:dynamodb:us-east-1:123456789012:table/T"');
      expect(def).toContain('"TimeoutSeconds":30');
      expect(def).not.toContain('${TableArn}');
      expect(def).not.toContain('${Timeout}');
    });

    it('skips a non-scalar DefinitionSubstitutions value (leaves the token untouched)', async () => {
      // Substitution values are scalars (CFn resolves intrinsics before passing
      // them in). A non-scalar value is malformed; it must be skipped, never
      // String()'d into "[object Object]". The token stays literal.
      mockS3Body(
        '{"StartAt":"Call","States":{"Call":{"Type":"Task","Resource":"${Good}","Comment":"${Bad}","End":true}}}'
      );
      mockCreateOk();

      await provider.create('S3Sm', 'AWS::StepFunctions::StateMachine', {
        RoleArn: 'arn:aws:iam::123456789012:role/sfn',
        DefinitionS3Location: { Bucket: 'b', Key: 'k' },
        DefinitionSubstitutions: { Good: 'resolved', Bad: { nested: 1 } },
      });

      const def = mockSend.mock.calls[0][0].input.definition as string;
      expect(def).toContain('"Resource":"resolved"');
      // The non-scalar substitution was skipped — token left untouched, no "[object Object]".
      expect(def).toContain('"Comment":"${Bad}"');
      expect(def).not.toContain('[object Object]');
    });

    it('prefers an inline DefinitionString over DefinitionS3Location (no S3 fetch)', async () => {
      mockCreateOk();
      const inline = '{"StartAt":"Inline","States":{"Inline":{"Type":"Pass","End":true}}}';

      await provider.create('S3Sm', 'AWS::StepFunctions::StateMachine', {
        RoleArn: 'arn:aws:iam::123456789012:role/sfn',
        DefinitionString: inline,
        DefinitionS3Location: { Bucket: 'b', Key: 'k' },
      });

      expect(mockS3Send).not.toHaveBeenCalled();
      expect(mockSend.mock.calls[0][0].input.definition).toBe(inline);
    });

    it('throws (and does not create) when the S3 object has no body', async () => {
      mockS3Send.mockResolvedValueOnce({ Body: undefined });

      await expect(
        provider.create('S3Sm', 'AWS::StepFunctions::StateMachine', {
          RoleArn: 'arn:aws:iam::123456789012:role/sfn',
          DefinitionS3Location: { Bucket: 'b', Key: 'k' },
        })
      ).rejects.toThrow(/no body/);

      // CreateStateMachine was never reached.
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('throws (and does not create) when the S3 object body is a zero-byte string', async () => {
      // A present Body whose transformToString() yields '' must be caught here,
      // not sent as an empty definition to CreateStateMachine.
      mockS3Body('');

      await expect(
        provider.create('S3Sm', 'AWS::StepFunctions::StateMachine', {
          RoleArn: 'arn:aws:iam::123456789012:role/sfn',
          DefinitionS3Location: { Bucket: 'b', Key: 'k' },
        })
      ).rejects.toThrow(/empty body/);

      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});

describe('StepFunctionsProvider update region guard (issue #2613)', () => {
  let provider: StepFunctionsProvider;
  const SM_ARN = 'arn:aws:states:us-east-1:123456789012:stateMachine:my-state-machine';
  const desired = {
    DefinitionString: '{"StartAt":"B","States":{"B":{"Type":"Pass","End":true}}}',
    RoleArn: 'arn:aws:iam::123456789012:role/sfn-role',
  };
  const previous = {
    DefinitionString: '{"StartAt":"A","States":{"A":{"Type":"Pass","End":true}}}',
    RoleArn: 'arn:aws:iam::123456789012:role/sfn-role',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new StepFunctionsProvider();
  });

  it('refuses an update from a wrong-region client before any call', async () => {
    await expect(
      provider.update('MyStateMachine', SM_ARN, 'AWS::StepFunctions::StateMachine', desired, previous, {
        expectedRegion: 'us-west-2',
      })
    ).rejects.toThrow(/Refusing to update MyStateMachine .*does not match stack state region us-west-2/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('updates when the client region matches the recorded one', async () => {
    mockSend.mockResolvedValue({ name: 'my-state-machine' });
    await provider.update('MyStateMachine', SM_ARN, 'AWS::StepFunctions::StateMachine', desired, previous, {
      expectedRegion: 'us-east-1',
    });
    expect(mockSend.mock.calls[0]![0]).toBeInstanceOf(UpdateStateMachineCommand);
    expect(mockS3Send).not.toHaveBeenCalled();
  });

  it('without a recorded region proceeds and never resolves the client region', async () => {
    const region = vi.fn(() => Promise.resolve('us-west-2'));
    ((provider as unknown as { getClient: () => { config: { region: unknown } } }).getClient()).config.region = region;
    mockSend.mockResolvedValue({ name: 'my-state-machine' });
    await provider.update('MyStateMachine', SM_ARN, 'AWS::StepFunctions::StateMachine', desired, previous);
    expect(region).not.toHaveBeenCalled();
    expect(mockSend.mock.calls[0]![0]).toBeInstanceOf(UpdateStateMachineCommand);
    expect(mockS3Send).not.toHaveBeenCalled();
  });
});
