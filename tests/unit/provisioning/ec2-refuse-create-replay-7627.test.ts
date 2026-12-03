import { describe, it, expect } from 'vite-plus/test';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';

/**
 * go-to-k/cdkd#7627: a Route / SecurityGroupIngress / NetworkAclEntry /
 * VPCGatewayAttachment whose id segment holds the composite id's `|` (or a
 * Route with two destinations) is refused on a deploy, while a state replay
 * (the rollback's delete-first reversal) warns and goes on. `refuseCreate` must
 * hand its pre-flight the same replay sink `create()` does, or the reversal
 * refuses a record `create()` would restore. The wire fence's bags carry no
 * `|`, so these cases pin it.
 */
const CASES: { type: string; props: Record<string, unknown> }[] = [
  {
    type: 'AWS::EC2::Route',
    props: { RouteTableId: 'rtb-1|x', DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw-1' },
  },
  {
    type: 'AWS::EC2::Route',
    props: {
      RouteTableId: 'rtb-1',
      DestinationCidrBlock: '0.0.0.0/0',
      DestinationIpv6CidrBlock: '::/0',
      GatewayId: 'igw-1',
    },
  },
  {
    type: 'AWS::EC2::NetworkAclEntry',
    props: { NetworkAclId: 'acl-1|x', RuleNumber: 100, Protocol: -1, RuleAction: 'allow', CidrBlock: '0.0.0.0/0' },
  },
  {
    type: 'AWS::EC2::VPCGatewayAttachment',
    props: { VpcId: 'vpc-1|x', InternetGatewayId: 'igw-1' },
  },
  {
    type: 'AWS::EC2::SecurityGroupIngress',
    props: { GroupId: 'sg-1|x', IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '10.0.0.0/8' },
  },
];

describe('EC2 refuseCreate under a state replay (#7627)', () => {
  it.each(CASES)('$type: refused on a deploy', ({ type, props }) => {
    expect(() => new EC2Provider().refuseCreate('R', type, structuredClone(props))).toThrow(
      /contains '\|'|more than one destination/
    );
  });

  it.each(CASES)('$type: not refused on a replay, as create() warns instead', ({ type, props }) => {
    expect(() =>
      new EC2Provider().refuseCreate('R', type, structuredClone(props), { replayingState: true })
    ).not.toThrow();
  });
});
