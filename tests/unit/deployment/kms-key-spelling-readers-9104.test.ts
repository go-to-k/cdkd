import { describe, it, expect, vi } from 'vite-plus/test';

// go-to-k/cdkd#9104, the engine's and drift's own comparisons of a sent value with a Cloud Control
// read: each must take a KMS key ARN and the bare id AWS reads back for one key.

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: vi.fn(), config: { region: () => Promise.resolve('eu-west-1') } },
    cloudFormation: { send: vi.fn() },
  }),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';
import { unappliedMarkKeys, unappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import { heldRemovedKeys } from '../../../src/deployment/deploy-engine/observed-capture-held-removals.js';
import { withUnsettledRecordChanges } from '../../../src/cli/commands/drift/unsettled-changes.js';
import type { ResourceState } from '../../../src/types/state.js';

const LAKE = 'AWS::SecurityLake::DataLake';
const OWNER = 'arn:aws:securitylake:eu-west-1:123456789012:data-lake/default';
const NAME = 'EncryptionConfiguration';
const A = '4d70a5ae-0f3a-4d58-9f0c-1a2b3c4d5e6f';
const B = '9b1c2d3e-1111-4222-8333-444455556666';
const MRK = 'mrk-0123456789abcdef0123456789abcdef';
const arn = (id: string, region = 'eu-west-1', account = '123456789012', partition = 'aws') =>
  `arn:${partition}:kms:${region}:${account}:key/${id}`;
const lake = (key: string) => ({ [NAME]: { KmsKeyId: key } });
const record = (properties: object, observed: object, extra: Partial<ResourceState> = {}): ResourceState =>
  ({
    physicalId: OWNER,
    resourceType: LAKE,
    provisionedBy: 'cc-api',
    properties,
    observedProperties: observed,
    attributes: {},
    dependencies: [],
    ...extra,
  }) as ResourceState;

function provider(live?: object): CloudControlProvider {
  const cc = new CloudControlProvider();
  if (live !== undefined) vi.spyOn(cc, 'readCurrentState').mockResolvedValue(live as never);
  return cc;
}

// The template's key, what AWS reads back, and whether that is the same key.
const PAIRS: Array<[string, string, string, boolean]> = [
  ['the ARN of the key', arn(A), A, true],
  ['the id of a key read as its ARN, never measured', A, arn(A), false],
  ['the key id of another account', arn(A, 'eu-west-1', '210987654321'), A, false],
  ['the key id of another Region', arn(A, 'us-east-1'), A, false],
  ['a multi-Region key of this Region', arn(MRK), MRK, true],
  ['a replica of another Region', arn(MRK, 'us-east-1'), MRK, false],
  ['another key', arn(B), A, false],
  ['an alias', 'alias/lake', A, false],
];

describe.each(PAIRS)('%s against the read (go-to-k/cdkd#9104)', (_label, declared, read, same) => {
  const marked = record(lake(declared), lake(read), { unsettledProperties: [NAME] });

  it('the re-check after an update', async () => {
    const kept = await unsettledAfterUpdate({
      provider: provider(lake(read)),
      logicalId: 'Lake',
      physicalId: OWNER,
      resourceType: LAKE,
      recordedProperties: lake(declared),
      names: new Set([NAME]),
      desired: lake(declared),
    });
    expect(kept).toEqual(same ? [] : [NAME]);
  });

  it('the mark after the own-write read', async () => {
    const named = await unappliedSentKeys({
      provider: provider(),
      prior: record(lake(read), lake(read)),
      record: record(lake(declared), lake(read)),
      readback: lake(read),
    });
    expect(named).toEqual(same ? [] : [NAME]);
  });

  it('the warning for a removal AWS keeps', async () => {
    const held = await heldRemovedKeys({
      provider: provider(),
      prior: record(lake(declared), lake(read)),
      record: record({}, lake(read), { ccRemovalShownKeys: [NAME] }),
      readback: lake(read),
    });
    expect(held).toEqual(same ? [NAME] : []);
  });

  it('cdkd drift on an unsettled record', async () => {
    const changes = await withUnsettledRecordChanges({
      resource: marked,
      provider: provider(),
      aws: lake(read),
      changes: [],
    });
    expect(changes.map((change) => change.path)).toEqual(same ? [] : [NAME]);
  });

  it('cdkd drift --revert on an unsettled record', async () => {
    expect(await unappliedMarkKeys(marked, provider())).toEqual(same ? [] : [NAME]);
  });
});

// The read right after the update still shows the old key: the baseline takes the new one as AWS
// will spell it, or drift reports the deploy itself once AWS shows it.
it('the baseline of a key AWS applies later holds the id', async () => {
  const seeded = async (read: string) =>
    (
      await baselineHoldingExpected({
        logicalId: 'Lake',
        record: record(lake(arn(B)), lake(read)),
        read: lake(read),
        provider: provider(),
        against: 'template',
        keys: new Set([NAME]),
      })
    ).baseline;
  expect(await seeded(A)).toEqual(lake(B));
  expect(await seeded(B)).toEqual(lake(B));
  expect(await seeded(arn(A))).toEqual(lake(arn(B)));
});

// A record an older cdkd wrote can hold the ARN as its earlier baseline.
it.each([A, arn(A)])('a revert AWS did not take stays drift when the earlier baseline holds %s', async (proof) => {
  const { baseline } = await baselineHoldingExpected({
    logicalId: 'Lake',
    record: record(lake(arn(A)), lake(proof)),
    read: lake(B),
    proof: lake(proof),
    provider: provider(),
    against: 'template',
    keys: new Set([NAME]),
  });
  expect(baseline).toEqual(lake(A));
});

const BUCKET = 'AWS::S3::Bucket';
const bucket = (key: string) => ({
  BucketEncryption: {
    ServerSideEncryptionConfiguration: [
      { ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: key } },
    ],
  },
});

// S3 stores the spelling it was given, so each of these is a setting to report.
describe.each([
  ['a full ARN over the bare id', arn(A), A],
  ['the bare id over a full ARN', A, arn(A)],
  ['another account', arn(A, 'eu-west-1', '210987654321'), arn(A)],
  ['another Region', arn(A, 'us-east-1'), arn(A)],
  ['another partition', arn(A, 'eu-west-1', '123456789012', 'aws-cn'), arn(A)],
  ['another key', arn(B), arn(A)],
  ['an alias', 'alias/lake', A],
])('an S3 bucket key: %s (go-to-k/cdkd#9104)', (_label, declared, read) => {
  const marked = {
    ...record(bucket(declared), bucket(read), { unsettledProperties: ['BucketEncryption'] }),
    physicalId: 'bucket',
    resourceType: BUCKET,
  };

  it('is reported by drift, by the revert check and by the re-check after an update', async () => {
    const changes = await withUnsettledRecordChanges({
      resource: marked,
      provider: provider(),
      aws: bucket(read),
      changes: [],
    });
    expect(changes.map((change) => change.path)).toEqual(['BucketEncryption']);
    expect(await unappliedMarkKeys(marked, provider())).toEqual(['BucketEncryption']);
    const kept = await unsettledAfterUpdate({
      provider: provider(bucket(read)),
      logicalId: 'Bucket',
      physicalId: 'bucket',
      resourceType: BUCKET,
      recordedProperties: bucket(declared),
      names: new Set(['BucketEncryption']),
      desired: bucket(declared),
    });
    expect(kept).toEqual(['BucketEncryption']);
  });
});
