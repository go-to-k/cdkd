/**
 * go-to-k/cdkd#8661: every lookup a drift canonicalizer makes is skipped
 * inside `withoutDriftLookups`, so a writer comparing a fresh read with its
 * record (`deployment/expected-baseline.ts`) adds no AWS call. Each site has
 * a positive control (outside the scope the lookup runs) and the barred case.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

import { KMSClient } from '@aws-sdk/client-kms';
import { completeLegacyReadbackBaseline } from '../../../src/provisioning/providers/lambda-function/legacy-baseline.js';
import { withoutDriftLookups } from '../../../src/provisioning/drift-lookup-scope.js';
import { projectInstanceEbsRead } from '../../../src/provisioning/providers/ec2/instance-drift-ebs.js';
import { withDeclaredReplicationKey } from '../../../src/provisioning/providers/rds/replication-kms-key.js';
import { canonicalizeDriftPair as globalTablePair } from '../../../src/provisioning/providers/dynamodb-globaltable/drift.js';
import { canonicalizeDriftPair as appsyncPair } from '../../../src/provisioning/providers/appsync/read-state.js';

describe('withoutDriftLookups bars every canonicalizer lookup (#8661)', () => {
  it('EC2 instance EBS projection: no client is asked for', async () => {
    const run = async () => {
      const ec2 = vi.fn(() => {
        throw new Error('control: a lookup was attempted');
      });
      await projectInstanceEbsRead(
        { ec2, debug: () => {} },
        [{ DeviceName: '/dev/xvda', Ebs: {} }],
        [{ DeviceName: '/dev/xvda', Ebs: { VolumeSize: 8, VolumeType: 'gp3', DeleteOnTermination: true } }],
        [{ DeviceName: '/dev/xvda', Ebs: {} }],
        'ami-0123456789abcdef0',
        false
      );
      return ec2.mock.calls.length;
    };
    expect(await run(), 'control: the projection looks the AMI up').toBeGreaterThan(0);
    expect(await withoutDriftLookups(run)).toBe(0);
  });

  it('RDS backup replication key alias: no kms:DescribeKey', async () => {
    const warn = vi.fn();
    const baseline = { AutomaticBackupReplicationKmsKeyId: 'alias/backup' };
    const aws = {
      AutomaticBackupReplicationKmsKeyId:
        'arn:aws:kms:us-west-2:123456789012:key/11111111-2222-3333-4444-555555555555',
      AutomaticBackupReplicationRegion: 'us-west-2',
    };
    const out = await withoutDriftLookups(() =>
      withDeclaredReplicationKey.call({ logger: { warn } } as never, baseline, aws)
    );
    // A lookup outside the scope would reach the network fence and warn.
    expect(out).toBe(aws);
    expect(warn).not.toHaveBeenCalled();
  });

  it('DynamoDB global table replica key: no key-manager lookup', async () => {
    const run = async () => {
      const kmsKeyManager = vi.fn(async () => 'AWS');
      const self = {
        dynamoDBClient: { config: { region: async () => 'us-east-1' } },
        kmsKeyManager,
      };
      await globalTablePair.call(
        self as never,
        'AWS::DynamoDB::GlobalTable',
        { SSESpecification: { SSEEnabled: true, SSEType: 'KMS' }, Replicas: [{ Region: 'us-east-1' }] },
        {
          SSESpecification: { SSEEnabled: true, SSEType: 'KMS' },
          Replicas: [
            {
              Region: 'us-east-1',
              SSESpecification: {
                KMSMasterKeyId: 'arn:aws:kms:us-east-1:123456789012:key/aws-managed',
              },
            },
          ],
        }
      );
      return kmsKeyManager.mock.calls.length;
    };
    expect(await run(), 'control: the key manager is looked up').toBeGreaterThan(0);
    expect(await withoutDriftLookups(run)).toBe(0);
  });

  it('AppSync schema from S3: no object fetch', async () => {
    const run = async () => {
      const fetchS3LocationBody = vi.fn(async () => 'type Query { a: String }');
      const self = {
        fetchS3LocationBody,
        canonicalizeSdl: async (body: string) => body,
        logger: { debug: () => {} },
      };
      await appsyncPair.call(
        self as never,
        'AWS::AppSync::GraphQLSchema',
        { Definition: 'type Query { a: String }' },
        { Definition: 'type Query {a: String}' },
        { DefinitionS3Location: 's3://bucket/schema.graphql' }
      );
      return fetchS3LocationBody.mock.calls.length;
    };
    expect(await run(), 'control: the declared object is fetched').toBeGreaterThan(0);
    expect(await withoutDriftLookups(run)).toBe(0);
  });

  it('Lambda DurableConfig key alias: no kms:DescribeKey', async () => {
    const run = async () => {
      const send = vi.spyOn(KMSClient.prototype, 'send').mockResolvedValue({} as never);
      const DurableConfig = { KMSKeyArn: 'arn:aws:kms:us-east-1:123456789012:alias/a' };
      await completeLegacyReadbackBaseline.call(
        {},
        'AWS::Lambda::Function',
        { DurableConfig: {} },
        { DurableConfig: { KMSKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/k' } },
        { DurableConfig }
      );
      const calls = send.mock.calls.length;
      send.mockRestore();
      return calls;
    };
    expect(await run(), 'control: the alias is looked up').toBe(1);
    expect(await withoutDriftLookups(run)).toBe(0);
  });
});
