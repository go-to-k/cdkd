import { describe, it, expect } from 'vite-plus/test';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import {
  sentDesiredOf,
  sentValueComparator,
  sentValueUnheld,
} from '../../../src/deployment/unsettled-convergence.js';

/**
 * go-to-k/cdkd#9512: after a TableV2 update the read never showed the `Replicas` cdkd sent (it
 * adds AWS defaults to each replica and omits the bare per-replica index entry), so every update
 * marked `Replicas` unshown: `drift --revert` refused it and a later deploy re-sent it forever.
 * The record below is the one bug-hunt run r00352997 left after a tag-change deploy.
 */
const TYPE = 'AWS::DynamoDB::GlobalTable';

function record(): { properties: Record<string, unknown>; read: Record<string, unknown> } {
  return {
    properties: {
      AttributeDefinitions: [
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'g', AttributeType: 'S' },
      ],
      BillingMode: 'PAY_PER_REQUEST',
      GlobalSecondaryIndexes: [
        {
          IndexName: 'byG',
          KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
      KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      Replicas: [
        {
          DeletionProtectionEnabled: false,
          GlobalSecondaryIndexes: [{ IndexName: 'byG' }],
          PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
          Region: 'us-east-1',
          Tags: [{ Key: 'purpose', Value: 'two' }],
        },
      ],
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
    },
    read: {
      GlobalSecondaryIndexes: [
        {
          IndexName: 'byG',
          KeySchema: [{ AttributeName: 'g', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
      Replicas: [
        {
          Region: 'us-east-1',
          TableClass: 'STANDARD',
          ContributorInsightsSpecification: { Enabled: false },
          PointInTimeRecoverySpecification: {
            PointInTimeRecoveryEnabled: true,
            RecoveryPeriodInDays: 35,
          },
          DeletionProtectionEnabled: false,
          Tags: [{ Key: 'purpose', Value: 'two' }],
        },
      ],
    },
  };
}

async function unheld(properties: Record<string, unknown>, read: Record<string, unknown>) {
  const provider = new DynamoDBGlobalTableProvider();
  const cmp = await sentValueComparator(provider, TYPE, 'table', properties);
  return sentValueUnheld(cmp, 'Replicas', properties, sentDesiredOf(cmp, properties), read);
}

type Replica = Record<string, unknown>;
const replicaOf = (bag: Record<string, unknown>): Replica => (bag['Replicas'] as Replica[])[0]!;

describe('GlobalTable Replicas shown after an update (#9512)', () => {
  it('reads the record of a TableV2 without deletionProtection as shown (integ fixture, measured)', async () => {
    const { properties, read } = record();
    delete replicaOf(properties)['DeletionProtectionEnabled'];
    expect(await unheld(properties, read)).toBe(false);
    replicaOf(read)['DeletionProtectionEnabled'] = true;
    expect(await unheld(properties, read)).toBe(true);
  });

  it('reads the measured record as shown', async () => {
    const { properties, read } = record();
    expect(await unheld(properties, read)).toBe(false);
  });

  it.each<[string, (read: Record<string, unknown>) => void]>([
    ['a sent member AWS holds differently', (r) => (replicaOf(r)['DeletionProtectionEnabled'] = true)],
    ['a sent tag AWS lacks', (r) => (replicaOf(r)['Tags'] = [])],
    ['a tag AWS holds that cdkd did not send', (r) => (replicaOf(r)['Tags'] = [{ Key: 'purpose', Value: 'two' }, { Key: 'x', Value: 'y' }])],
    ['a replica Region AWS holds that cdkd did not send', (r) => (r['Replicas'] as Replica[]).push({ Region: 'us-west-2' })],
    ['no replica in the sent Region', (r) => (replicaOf(r)['Region'] = 'us-west-2')],
    ['an unsent member AWS holds at a non-default value', (r) => (replicaOf(r)['TableClass'] = 'STANDARD_INFREQUENT_ACCESS')],
    ['an unsent nested member AWS holds at a non-default value', (r) => ((replicaOf(r)['PointInTimeRecoverySpecification'] as Replica)['RecoveryPeriodInDays'] = 7)],
    ['a per-replica index entry AWS holds that cdkd did not send', (r) => (replicaOf(r)['GlobalSecondaryIndexes'] = [{ IndexName: 'other', ReadOnDemandThroughputSettings: { MaxReadRequestUnits: 5 } }])],
  ])('keeps Replicas unshown for %s', async (_label, mutate) => {
    const { properties, read } = record();
    mutate(read);
    expect(await unheld(properties, read)).toBe(true);
  });

  it('keeps a removed member unshown while AWS still holds it', async () => {
    const { properties, read } = record();
    delete replicaOf(properties)['DeletionProtectionEnabled'];
    replicaOf(read)['DeletionProtectionEnabled'] = true;
    expect(await unheld(properties, read)).toBe(true);
  });

  it('keeps Replicas unshown when the read adds a member at a non-default value', async () => {
    const { properties, read } = record();
    replicaOf(read)['SSESpecification'] = { KMSMasterKeyId: 'arn:aws:kms:us-east-1:111111111111:key/x' };
    expect(await unheld(properties, read)).toBe(true);
  });

  it('leaves any other type, and a bag without Replicas, as it is', () => {
    const provider = new DynamoDBGlobalTableProvider();
    const { properties } = record();
    expect(provider.canonicalizeUnsettledProperties('AWS::DynamoDB::Table', properties)).toBe(properties);
    const bag = { GlobalSecondaryIndexes: properties['GlobalSecondaryIndexes'] };
    expect(provider.canonicalizeUnsettledProperties(TYPE, bag)).toBe(bag);
  });
});
