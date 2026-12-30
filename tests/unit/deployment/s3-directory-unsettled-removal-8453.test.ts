/**
 * go-to-k/cdkd#8453, the `AWS::S3Express::DirectoryBucket` sibling: its
 * update sends a Delete for each removed configuration it held, so a removed
 * name settles only once the REAL reader shows it gone. Every key the reader
 * reports is classified.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  unsettledAfterUpdate,
  withUnprovenUnsettled,
} from '../../../src/deployment/unsettled-convergence.js';
import { unsettledContextOf } from '../../../src/state/unsettled-properties.js';
import type { ResourceState } from '../../../src/types/state.js';
import { S3DirectoryBucketProvider } from '../../../src/provisioning/providers/s3-directory-bucket-provider.js';
import { DIRECTORY_BUCKET_REMOVAL_VERDICTS } from '../../../src/provisioning/providers/s3-directory-bucket/unsettled-verdict.js';
import { AwsClients, setAwsClients } from '../../../src/utils/aws-clients.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

setAwsClients(new AwsClients({ region: 'us-east-1' }));

type Bag = Record<string, unknown>;
const TYPE = 'AWS::S3Express::DirectoryBucket';

const HELD: Readonly<Record<string, Bag>> = {
  GetBucketEncryptionCommand: {
    ServerSideEncryptionConfiguration: {
      Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: 'k' }, BucketKeyEnabled: true }],
    },
  },
  GetBucketLifecycleConfigurationCommand: {
    Rules: [{ ID: 'r', Status: 'Enabled', Filter: { Prefix: 'p/' }, Expiration: { Days: 3 } }],
  },
  ListBucketMetricsConfigurationsCommand: { MetricsConfigurationList: [{ Id: 'm' }] },
  ListBucketInventoryConfigurationsCommand: {
    InventoryConfigurationList: [
      {
        Id: 'v',
        IsEnabled: true,
        IncludedObjectVersions: 'Current',
        Schedule: { Frequency: 'Daily' },
        Destination: { S3BucketDestination: { Bucket: 'arn:aws:s3:::d', Format: 'CSV' } },
      },
    ],
  },
};
const UNSET_ERRORS: Readonly<Record<string, string>> = {
  GetBucketLifecycleConfigurationCommand: 'NoSuchLifecycleConfiguration',
};
const UNSET: Readonly<Record<string, Bag>> = {
  // S3 Express reports SSE-S3 after `DeleteBucketEncryption`; a bucket key is not judged.
  GetBucketEncryptionCommand: {
    ServerSideEncryptionConfiguration: {
      Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' }, BucketKeyEnabled: true }],
    },
  },
};

function provider(held: boolean): S3DirectoryBucketProvider {
  const p = new S3DirectoryBucketProvider();
  const send = async (command: { constructor: { name: string } }): Promise<unknown> => {
    const name = command.constructor.name;
    if (held) return structuredClone(HELD[name] ?? {});
    const error = UNSET_ERRORS[name];
    if (error !== undefined) throw Object.assign(new Error(error), { name: error });
    return structuredClone(UNSET[name] ?? {});
  };
  (p as unknown as { s3Client: unknown }).s3Client = { send, config: { region: async () => 'us-east-1' } };
  return p;
}

async function read(held: boolean): Promise<Bag> {
  const p = provider(held);
  return {
    BucketEncryption: await p.readEncryption('b--x-s3'),
    LifecycleConfiguration: await p.readLifecycle('b--x-s3'),
    MetricsConfigurations: await p.readMetrics('b--x-s3'),
    InventoryConfigurations: await p.readInventory('b--x-s3'),
  };
}

describe('AWS::S3Express::DirectoryBucket removal verdicts', () => {
  it('classifies every key the reader reports', () => {
    const keys = [...new S3DirectoryBucketProvider().getDriftReadbackKeys(TYPE)].sort();
    expect(keys.length).toBeGreaterThanOrEqual(7);
    expect([...DIRECTORY_BUCKET_REMOVAL_VERDICTS.keys()].sort()).toEqual(keys);
  });

  it("settles on the reader's unset answer and not on a held one", async () => {
    const p = new S3DirectoryBucketProvider();
    const held = await read(true);
    const unset = await read(false);
    let judged = 0;
    for (const [key, verdict] of DIRECTORY_BUCKET_REMOVAL_VERDICTS) {
      if (verdict === 'sends-nothing') {
        expect(p.unsettledValueSettled(TYPE, key, {}, 'anything'), key).toBeUndefined();
        continue;
      }
      judged++;
      expect(p.unsettledValueSettled(TYPE, key, {}, unset[key]), `${key} unset`).toBe(true);
      expect(p.unsettledValueSettled(TYPE, key, {}, held[key]), `${key} held`).toBe(false);
    }
    expect(judged).toBe(4);
  });

  it('the shared proof keeps a removed lifecycle the read still holds', async () => {
    const held = await read(true);
    const proof = (live: Bag): Promise<string[]> =>
      unsettledAfterUpdate({
        provider: Object.assign(Object.create(new S3DirectoryBucketProvider()) as ResourceProvider, {
          readUnsettled: async () => live,
        }),
        logicalId: 'B',
        physicalId: 'b--x-s3',
        resourceType: TYPE,
        recordedProperties: {},
        names: new Set(['LifecycleConfiguration']),
        desired: {},
      });
    await expect(proof({ LifecycleConfiguration: held['LifecycleConfiguration'] })).resolves.toEqual([
      'LifecycleConfiguration',
    ]);
    await expect(proof({ LifecycleConfiguration: { Rules: [] } })).resolves.toEqual([]);
  });

  it('an unclassified removed name stays unsettled', () => {
    expect(new S3DirectoryBucketProvider().unsettledValueSettled(TYPE, 'SomeNewKey', {}, { X: 1 })).toBe(
      false
    );
  });

  it('a removed metrics configuration whose first read lags stays unsettled across the next deploy', async () => {
    const live = provider(true);
    (live as unknown as { readTags: () => Promise<unknown[]> }).readTags = async () => [];
    const names = new Set(['MetricsConfigurations']);
    const previous = { BucketName: 'b--x-s3', MetricsConfigurations: [{ Id: 'm' }] };
    // Deploy N: the template removed the metrics; the update deleted `m`,
    // the read still shows it. The rebuilt record declares no metrics.
    const rebuilt = { physicalId: 'b--x-s3', resourceType: TYPE, properties: { BucketName: 'b--x-s3' } } as ResourceState;
    const recordN = await withUnprovenUnsettled(
      rebuilt,
      {
        provider: live,
        logicalId: 'B',
        physicalId: 'b--x-s3',
        resourceType: TYPE,
        recordedProperties: previous,
        names,
        desired: { BucketName: 'b--x-s3' },
      },
      () => {}
    );
    expect(recordN.unsettledProperties).toEqual(['MetricsConfigurations']);
    expect(recordN.unsettledItems).toEqual({
      MetricsConfigurations: ['m'],
      'MetricsConfigurations.dropped': ['/'],
    });
    // Deploy N+1: the record no longer declares `m`; its attempted items still
    // name it, so the convergence read keeps it and the proof keeps the name.
    const { unsettledItems } = unsettledContextOf(recordN);
    const read = await live.readUnsettled(
      'b--x-s3',
      'B',
      TYPE,
      names,
      recordN.properties,
      { BucketName: 'b--x-s3' },
      unsettledItems
    );
    expect(read).toEqual({ MetricsConfigurations: [{ Id: 'm' }] });
    await expect(
      unsettledAfterUpdate({
        provider: live,
        logicalId: 'B',
        physicalId: 'b--x-s3',
        resourceType: TYPE,
        recordedProperties: recordN.properties ?? {},
        names,
        desired: { BucketName: 'b--x-s3' },
        attemptedItems: unsettledItems,
      })
    ).resolves.toEqual(['MetricsConfigurations']);
    // Without the attempted items the record names nothing, and the read hides `m`.
    await expect(
      live.readUnsettled('b--x-s3', 'B', TYPE, names, recordN.properties, { BucketName: 'b--x-s3' })
    ).resolves.toEqual({ MetricsConfigurations: [] });
  });
});
