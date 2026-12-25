import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => {
  const other = { send: async () => ({}) };
  return {
    getAwsClients: () => ({
      cloudControl: { send, config: { region: async () => 'us-east-1' } },
      cloudFormation: { send: () => Promise.reject(new Error('no DescribeType in this test')) },
      s3: other,
      ec2: other,
    }),
  };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withCcReadModelRow, ccReadModelRowPurpose } from '../../../src/provisioning/cc-read-model-rows.js';
import { resetRemovedBucketAcl } from '../../../src/provisioning/cloud-control/removed-key-resets.js';

const ENI = 'AWS::EC2::NetworkInterface';
const held = {
  PrivateIpAddresses: [
    { PrivateIpAddress: '10.0.0.4', Primary: true },
    { PrivateIpAddress: '10.0.0.5', Primary: false },
  ],
  Ipv4Prefixes: [{ Ipv4Prefix: '10.0.0.16/28' }],
  Ipv6Prefixes: [{ Ipv6Prefix: '2001:db8::/80' }],
  Ipv6Addresses: [{ Ipv6Address: '2001:db8::1' }],
};

describe('a network interface whose address count changes (go-to-k/cdkd#9322)', () => {
  it.each([
    ['SecondaryPrivateIpAddressCount', 'PrivateIpAddresses'],
    ['Ipv4PrefixCount', 'Ipv4Prefixes'],
    ['Ipv6PrefixCount', 'Ipv6Prefixes'],
  ])('%s goes out without the %s AWS assigned', (key, list) => {
    const patch = [{ op: 'replace' as const, path: `/${key}`, value: 2 }];
    expect(ccReadModelRowPurpose(ENI, patch, { [key]: 2 }, { [key]: 1 })).toBeDefined();
    expect(withCcReadModelRow(ENI, patch, { [key]: 2 }, { [key]: 1 }, held, new Set())).toEqual([
      ...patch,
      { op: 'remove', path: `/${list}` },
    ]);
  });

  it.each([
    ['another property changes', [{ op: 'replace' as const, path: '/Description', value: 'x' }], {}],
    [
      'the count applies beside its list',
      [{ op: 'replace' as const, path: '/Ipv6AddressCount', value: 2 }],
      {},
    ],
    [
      'the template declares the list',
      [{ op: 'replace' as const, path: '/SecondaryPrivateIpAddressCount', value: 2 }],
      { PrivateIpAddresses: held.PrivateIpAddresses },
    ],
  ])('keeps the patch when %s', (_why, patch, desired) => {
    expect(ccReadModelRowPurpose(ENI, patch, desired, {})).toBeUndefined();
    expect(withCcReadModelRow(ENI, patch, desired, {}, held, new Set())).toEqual(patch);
  });
});

describe("a bucket's removed AccessControl (go-to-k/cdkd#9323)", () => {
  const rules = (ObjectOwnership: string) => ({
    OwnershipControls: { Rules: [{ ObjectOwnership }] },
  });
  const reset = async (
    previous: Record<string, unknown>,
    desired: Record<string, unknown>,
    live: Record<string, unknown> = rules('ObjectWriter'),
    type = 'AWS::S3::Bucket',
    unsettled?: ReadonlySet<string>
  ) => {
    let reads = 0;
    const out = { ...desired };
    await resetRemovedBucketAcl(type, previous, out, async () => {
      reads++;
      return live;
    }, unsettled);
    return { acl: out['AccessControl'], reads };
  };
  const logs = { AccessControl: 'LogDeliveryWrite' };

  it('is sent as Private, also beside a move to BucketOwnerEnforced', async () => {
    expect((await reset(logs, {})).acl).toBe('Private');
    expect((await reset(logs, rules('BucketOwnerEnforced'))).acl).toBe('Private');
  });

  it('is left out where S3 already disables ACLs', async () => {
    expect((await reset(logs, {}, rules('BucketOwnerEnforced'))).acl).toBeUndefined();
  });

  it.each([
    ['an ACL that grants nobody else', { AccessControl: 'Private' }, {}, undefined],
    ['no removal', {}, {}, undefined],
    ['a changed ACL', logs, { AccessControl: 'PublicRead' }, 'PublicRead'],
  ])('reads and adds nothing for %s', async (_why, previous, desired, acl) => {
    expect(await reset(previous, desired)).toEqual({ acl, reads: 0 });
  });

  it.each([
    ['a removal that failed', {}, {}, rules('ObjectWriter'), 'Private'],
    ['an ACL the failed update added', { AccessControl: 'Private' }, {}, rules('ObjectWriter'), 'Private'],
    ['a bucket that disables ACLs since', {}, {}, rules('BucketOwnerEnforced'), undefined],
    ['a declared ACL', {}, { AccessControl: 'PublicRead' }, rules('ObjectWriter'), 'PublicRead'],
  ])('after a failed update, whatever the record says: %s', async (_why, previous, desired, live, acl) => {
    const marked = new Set(['AccessControl']);
    expect((await reset(previous, desired, live, 'AWS::S3::Bucket', marked)).acl).toBe(acl);
  });

  it('acts on buckets only', async () => {
    expect(await reset(logs, {}, {}, 'AWS::S3::AccessPoint')).toEqual({ acl: undefined, reads: 0 });
  });
});

describe('through CloudControlProvider.update', () => {
  const patches: unknown[][] = [];
  const update = async (
    type: string,
    desired: Record<string, unknown>,
    previous: Record<string, unknown>,
    live: Record<string, unknown>,
    context = {},
    status = 'SUCCESS'
  ): Promise<unknown[]> => {
    patches.length = 0;
    let model = live;
    send.mockImplementation(async (command: { constructor: { name: string }; input: { PatchDocument?: string } }) => {
      switch (command.constructor.name) {
        case 'UpdateResourceCommand':
          patches.push(JSON.parse(command.input.PatchDocument!) as unknown[]);
          model = { ...live, ...desired };
          return { ProgressEvent: { RequestToken: 't', OperationStatus: 'IN_PROGRESS' } };
        case 'GetResourceRequestStatusCommand':
          return { ProgressEvent: { OperationStatus: status, Identifier: 'id' } };
        default:
          return { ResourceDescription: { Identifier: 'id', Properties: JSON.stringify(model) } };
      }
    });
    const sent = new CloudControlProvider().update('R', 'id', type, desired, previous, context);
    if (status === 'SUCCESS') await sent;
    else await expect(sent).rejects.toThrow();
    return patches.flat();
  };

  beforeEach(() => {
    send.mockReset();
  });

  it('sends Private for a removed bucket ACL', async () => {
    const bucket = { BucketName: 'id' };
    const patch = await update('AWS::S3::Bucket', bucket, { ...bucket, AccessControl: 'LogDeliveryWrite' }, bucket);
    expect(patch).toContainEqual({ op: 'add', path: '/AccessControl', value: 'Private' });
  });

  it('sends it again after the update that removed the ACL failed', async () => {
    const bucket = { BucketName: 'id' };
    // Failing right after the patch skips the minute a re-sent value is watched for.
    const unsettled = { unsettledProperties: new Set(['AccessControl']) };
    const patch = await update('AWS::S3::Bucket', bucket, bucket, bucket, unsettled, 'FAILED');
    expect(patch).toContainEqual({ op: 'add', path: '/AccessControl', value: 'Private' });
  });

  it('drops the addresses AWS assigned when the count changes', async () => {
    const eni = { SubnetId: 'subnet-1' };
    const patch = await update(
      ENI,
      { ...eni, Ipv4PrefixCount: 2 },
      { ...eni, Ipv4PrefixCount: 1 },
      { ...eni, Ipv4PrefixCount: 1, ...held }
    );
    expect(patch).toContainEqual({ op: 'remove', path: '/Ipv4Prefixes' });
  });
});
