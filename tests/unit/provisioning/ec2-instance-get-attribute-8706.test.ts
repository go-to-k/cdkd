/**
 * go-to-k/cdkd#8706: `EC2Provider.getAttribute` (the `cdkd orphan` live read)
 * answers every documented `AWS::EC2::Instance` attribute from the same map
 * the create records, and nothing else: a name it cannot answer stays
 * `undefined` (unresolved), never the instance id.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ ec2: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } } }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: (): unknown => child };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';

const ID = 'i-0123456789abcdef0';

describe('EC2Provider.getAttribute for AWS::EC2::Instance (#8706)', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({
      Reservations: [
        {
          Instances: [
            {
              InstanceId: ID,
              State: { Code: 16, Name: 'running' },
              PrivateIpAddress: '10.0.0.5',
              PrivateDnsName: 'ip-10-0-0-5.ec2.internal',
              PublicDnsName: '',
              Placement: { AvailabilityZone: 'us-east-1a' },
              VpcId: 'vpc-0abc',
              NetworkInterfaces: [{ NetworkInterfaceId: 'eni-0abc' }],
            },
          ],
        },
      ],
    });
  });
  const read = (name: string) => new EC2Provider().getAttribute(ID, 'AWS::EC2::Instance', name);

  it.each([
    ['InstanceId', ID],
    ['PrivateIp', '10.0.0.5'],
    ['PrivateDnsName', 'ip-10-0-0-5.ec2.internal'],
    ['AvailabilityZone', 'us-east-1a'],
    ['VpcId', 'vpc-0abc'],
    ['State', { Code: '16', Name: 'running' }],
    ['State.Code', '16'],
    ['State.Name', 'running'],
    // A running instance with no public address answers '' as CloudFormation does.
    ['PublicIp', ''],
    ['PublicDnsName', ''],
  ])('%s', async (name, value) => {
    await expect(read(name)).resolves.toEqual(value);
  });

  it.each(['PrimaryNetworkInterfaceId', 'ImageId', 'State.Other', 'State.Code.X'])(
    '%s stays unresolved, never the instance id',
    async (name) => {
      await expect(read(name)).resolves.toBeUndefined();
    }
  );
});
