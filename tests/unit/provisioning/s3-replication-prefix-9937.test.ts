import { expect, it, vi } from 'vite-plus/test';
import {
  GetBucketLocationCommand,
  GetBucketReplicationCommand,
  NoSuchBucket,
  PutBucketReplicationCommand,
} from '@aws-sdk/client-s3';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';

const send = vi.fn(async (command: unknown): Promise<unknown> => {
  if (command instanceof GetBucketLocationCommand) {
    throw new NoSuchBucket({ message: 'absent', $metadata: { httpStatusCode: 404 } });
  }
  return {};
});
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ s3: { send, config: { region: async () => 'us-east-1' } } }),
}));

const type = 'AWS::S3::Bucket';
const BucketName = 'versioned-source';
const Role = 'arn:aws:iam::1:role/repl';
const Destination = { Bucket: 'arn:aws:s3:::replica' };
const tag = { Key: 'type', Value: 'p' };
const modern = { Priority: 12, DeleteMarkerReplication: { Status: 'Disabled' } };
const scopes = [
  { sent: {}, wire: { Prefix: '' } },
  { sent: { Prefix: '' }, wire: { Prefix: '' } },
  { sent: { Prefix: 'client/' }, wire: { Prefix: 'client/' } },
  { sent: { Filter: {} }, wire: { Filter: {} } },
  { sent: { Filter: { Prefix: '' } }, wire: { Filter: { Prefix: '' } } },
  { sent: { Filter: { Prefix: 'client/' } }, wire: { Filter: { Prefix: 'client/' } } },
  { sent: { Filter: { TagFilter: tag } }, wire: { Filter: { Tag: tag } } },
  {
    sent: { Filter: { And: { Prefix: 'client/', TagFilters: [tag] } } },
    wire: { Filter: { And: { Prefix: 'client/', Tags: [tag] } } },
  },
];

it.each([{ Filter: null }, { Prefix: null }])('does not widen an explicit null selector to all keys: %j', async (selector) => {
  const provider = new S3BucketProvider();
  await provider.create('Source', type, {
    BucketName,
    ReplicationConfiguration: { Role, Rules: [{ Status: 'Enabled', Destination, ...selector }] },
  });
  const put = send.mock.calls.map(([cmd]) => cmd).find((cmd) => cmd instanceof PutBucketReplicationCommand);
  expect(put).toBeDefined();
  expect(put!.input.ReplicationConfiguration!.Rules![0]!.Prefix).not.toBe('');
});

for (const op of ['create', 'update']) {
  for (const Status of ['Enabled', 'Disabled']) {
    for (const Id of [undefined, 'test-rule']) {
      it.each(scopes)(`${op} ${Status} Id=${Id} with $sent`, async ({ sent, wire }) => {
        const provider = new S3BucketProvider();
        const common = { Status, Destination };
        const rule = { ...common, ...(Id && { Id }), ...('Filter' in sent && modern), ...sent };
        const props = { BucketName, ReplicationConfiguration: { Role, Rules: [rule] } };
        const result = op === 'create'
          ? await provider.create('Source', type, props)
          : await provider.update('Source', BucketName, type, props, {
              BucketName,
              ReplicationConfiguration: { Role, Rules: [{ ...common, ...(Id && { Id }), Prefix: 'archive/' }] },
            });
        const calls = send.mock.calls.map(([cmd]) => cmd);
        expect(calls.some((cmd) => cmd instanceof GetBucketReplicationCommand)).toBe(false);
        const puts = calls.filter((cmd) => cmd instanceof PutBucketReplicationCommand);
        expect(puts).toHaveLength(1);
        const expected = { ...common, ...('Filter' in wire && modern), ...wire };
        const actual = puts[0]!.input.ReplicationConfiguration!.Rules![0]!;
        expect(actual).toEqual({ ...expected, ID: Id });
        expect(actual).not.toHaveProperty('Filter' in wire ? 'Prefix' : 'Filter');

        send.mockResolvedValueOnce({
          ReplicationConfiguration: { Role, Rules: [{ ...expected, ID: Id ?? 'generated' }] },
        });
        const live = { ReplicationConfiguration: await provider.readReplication(BucketName) };
        const recorded = result.effectiveProperties ?? props;
        const baseline = { ReplicationConfiguration: recorded['ReplicationConfiguration'] };
        expect(calculateResourceDrift(baseline, live, { resourceType: type, declaredProperties: props })).toEqual([]);
      });
    }
  }
}
