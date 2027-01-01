import { describe, it, expect, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8032: an attribute ANOTHER resource moves (a Listener attaches
 * its load balancer to a target group, an Elastic IP replaces an instance's
 * public address, a VPCCidrBlock adds a VPC block). The diff resolves it from
 * the value before the mover runs, so a plan that creates, updates or deletes
 * the mover must show the attribute's readers as a possible update.
 *
 * DescribeType is refused for every type (the registry-only fallback); no AWS
 * call is made.
 */
const mockCloudFormationSend = vi.fn((command: { input?: { TypeName?: string } }) => {
  // A reader type the replacement registry does not classify: its schema
  // marks `Value` create-only.
  if (command.input?.TypeName === 'AWS::Test::Reader') {
    return Promise.resolve({
      Schema: JSON.stringify({ createOnlyProperties: ['/properties/Value'] }),
    });
  }
  if (command.input?.TypeName === 'AWS::EC2::EIP') {
    return Promise.resolve({
      Schema: JSON.stringify({ createOnlyProperties: ['/properties/Domain'] }),
    });
  }
  return Promise.reject(
    Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
      name: 'AccessDeniedException',
      $metadata: { httpStatusCode: 403, requestId: 'test-request-id' },
    })
  );
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFormation: { send: mockCloudFormationSend } }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { describeValueShape, loadSpec } from '../../../scripts/gen-getatt-attributes.js';
import {
  ALWAYS_LIVE_ATTRS_MOVED_ONLY_BY_OWNER,
  SIBLING_MOVED_ATTRS,
  ownerOnlyMoveReason,
  siblingMoversOf,
} from '../../../src/analyzer/diff-calculator/sibling-moved-attrs.js';
import {
  ALWAYS_LIVE_ATTRIBUTES,
  isAlwaysLiveAttribute,
} from '../../../src/deployment/intrinsic-resolver/getatt.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

type Res = { Type: string; Properties?: Record<string, unknown> };
type Rec = {
  physicalId: string;
  resourceType: string;
  properties: Record<string, unknown>;
  attributes?: Record<string, unknown>;
};

const resolverFor =
  (state: StackState) =>
  async (value: unknown): Promise<unknown> => {
    const resolve = async (v: unknown): Promise<unknown> => {
      if (v === null || typeof v !== 'object') return v;
      if (Array.isArray(v)) return Promise.all(v.map((item) => resolve(item)));
      const obj = v as Record<string, unknown>;
      if ('Ref' in obj && Object.keys(obj).length === 1) {
        return state.resources[obj['Ref'] as string]?.physicalId;
      }
      if ('Fn::GetAtt' in obj && Object.keys(obj).length === 1) {
        const ga = obj['Fn::GetAtt'];
        const [id, attr] = (
          typeof ga === 'string' ? [ga.slice(0, ga.indexOf('.')), ga.slice(ga.indexOf('.') + 1)] : ga
        ) as [string, string];
        const attrValue = state.resources[id]?.attributes?.[attr];
        if (attrValue === undefined) throw new Error(`GetAtt ${id}.${attr} not found`);
        return attrValue;
      }
      if ('Fn::Join' in obj && Object.keys(obj).length === 1) {
        const [sep, parts] = obj['Fn::Join'] as [string, unknown];
        return ((await resolve(parts)) as unknown[]).join(sep);
      }
      if ('Fn::Select' in obj && Object.keys(obj).length === 1) {
        const [index, list] = obj['Fn::Select'] as [number, unknown];
        return ((await resolve(list)) as unknown[])[index];
      }
      if ('Fn::Sub' in obj && Object.keys(obj).length === 1) {
        let out = obj['Fn::Sub'] as string;
        for (const m of out.matchAll(/\$\{([^.}]+)\.([^}]+)\}/g)) {
          out = out.replace(m[0], String(state.resources[m[1]!]?.attributes?.[m[2]!]));
        }
        return out;
      }
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(obj)) out[k] = await resolve(val);
      return out;
    };
    return resolve(value);
  };

async function diff(
  recorded: Record<string, Rec>,
  desired: Record<string, Res>
): Promise<Map<string, ResourceChange>> {
  const state = {
    version: 1,
    stackName: 'TestStack',
    resources: recorded,
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template: CloudFormationTemplate = { Resources: desired };
  return new DiffCalculator().calculateDiff(state, template, resolverFor(state));
}

/** A reader whose `Value` is `Fn::GetAtt [owner, attribute]`, recorded at `value`. */
function reader(owner: string, attribute: string, value: unknown): { rec: Rec; res: Res } {
  return {
    rec: {
      physicalId: `/reader/${owner}/${attribute}`,
      resourceType: 'AWS::SSM::Parameter',
      properties: { Type: 'String', Value: value },
    },
    res: {
      Type: 'AWS::SSM::Parameter',
      Properties: { Type: 'String', Value: { 'Fn::GetAtt': [owner, attribute] } },
    },
  };
}

const promoted = (changes: Map<string, ResourceChange>, id: string): boolean => {
  const change = changes.get(id);
  return (
    change?.changeType === 'UPDATE' &&
    (change.propertyChanges ?? []).some((pc) => pc.path === 'Value' && pc.inPlacePropagated)
  );
};

const TG1_ARN = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg1/1';
const TG2_ARN = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg2/2';
const LB_ARN = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/lb/3';

const tg = (arn: string): { rec: Rec; res: Res } => ({
  rec: {
    physicalId: arn,
    resourceType: 'AWS::ElasticLoadBalancingV2::TargetGroup',
    properties: { Port: 80, Protocol: 'HTTP' },
    attributes: { LoadBalancerArns: [], TargetGroupFullName: arn.split(':').pop() },
  },
  res: {
    Type: 'AWS::ElasticLoadBalancingV2::TargetGroup',
    Properties: { Port: 80, Protocol: 'HTTP' },
  },
});
const lb = {
  rec: {
    physicalId: LB_ARN,
    resourceType: 'AWS::ElasticLoadBalancingV2::LoadBalancer',
    properties: { Type: 'application' },
  },
  res: { Type: 'AWS::ElasticLoadBalancingV2::LoadBalancer', Properties: { Type: 'application' } },
};
const listenerRes = (port: number, actions: unknown[]): Res => ({
  Type: 'AWS::ElasticLoadBalancingV2::Listener',
  Properties: { LoadBalancerArn: { Ref: 'Lb' }, Port: port, DefaultActions: actions },
});
const listenerRec = (port: number, actions: unknown[]): Rec => ({
  physicalId: `${LB_ARN}/listener/${port}`,
  resourceType: 'AWS::ElasticLoadBalancingV2::Listener',
  properties: { LoadBalancerArn: LB_ARN, Port: port, DefaultActions: actions },
});

/** Two target groups, each with a reader of `LoadBalancerArns`, and a load balancer. */
function tgBase(): { recorded: Record<string, Rec>; desired: Record<string, Res> } {
  const r1 = reader('Tg1', 'LoadBalancerArns', []);
  const r2 = reader('Tg2', 'LoadBalancerArns', []);
  return {
    recorded: { Tg1: tg(TG1_ARN).rec, Tg2: tg(TG2_ARN).rec, Lb: lb.rec, R1: r1.rec, R2: r2.rec },
    desired: { Tg1: tg(TG1_ARN).res, Tg2: tg(TG2_ARN).res, Lb: lb.res, R1: r1.res, R2: r2.res },
  };
}

describe('readers of TargetGroup.LoadBalancerArns (#8032)', () => {
  it('a new Listener forwarding to the group promotes its reader, not the other group reader', async () => {
    const { recorded, desired } = tgBase();
    desired['Listener'] = listenerRes(80, [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg1' } }]);
    const changes = await diff(recorded, desired);
    expect(changes.get('Listener')?.changeType).toBe('CREATE');
    expect(promoted(changes, 'R1')).toBe(true);
    expect(changes.get('R1')?.propertyChanges?.[0]?.requiresReplacement).toBe(false);
    // Negative: a mover naming another owner.
    expect(changes.get('R2')?.changeType).toBe('NO_CHANGE');
  });

  it("the reader's create-only property is a replacement ceiling from its schema", async () => {
    const { recorded, desired } = tgBase();
    recorded['R1']!.resourceType = 'AWS::Test::Reader';
    desired['R1']!.Type = 'AWS::Test::Reader';
    desired['Listener'] = listenerRes(80, [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg1' } }]);
    const changes = await diff(recorded, desired);
    expect(promoted(changes, 'R1')).toBe(true);
    expect(changes.get('R1')?.propertyChanges?.[0]?.requiresReplacement).toBe(true);
  });

  it('a ForwardConfig weighted target, by Fn::GetAtt TargetGroupArn, counts', async () => {
    const { recorded, desired } = tgBase();
    desired['Listener'] = listenerRes(80, [
      {
        Type: 'forward',
        ForwardConfig: {
          TargetGroups: [{ TargetGroupArn: { 'Fn::GetAtt': ['Tg2', 'TargetGroupArn'] } }],
        },
      },
    ]);
    const changes = await diff(recorded, desired);
    expect(promoted(changes, 'R2')).toBe(true);
    expect(changes.get('R1')?.changeType).toBe('NO_CHANGE');
  });

  it('a new ListenerRule forwarding to the group promotes its reader', async () => {
    const { recorded, desired } = tgBase();
    recorded['Listener'] = listenerRec(80, [{ Type: 'fixed-response' }]);
    desired['Listener'] = listenerRes(80, [{ Type: 'fixed-response' }]);
    desired['Rule'] = {
      Type: 'AWS::ElasticLoadBalancingV2::ListenerRule',
      Properties: {
        ListenerArn: { Ref: 'Listener' },
        Priority: 1,
        Conditions: [],
        Actions: [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg1' } }],
      },
    };
    const changes = await diff(recorded, desired);
    expect(promoted(changes, 'R1')).toBe(true);
    expect(changes.get('R2')?.changeType).toBe('NO_CHANGE');
  });

  it('a deleted Listener, named by its recorded ARN, promotes the reader', async () => {
    const { recorded, desired } = tgBase();
    recorded['Listener'] = listenerRec(80, [{ Type: 'forward', TargetGroupArn: TG2_ARN }]);
    const changes = await diff(recorded, desired);
    expect(changes.get('Listener')?.changeType).toBe('DELETE');
    expect(promoted(changes, 'R2')).toBe(true);
    expect(changes.get('R1')?.changeType).toBe('NO_CHANGE');
  });

  it('a Listener re-pointed from one group to another promotes both readers', async () => {
    const { recorded, desired } = tgBase();
    recorded['Listener'] = listenerRec(80, [{ Type: 'forward', TargetGroupArn: TG1_ARN }]);
    desired['Listener'] = listenerRes(80, [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg2' } }]);
    const changes = await diff(recorded, desired);
    expect(changes.get('Listener')?.changeType).toBe('UPDATE');
    expect(promoted(changes, 'R1')).toBe(true);
    expect(promoted(changes, 'R2')).toBe(true);
  });

  it('a Listener update outside DefaultActions moves nothing', async () => {
    const { recorded, desired } = tgBase();
    const actions = [{ Type: 'forward', TargetGroupArn: TG1_ARN }];
    recorded['Listener'] = listenerRec(80, actions);
    desired['Listener'] = {
      ...listenerRes(80, [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg1' } }]),
    };
    (desired['Listener'].Properties as Record<string, unknown>)['SslPolicy'] = 'ELBSecurityPolicy-2016-08';
    const changes = await diff(recorded, desired);
    expect(changes.get('Listener')?.changeType).toBe('UPDATE');
    expect(changes.get('R1')?.changeType).toBe('NO_CHANGE');
  });

  it('a reader of another TargetGroup attribute is not promoted', async () => {
    const { recorded, desired } = tgBase();
    const other = reader('Tg1', 'TargetGroupFullName', 'targetgroup/tg1/1');
    recorded['Other'] = other.rec;
    desired['Other'] = other.res;
    desired['Listener'] = listenerRes(80, [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg1' } }]);
    const changes = await diff(recorded, desired);
    expect(promoted(changes, 'R1')).toBe(true);
    expect(changes.get('Other')?.changeType).toBe('NO_CHANGE');
  });
});

const instance = (id: string, props: Record<string, unknown> = {}): { rec: Rec; res: Res } => ({
  rec: {
    physicalId: id,
    resourceType: 'AWS::EC2::Instance',
    properties: { ImageId: 'ami-1', ...props },
    attributes: { PublicIp: '3.3.3.3', PublicDnsName: 'ec2-3-3-3-3.compute-1.amazonaws.com' },
  },
  res: { Type: 'AWS::EC2::Instance', Properties: { ImageId: 'ami-1' } },
});

function instanceBase(): { recorded: Record<string, Rec>; desired: Record<string, Res> } {
  const i = instance('i-0123');
  const ip = reader('Inst', 'PublicIp', '3.3.3.3');
  const dns = reader('Inst', 'PublicDnsName', 'ec2-3-3-3-3.compute-1.amazonaws.com');
  const other = instance('i-0456');
  const otherIp = reader('Other', 'PublicIp', '3.3.3.3');
  return {
    recorded: { Inst: i.rec, Ip: ip.rec, Dns: dns.rec, Other: other.rec, OtherIp: otherIp.rec },
    desired: { Inst: i.res, Ip: ip.res, Dns: dns.res, Other: other.res, OtherIp: otherIp.res },
  };
}

describe('readers of Instance.PublicIp / PublicDnsName (#8032)', () => {
  it('a new EIPAssociation by InstanceId promotes both readers, not another instance', async () => {
    const { recorded, desired } = instanceBase();
    desired['Assoc'] = {
      Type: 'AWS::EC2::EIPAssociation',
      Properties: { AllocationId: 'eipalloc-1', InstanceId: { Ref: 'Inst' } },
    };
    const changes = await diff(recorded, desired);
    expect(promoted(changes, 'Ip')).toBe(true);
    expect(promoted(changes, 'Dns')).toBe(true);
    expect(changes.get('OtherIp')?.changeType).toBe('NO_CHANGE');
  });

  it('a new EIP with InstanceId promotes the reader', async () => {
    const { recorded, desired } = instanceBase();
    desired['Eip'] = {
      Type: 'AWS::EC2::EIP',
      Properties: { Domain: 'vpc', InstanceId: { Ref: 'Inst' } },
    };
    const changes = await diff(recorded, desired);
    expect(promoted(changes, 'Ip')).toBe(true);
    expect(changes.get('OtherIp')?.changeType).toBe('NO_CHANGE');
  });

  it("an EIPAssociation by the instance's attached network interface promotes the reader", async () => {
    const { recorded, desired } = instanceBase();
    recorded['Eni'] = {
      physicalId: 'eni-0abc',
      resourceType: 'AWS::EC2::NetworkInterface',
      properties: { SubnetId: 'subnet-1' },
    };
    desired['Eni'] = { Type: 'AWS::EC2::NetworkInterface', Properties: { SubnetId: 'subnet-1' } };
    const nics = [{ DeviceIndex: '0', NetworkInterfaceId: 'eni-0abc' }];
    recorded['Inst']!.properties['NetworkInterfaces'] = nics;
    desired['Inst']!.Properties!['NetworkInterfaces'] = [
      { DeviceIndex: '0', NetworkInterfaceId: { Ref: 'Eni' } },
    ];
    desired['Assoc'] = {
      Type: 'AWS::EC2::EIPAssociation',
      Properties: { AllocationId: 'eipalloc-1', NetworkInterfaceId: { Ref: 'Eni' } },
    };
    const changes = await diff(recorded, desired);
    expect(changes.get('Inst')?.changeType).toBe('NO_CHANGE');
    expect(promoted(changes, 'Ip')).toBe(true);
    expect(changes.get('OtherIp')?.changeType).toBe('NO_CHANGE');
  });

  it('an EIP update that leaves InstanceId alone moves nothing', async () => {
    const { recorded, desired } = instanceBase();
    recorded['Eip'] = {
      physicalId: '5.5.5.5',
      resourceType: 'AWS::EC2::EIP',
      properties: { Domain: 'vpc', InstanceId: 'i-0123' },
    };
    desired['Eip'] = {
      Type: 'AWS::EC2::EIP',
      Properties: {
        Domain: 'vpc',
        InstanceId: { Ref: 'Inst' },
        Tags: [{ Key: 'k', Value: 'v' }],
      },
    };
    const changes = await diff(recorded, desired);
    expect(changes.get('Eip')?.changeType).toBe('UPDATE');
    expect(changes.get('Ip')?.changeType).toBe('NO_CHANGE');
  });
});

describe('readers of VPC / Subnet attributes a sibling moves (#8032)', () => {
  const vpc: Rec = {
    physicalId: 'vpc-1',
    resourceType: 'AWS::EC2::VPC',
    properties: { CidrBlock: '10.0.0.0/16' },
    attributes: { Ipv6CidrBlocks: [], CidrBlockAssociations: ['vpc-cidr-assoc-1'] },
  };
  const base = (): { recorded: Record<string, Rec>; desired: Record<string, Res> } => {
    const v6 = reader('Vpc', 'Ipv6CidrBlocks', []);
    const assoc = reader('Vpc', 'CidrBlockAssociations', ['vpc-cidr-assoc-1']);
    return {
      recorded: { Vpc: vpc, V6: v6.rec, Assoc: assoc.rec },
      desired: {
        Vpc: { Type: 'AWS::EC2::VPC', Properties: { CidrBlock: '10.0.0.0/16' } },
        V6: v6.res,
        Assoc: assoc.res,
      },
    };
  };

  it('an IPv6 VPCCidrBlock promotes readers of Ipv6CidrBlocks and CidrBlockAssociations', async () => {
    const { recorded, desired } = base();
    desired['Block'] = {
      Type: 'AWS::EC2::VPCCidrBlock',
      Properties: { VpcId: { Ref: 'Vpc' }, AmazonProvidedIpv6CidrBlock: true },
    };
    const changes = await diff(recorded, desired);
    expect(promoted(changes, 'V6')).toBe(true);
    expect(promoted(changes, 'Assoc')).toBe(true);
  });

  it('an IPv4 VPCCidrBlock leaves the Ipv6CidrBlocks reader alone', async () => {
    const { recorded, desired } = base();
    desired['Block'] = {
      Type: 'AWS::EC2::VPCCidrBlock',
      Properties: { VpcId: { 'Fn::GetAtt': ['Vpc', 'VpcId'] }, CidrBlock: '10.1.0.0/16' },
    };
    const changes = await diff(recorded, desired);
    expect(changes.get('V6')?.changeType).toBe('NO_CHANGE');
    expect(promoted(changes, 'Assoc')).toBe(true);
  });

  it("a SubnetNetworkAclAssociation and a block-public-access exclusion of the subnet's VPC", async () => {
    const { recorded, desired } = base();
    recorded['Subnet'] = {
      physicalId: 'subnet-1',
      resourceType: 'AWS::EC2::Subnet',
      properties: { VpcId: 'vpc-1', CidrBlock: '10.0.0.0/24' },
      attributes: {
        NetworkAclAssociationId: 'aclassoc-1',
        'BlockPublicAccessStates.InternetGatewayBlockMode': 'off',
      },
    };
    desired['Subnet'] = {
      Type: 'AWS::EC2::Subnet',
      Properties: { VpcId: { Ref: 'Vpc' }, CidrBlock: '10.0.0.0/24' },
    };
    const acl = reader('Subnet', 'NetworkAclAssociationId', 'aclassoc-1');
    const bpa = reader('Subnet', 'BlockPublicAccessStates.InternetGatewayBlockMode', 'off');
    recorded['Acl'] = acl.rec;
    desired['Acl'] = acl.res;
    recorded['Bpa'] = bpa.rec;
    desired['Bpa'] = bpa.res;

    desired['Excl'] = {
      Type: 'AWS::EC2::VPCBlockPublicAccessExclusion',
      Properties: { VpcId: { Ref: 'Vpc' }, InternetGatewayExclusionMode: 'allow-egress' },
    };
    let changes = await diff(recorded, desired);
    expect(promoted(changes, 'Bpa')).toBe(true);
    expect(changes.get('Acl')?.changeType).toBe('NO_CHANGE');
    // The VPC's own readers are not the exclusion's.
    expect(changes.get('V6')?.changeType).toBe('NO_CHANGE');

    delete desired['Excl'];
    desired['AclAssoc'] = {
      Type: 'AWS::EC2::SubnetNetworkAclAssociation',
      Properties: { SubnetId: { Ref: 'Subnet' }, NetworkAclId: 'acl-1' },
    };
    changes = await diff(recorded, desired);
    expect(promoted(changes, 'Acl')).toBe(true);
    expect(changes.get('Bpa')?.changeType).toBe('NO_CHANGE');
  });
});

describe('movers and readers the first cases do not reach (#8032)', () => {
  const subnetBase = (): { recorded: Record<string, Rec>; desired: Record<string, Res> } => {
    const bpa = reader('Subnet', 'BlockPublicAccessStates.InternetGatewayBlockMode', 'off');
    const otherBpa = reader('Subnet2', 'BlockPublicAccessStates.InternetGatewayBlockMode', 'off');
    const v6 = reader('Subnet', 'Ipv6CidrBlocks', []);
    const subnet = (id: string): Rec => ({
      physicalId: id,
      resourceType: 'AWS::EC2::Subnet',
      properties: { VpcId: 'vpc-1', CidrBlock: '10.0.0.0/24' },
      attributes: { 'BlockPublicAccessStates.InternetGatewayBlockMode': 'off', Ipv6CidrBlocks: [] },
    });
    const subnetRes: Res = {
      Type: 'AWS::EC2::Subnet',
      Properties: { VpcId: 'vpc-1', CidrBlock: '10.0.0.0/24' },
    };
    return {
      recorded: {
        Subnet: subnet('subnet-1'),
        Subnet2: subnet('subnet-2'),
        Bpa: bpa.rec,
        OtherBpa: otherBpa.rec,
        V6: v6.rec,
      },
      desired: { Subnet: subnetRes, Subnet2: subnetRes, Bpa: bpa.res, OtherBpa: otherBpa.res, V6: v6.res },
    };
  };

  it('VPCBlockPublicAccessOptions (no target) promotes every subnet reader', async () => {
    const { recorded, desired } = subnetBase();
    desired['Opts'] = {
      Type: 'AWS::EC2::VPCBlockPublicAccessOptions',
      Properties: { InternetGatewayBlockMode: 'block-bidirectional' },
    };
    const changes = await diff(recorded, desired);
    expect(promoted(changes, 'Bpa')).toBe(true);
    expect(promoted(changes, 'OtherBpa')).toBe(true);
    expect(changes.get('V6')?.changeType).toBe('NO_CHANGE');
  });

  it('an exclusion by SubnetId promotes that subnet reader only; a Tags edit of it moves nothing', async () => {
    const { recorded, desired } = subnetBase();
    desired['Excl'] = {
      Type: 'AWS::EC2::VPCBlockPublicAccessExclusion',
      Properties: { SubnetId: { Ref: 'Subnet' }, InternetGatewayExclusionMode: 'allow-egress' },
    };
    let changes = await diff(recorded, desired);
    expect(promoted(changes, 'Bpa')).toBe(true);
    expect(changes.get('OtherBpa')?.changeType).toBe('NO_CHANGE');

    recorded['Excl'] = {
      physicalId: 'vpcbpa-exclude-1',
      resourceType: 'AWS::EC2::VPCBlockPublicAccessExclusion',
      properties: { SubnetId: 'subnet-1', InternetGatewayExclusionMode: 'allow-egress' },
    };
    desired['Excl']!.Properties!['Tags'] = [{ Key: 'k', Value: 'v' }];
    changes = await diff(recorded, desired);
    expect(changes.get('Excl')?.changeType).toBe('UPDATE');
    expect(changes.get('Bpa')?.changeType).toBe('NO_CHANGE');

    delete desired['Excl']!.Properties!['Tags'];
    desired['Excl']!.Properties!['InternetGatewayExclusionMode'] = 'allow-bidirectional';
    changes = await diff(recorded, desired);
    expect(promoted(changes, 'Bpa')).toBe(true);
  });

  it('a SubnetCidrBlock promotes the subnet Ipv6CidrBlocks reader', async () => {
    const { recorded, desired } = subnetBase();
    desired['Block'] = {
      Type: 'AWS::EC2::SubnetCidrBlock',
      Properties: { SubnetId: { 'Fn::GetAtt': ['Subnet', 'SubnetId'] }, Ipv6CidrBlock: '2600::/64' },
    };
    const changes = await diff(recorded, desired);
    expect(promoted(changes, 'V6')).toBe(true);
    expect(changes.get('Bpa')?.changeType).toBe('NO_CHANGE');
  });

  it('a mover UPDATE that requires replacement outside its moving properties still moves', async () => {
    const { recorded, desired } = tgBase();
    recorded['Listener'] = listenerRec(80, [{ Type: 'forward', TargetGroupArn: TG1_ARN }]);
    recorded['Lb2'] = { ...lb.rec, physicalId: `${LB_ARN}-2` };
    desired['Lb2'] = lb.res;
    // LoadBalancerArn is create-only: the listener moves to another balancer.
    desired['Listener'] = {
      ...listenerRes(80, [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg1' } }]),
    };
    desired['Listener'].Properties!['LoadBalancerArn'] = { Ref: 'Lb2' };
    const changes = await diff(recorded, desired);
    const pcs = changes.get('Listener')?.propertyChanges ?? [];
    expect(pcs.map((pc) => pc.path)).toEqual(['LoadBalancerArn']);
    expect(pcs[0]?.requiresReplacement).toBe(true);
    expect(promoted(changes, 'R1')).toBe(true);
    expect(changes.get('R2')?.changeType).toBe('NO_CHANGE');
  });

  it('a reader already UPDATE on the same property is marked known-after-deploy, not duplicated', async () => {
    const { recorded, desired } = tgBase();
    recorded['R1']!.properties['Value'] = 'old';
    desired['R1']!.Properties!['Value'] = {
      'Fn::Join': [',', { 'Fn::GetAtt': ['Tg1', 'LoadBalancerArns'] }],
    };
    desired['Listener'] = listenerRes(80, [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg1' } }]);
    const changes = await diff(recorded, desired);
    const pcs = changes.get('R1')?.propertyChanges ?? [];
    expect(pcs.filter((pc) => pc.path === 'Value')).toHaveLength(1);
    expect(pcs[0]?.inPlacePropagated).toBeUndefined();
    expect(pcs[0]?.newValueKnownAfterDeploy).toBe(true);
  });

  it("a deleted mover's recorded target seeds the reader's create-only load", async () => {
    const { recorded, desired } = tgBase();
    recorded['R2']!.resourceType = 'AWS::Test::Reader';
    desired['R2']!.Type = 'AWS::Test::Reader';
    recorded['Listener'] = listenerRec(80, [{ Type: 'forward', TargetGroupArn: TG2_ARN }]);
    const changes = await diff(recorded, desired);
    expect(promoted(changes, 'R2')).toBe(true);
    expect(changes.get('R2')?.propertyChanges?.[0]?.requiresReplacement).toBe(true);
  });

  // A schema read per diff would cost every stack with a mover an AWS call;
  // each case reads its own type, so no other case's cached answer hides one.
  const schemaReadsOf = (type: string): number =>
    mockCloudFormationSend.mock.calls.filter(
      ([command]) => (command as { input?: { TypeName?: string } }).input?.TypeName === type
    ).length;

  it('a no-change diff of a stack with an unchanged mover reads no schema', async () => {
    const { recorded, desired } = tgBase();
    recorded['R1']!.resourceType = 'AWS::Test::Unseen1';
    desired['R1']!.Type = 'AWS::Test::Unseen1';
    recorded['Listener'] = listenerRec(80, [{ Type: 'forward', TargetGroupArn: TG1_ARN }]);
    desired['Listener'] = listenerRes(80, [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg1' } }]);
    mockCloudFormationSend.mockClear();
    const changes = await diff(recorded, desired);
    expect([...changes.values()].every((c) => c.changeType === 'NO_CHANGE')).toBe(true);
    expect(mockCloudFormationSend).not.toHaveBeenCalled();
  });

  it('an unrelated change beside an unchanged mover reads no schema for its owner readers', async () => {
    const { recorded, desired } = tgBase();
    recorded['R1']!.resourceType = 'AWS::Test::Unseen2';
    desired['R1']!.Type = 'AWS::Test::Unseen2';
    recorded['Listener'] = listenerRec(80, [{ Type: 'forward', TargetGroupArn: TG1_ARN }]);
    desired['Listener'] = listenerRes(80, [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg1' } }]);
    recorded['Fn'] = {
      physicalId: 'fn',
      resourceType: 'AWS::Lambda::Function',
      properties: { Environment: { Variables: { A: '1' } } },
    };
    desired['Fn'] = {
      Type: 'AWS::Lambda::Function',
      Properties: { Environment: { Variables: { A: '2' } } },
    };
    const reads = schemaReadsOf('AWS::Test::Unseen2');
    const changes = await diff(recorded, desired);
    expect(changes.get('Fn')?.changeType).toBe('UPDATE');
    expect(changes.get('R1')?.changeType).toBe('NO_CHANGE');
    expect(schemaReadsOf('AWS::Test::Unseen2') - reads).toBe(0);
  });

  it('a ListenerRule update of Priority / Conditions only moves nothing', async () => {
    const { recorded, desired } = tgBase();
    const actions = [{ Type: 'forward', TargetGroupArn: TG1_ARN }];
    recorded['Rule'] = {
      physicalId: `${LB_ARN}/rule/1`,
      resourceType: 'AWS::ElasticLoadBalancingV2::ListenerRule',
      properties: { ListenerArn: 'l-1', Priority: 1, Conditions: [], Actions: actions },
    };
    desired['Rule'] = {
      Type: 'AWS::ElasticLoadBalancingV2::ListenerRule',
      Properties: {
        ListenerArn: 'l-1',
        Priority: 2,
        Conditions: [{ Field: 'path-pattern', Values: ['/a'] }],
        Actions: [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg1' } }],
      },
    };
    const changes = await diff(recorded, desired);
    expect(changes.get('Rule')?.changeType).toBe('UPDATE');
    expect(changes.get('R1')?.changeType).toBe('NO_CHANGE');
  });

  it('a target named through Fn::If counts (every referenced resource)', async () => {
    const { recorded, desired } = tgBase();
    desired['Listener'] = listenerRes(80, [
      { Type: 'forward', TargetGroupArn: { 'Fn::If': ['C', { Ref: 'Tg1' }, { Ref: 'Tg2' }] } },
    ]);
    const changes = await diff(recorded, desired);
    expect(promoted(changes, 'R1')).toBe(true);
    expect(promoted(changes, 'R2')).toBe(true);
  });

  it('a target named by the string form of Fn::GetAtt counts', async () => {
    const { recorded, desired } = tgBase();
    desired['Listener'] = listenerRes(80, [
      { Type: 'forward', TargetGroupArn: { 'Fn::GetAtt': 'Tg2.TargetGroupArn' } },
    ]);
    const changes = await diff(recorded, desired);
    expect(promoted(changes, 'R2')).toBe(true);
    expect(changes.get('R1')?.changeType).toBe('NO_CHANGE');
  });

  it('an IPv6 VPCCidrBlock deleted from state is judged on its recorded side', async () => {
    const vpc: Rec = {
      physicalId: 'vpc-1',
      resourceType: 'AWS::EC2::VPC',
      properties: { CidrBlock: '10.0.0.0/16' },
      attributes: { Ipv6CidrBlocks: ['2600::/56'], CidrBlockAssociations: ['a-1'] },
    };
    const v6 = reader('Vpc', 'Ipv6CidrBlocks', ['2600::/56']);
    const assoc = reader('Vpc', 'CidrBlockAssociations', ['a-1']);
    const recorded: Record<string, Rec> = { Vpc: vpc, V6: v6.rec, Assoc: assoc.rec };
    const desired: Record<string, Res> = {
      Vpc: { Type: 'AWS::EC2::VPC', Properties: { CidrBlock: '10.0.0.0/16' } },
      V6: v6.res,
      Assoc: assoc.res,
    };
    recorded['Block'] = {
      physicalId: 'vpc-cidr-assoc-2',
      resourceType: 'AWS::EC2::VPCCidrBlock',
      properties: { VpcId: 'vpc-1', AmazonProvidedIpv6CidrBlock: true },
    };
    let changes = await diff(recorded, desired);
    expect(changes.get('Block')?.changeType).toBe('DELETE');
    expect(promoted(changes, 'V6')).toBe(true);

    recorded['Block']!.properties = { VpcId: 'vpc-1', CidrBlock: '10.1.0.0/16' };
    changes = await diff(recorded, desired);
    expect(changes.get('V6')?.changeType).toBe('NO_CHANGE');
    expect(promoted(changes, 'Assoc')).toBe(true);
  });

  it('a VPCCidrBlock of another VPC leaves CidrBlockAssociations alone', async () => {
    const vpc = (id: string): Rec => ({
      physicalId: id,
      resourceType: 'AWS::EC2::VPC',
      properties: { CidrBlock: '10.0.0.0/16' },
      attributes: { CidrBlockAssociations: ['a-1'] },
    });
    const assoc = reader('Vpc', 'CidrBlockAssociations', ['a-1']);
    const vpcRes: Res = { Type: 'AWS::EC2::VPC', Properties: { CidrBlock: '10.0.0.0/16' } };
    const changes = await diff(
      { Vpc: vpc('vpc-1'), Vpc2: vpc('vpc-2'), Assoc: assoc.rec },
      {
        Vpc: vpcRes,
        Vpc2: vpcRes,
        Assoc: assoc.res,
        Block: {
          Type: 'AWS::EC2::VPCCidrBlock',
          Properties: { VpcId: { Ref: 'Vpc2' }, CidrBlock: '10.1.0.0/16' },
        },
      }
    );
    expect(changes.get('Assoc')?.changeType).toBe('NO_CHANGE');
  });

  it('PublicDnsName readers follow the ENI (by Fn::GetAtt Id) and EIP rows', async () => {
    for (const mover of ['eni', 'eip'] as const) {
      const { recorded, desired } = instanceBase();
      if (mover === 'eni') {
        recorded['Eni'] = {
          physicalId: 'eni-0abc',
          resourceType: 'AWS::EC2::NetworkInterface',
          properties: { SubnetId: 'subnet-1' },
          attributes: { Id: 'eni-0abc' },
        };
        desired['Eni'] = { Type: 'AWS::EC2::NetworkInterface', Properties: { SubnetId: 'subnet-1' } };
        recorded['Inst']!.properties['NetworkInterfaces'] = [
          { DeviceIndex: '0', NetworkInterfaceId: 'eni-0abc' },
        ];
        desired['Inst']!.Properties!['NetworkInterfaces'] = [
          { DeviceIndex: '0', NetworkInterfaceId: { 'Fn::GetAtt': ['Eni', 'Id'] } },
        ];
        desired['Assoc'] = {
          Type: 'AWS::EC2::EIPAssociation',
          Properties: { AllocationId: 'eipalloc-1', NetworkInterfaceId: { 'Fn::GetAtt': ['Eni', 'Id'] } },
        };
      } else {
        desired['Eip'] = { Type: 'AWS::EC2::EIP', Properties: { InstanceId: { Ref: 'Inst' } } };
      }
      const changes = await diff(recorded, desired);
      expect(promoted(changes, 'Dns'), mover).toBe(true);
      expect(changes.get('OtherIp')?.changeType, mover).toBe('NO_CHANGE');
    }
  });

  it.each([
    ['Fn::Sub', { 'Fn::Sub': 'http://${Inst.PublicIp}/' }, 'http://3.3.3.3/'],
    ['Fn::Join', { 'Fn::Join': ['', ['ip=', { 'Fn::GetAtt': ['Inst', 'PublicIp'] }]] }, 'ip=3.3.3.3'],
    ['Fn::Select', { 'Fn::Select': [0, [{ 'Fn::GetAtt': ['Inst', 'PublicIp'] }]] }, '3.3.3.3'],
  ])('a reader through %s is promoted', async (_name, value, recordedValue) => {
    const { recorded, desired } = instanceBase();
    recorded['Ip']!.properties['Value'] = recordedValue;
    desired['Ip']!.Properties!['Value'] = value;
    desired['Eip'] = { Type: 'AWS::EC2::EIP', Properties: { InstanceId: { Ref: 'Inst' } } };
    const changes = await diff(recorded, desired);
    expect(promoted(changes, 'Ip')).toBe(true);
  });

  it('a mover a LATER promotion pass reaches still seeds its owner readers create-only load', async () => {
    // Replacement pass: the EIP is replaced (DescribeType marks Domain
    // create-only), which promotes the association reading its AllocationId.
    const { recorded, desired } = instanceBase();
    recorded['Ip']!.resourceType = 'AWS::Test::Reader';
    desired['Ip']!.Type = 'AWS::Test::Reader';
    recorded['Eip'] = {
      physicalId: '5.5.5.5',
      resourceType: 'AWS::EC2::EIP',
      properties: { Domain: 'standard' },
      attributes: { AllocationId: 'eipalloc-1' },
    };
    desired['Eip'] = { Type: 'AWS::EC2::EIP', Properties: { Domain: 'vpc' } };
    recorded['Assoc'] = {
      physicalId: 'eipassoc-1',
      resourceType: 'AWS::EC2::EIPAssociation',
      properties: { AllocationId: 'eipalloc-1', InstanceId: 'i-0123' },
    };
    desired['Assoc'] = {
      Type: 'AWS::EC2::EIPAssociation',
      Properties: {
        AllocationId: { 'Fn::GetAtt': ['Eip', 'AllocationId'] },
        InstanceId: { Ref: 'Inst' },
      },
    };
    let changes = await diff(recorded, desired);
    expect(changes.get('Eip')?.propertyChanges?.[0]?.requiresReplacement).toBe(true);
    expect(changes.get('Assoc')?.changeType).toBe('UPDATE');
    expect(promoted(changes, 'Ip')).toBe(true);
    expect(changes.get('Ip')?.propertyChanges?.[0]?.requiresReplacement).toBe(true);

    // In-place pass: a rule whose Actions read an updated parameter's Value.
    const tgCase = tgBase();
    tgCase.recorded['R1']!.resourceType = 'AWS::Test::Reader';
    tgCase.desired['R1']!.Type = 'AWS::Test::Reader';
    tgCase.recorded['Param'] = {
      physicalId: '/order',
      resourceType: 'AWS::SSM::Parameter',
      properties: { Type: 'String', Value: '1' },
      attributes: { Value: '1' },
    };
    tgCase.desired['Param'] = { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: '2' } };
    tgCase.recorded['Rule'] = {
      physicalId: `${LB_ARN}/rule/1`,
      resourceType: 'AWS::ElasticLoadBalancingV2::ListenerRule',
      properties: {
        ListenerArn: 'l-1',
        Priority: 1,
        Conditions: [],
        Actions: [{ Type: 'forward', TargetGroupArn: TG1_ARN, Order: '1' }],
      },
    };
    tgCase.desired['Rule'] = {
      Type: 'AWS::ElasticLoadBalancingV2::ListenerRule',
      Properties: {
        ListenerArn: 'l-1',
        Priority: 1,
        Conditions: [],
        Actions: [
          {
            Type: 'forward',
            TargetGroupArn: { Ref: 'Tg1' },
            Order: { 'Fn::GetAtt': ['Param', 'Value'] },
          },
        ],
      },
    };
    changes = await diff(tgCase.recorded, tgCase.desired);
    expect(changes.get('Rule')?.propertyChanges?.[0]?.inPlacePropagated).toBe(true);
    expect(promoted(changes, 'R1')).toBe(true);
    expect(changes.get('R1')?.propertyChanges?.[0]?.requiresReplacement).toBe(true);
    expect(changes.get('R2')?.changeType).toBe('NO_CHANGE');
  });
});

describe('every always-live attribute decides its movers (#8032)', () => {
  const { resources, typeDefinitions } = loadSpec();
  type SpecRes = { cloudFormationType?: string; attributes?: object; properties?: object };
  const byType = new Map<string, SpecRes>();
  for (const r of resources as SpecRes[]) {
    if (typeof r.cloudFormationType === 'string') byType.set(r.cloudFormationType, r);
  }
  const attributesOf = (type: string): Set<string> =>
    new Set(Object.keys(byType.get(type)?.attributes ?? {}));
  /** Every property path of `type`, `[]` for an array element (`A[].B`). */
  const propertyPathsOf = (type: string): Set<string> => {
    const props = (byType.get(type)?.properties ?? {}) as Record<string, { type?: unknown }>;
    const paths = new Set<string>();
    for (const [name, prop] of Object.entries(props)) {
      paths.add(name);
      for (const m of describeValueShape(prop.type, typeDefinitions, name).members) paths.add(m);
    }
    return paths;
  };
  const specPath = (path: string): string => path.replaceAll('.*', '[]');

  it('is listed with sibling movers or as moved only by its owner, with a reason', () => {
    const alwaysLive: [string, string][] = [];
    for (const type of byType.keys()) {
      for (const attr of attributesOf(type)) {
        if (isAlwaysLiveAttribute(type, attr)) alwaysLive.push([type, attr]);
      }
    }
    const keys = alwaysLive.map(([t, a]) => `${t}.${a}`);
    // Anchors: an empty universe would pass vacuously.
    expect(keys).toContain('AWS::EC2::VPC.Ipv6CidrBlocks');
    expect(keys).toContain('AWS::Route53::HostedZone.HostedZoneFeatures.ChangeHistory');
    const undecided = alwaysLive.filter(([type, attr]) => {
      const movers = siblingMoversOf(type, attr);
      const reason = ownerOnlyMoveReason(type, attr);
      return (movers === undefined || movers.length === 0) === (reason === undefined || reason === '');
    });
    expect(undecided).toEqual([]);
  });

  it('declares every always-live attribute it admits, each a spec attribute, each decided', () => {
    const problems: string[] = [];
    for (const [type, entries] of Object.entries(ALWAYS_LIVE_ATTRIBUTES)) {
      for (const entry of entries) {
        const name = entry.endsWith('.*') ? entry.slice(0, -2) : entry;
        if (!attributesOf(type).has(name)) problems.push(`${type}.${entry} not in the spec`);
        if (!isAlwaysLiveAttribute(type, name)) problems.push(`${type}.${entry} not admitted`);
        const movers = siblingMoversOf(type, name);
        const reason = ownerOnlyMoveReason(type, name);
        if ((movers === undefined || movers.length === 0) === (reason === undefined || reason === '')) {
          problems.push(`${type}.${entry} undecided`);
        }
      }
    }
    // A name outside the declared entries is never admitted.
    expect(isAlwaysLiveAttribute('AWS::EC2::Subnet', 'SubnetId')).toBe(false);
    expect(isAlwaysLiveAttribute('AWS::EC2::VPC', 'Ipv6CidrBlocks.0')).toBe(false);
    expect(isAlwaysLiveAttribute('AWS::EC2::Subnet', 'BlockPublicAccessStates.X')).toBe(true);
    expect(isAlwaysLiveAttribute('constructor', 'x')).toBe(false);
    expect(problems).toEqual([]);
  });

  // The registry schema describes it as the older name of DBPort; the spec lists only an attribute.
  const OLDER_PROPERTIES = new Set(['AWS::Neptune::DBCluster.Port']);

  it('names real types, attributes and full property paths', () => {
    const problems: string[] = [];
    const tables = [
      ...Object.entries(SIBLING_MOVED_ATTRS),
      ...Object.entries(ALWAYS_LIVE_ATTRS_MOVED_ONLY_BY_OWNER),
    ];
    for (const [type, byAttr] of tables) {
      for (const attr of Object.keys(byAttr)) {
        if (!attributesOf(type).has(attr)) problems.push(`${type}.${attr}`);
      }
    }
    for (const [ownerType, byAttr] of Object.entries(SIBLING_MOVED_ATTRS)) {
      for (const mover of Object.values(byAttr).flat()) {
        if (!byType.has(mover.moverType)) problems.push(mover.moverType);
        const paths = propertyPathsOf(mover.moverType);
        for (const path of mover.paths) {
          if (!paths.has(specPath(path))) problems.push(`${mover.moverType}.${path}`);
        }
        for (const p of mover.movingProperties) {
          const name = `${mover.moverType}.${p}`;
          if (!paths.has(p) && !OLDER_PROPERTIES.has(name)) problems.push(name);
        }
        // Each path names the owner through a moving property.
        for (const path of mover.paths) {
          if (!mover.movingProperties.has(path.split('.')[0]!)) {
            problems.push(`${mover.moverType}.${path} not moving`);
          }
        }
        if (mover.viaOwnerPath && !propertyPathsOf(ownerType).has(specPath(mover.viaOwnerPath))) {
          problems.push(`${ownerType}.${mover.viaOwnerPath}`);
        }
        if (mover.movingProperties.has('Tags')) problems.push(`${mover.moverType} Tags`);
      }
    }
    expect(problems).toEqual([]);
  });
});
