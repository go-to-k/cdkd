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

for (const op of ['create', 'update', 'replay-create', 'replay-update']) {
  for (const Status of ['Enabled', 'Disabled']) {
    for (const Id of [undefined, 'test-rule']) {
      it.each(scopes)(`${op} ${Status} Id=${Id} with $sent`, async ({ sent, wire }) => {
        const provider = new S3BucketProvider();
        const common = { Status, Destination };
        const rule = { ...common, ...(Id && { Id }), ...('Filter' in sent && modern), ...sent };
        const props = { BucketName, ReplicationConfiguration: { Role, Rules: [rule] } };
        const context = op.startsWith('replay') ? { replayingState: true } : undefined;
        const result = op.endsWith('create')
          ? await provider.create('Source', type, props, context)
          : await provider.update('Source', BucketName, type, props, {
              BucketName,
              ReplicationConfiguration: { Role, Rules: [{ ...common, ...(Id && { Id }), Prefix: 'archive/' }] },
            }, context);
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

const propsFor = (rule: object) => ({
  BucketName,
  ReplicationConfiguration: { Role, Rules: [{ Status: 'Disabled', Destination, ...rule }] },
});

it.each(scopes)('drift --revert restores the selector from a read of $wire', async ({ sent, wire }) => {
  const provider = new S3BucketProvider();
  const common = { ID: 'test-rule', Status: 'Disabled', Destination, ...('Filter' in sent && modern) };
  const rule = { ...common, ...wire };
  send.mockResolvedValueOnce({ ReplicationConfiguration: { Role, Rules: [rule] } });
  const saved = { BucketName, ReplicationConfiguration: await provider.readReplication(BucketName) };
  if (wire.Filter !== undefined && Object.keys(wire.Filter).length === 0) {
    expect(saved).toEqual(propsFor({ Id: 'test-rule', ...modern }));
  }
  send.mockResolvedValueOnce({ ReplicationConfiguration: { Role, Rules: [{ ...rule, Status: 'Enabled' }] } });
  const live = { BucketName, ReplicationConfiguration: await provider.readReplication(BucketName) };
  expect(calculateResourceDrift(saved, live, { resourceType: type })).not.toEqual([]);
  await provider.update('Source', BucketName, type, saved, live, { desiredFromAwsReadback: true });
  const puts = send.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd instanceof PutBucketReplicationCommand);
  expect(puts.map((cmd) => cmd.input.ReplicationConfiguration)).toEqual([{ Role, Rules: [rule] }]);
});

for (const op of ['create', 'update', 'replay-create', 'replay-update', 'readback']) {
  it.each([
    { Priority: 0 },
    { DeleteMarkerReplication: modern.DeleteMarkerReplication },
    { ...modern, Filter: null },
    { ...modern, Prefix: null },
    { ...modern, DeleteMarkerReplication: {} },
    { ...modern, Priority: null },
    ...(op === 'readback' ? [] : [modern]),
  ])(`${op} never supplies a match-all selector to an invalid V2 rule: %j`, async (markers) => {
    const provider = new S3BucketProvider();
    const props = propsFor(markers);
    const replayingState = op.startsWith('replay');
    if (op.endsWith('create')) {
      await provider.create('Source', type, props, { replayingState });
    } else {
      await provider.update('Source', BucketName, type, props, { BucketName }, {
        replayingState, desiredFromAwsReadback: op === 'readback',
      });
    }
    const puts = send.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd instanceof PutBucketReplicationCommand);
    expect(puts).toHaveLength(1);
    const applied = puts[0]!.input.ReplicationConfiguration!.Rules![0]!;
    expect(applied.Filter).toBeUndefined();
    expect(applied.Prefix).not.toBe('');
  });
}

it('restores only the missing selector beside a scoped rule, even at priority zero', async () => {
  const provider = new S3BucketProvider();
  const first = { DeleteMarkerReplication: { Status: 'Enabled' }, Status: 'Enabled', Priority: 0, Destination };
  const second = { ...modern, Status: 'Disabled', Filter: { Prefix: 'archive/' }, Destination };
  const saved = { BucketName, ReplicationConfiguration: { Role, Rules: [first, second] } };
  await provider.update('Source', BucketName, type, saved, { BucketName }, { desiredFromAwsReadback: true });
  const put = send.mock.calls.map(([cmd]) => cmd).find((cmd) => cmd instanceof PutBucketReplicationCommand);
  expect(put!.input.ReplicationConfiguration!.Rules).toEqual([{ ...first, Filter: {} }, second]);
  expect(first).not.toHaveProperty('Filter');
});
