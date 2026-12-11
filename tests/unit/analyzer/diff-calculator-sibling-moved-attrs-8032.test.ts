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
import { loadSpec } from '../../../scripts/gen-getatt-attributes.js';
import {
  ALWAYS_LIVE_ATTRS_MOVED_ONLY_BY_OWNER,
  SIBLING_MOVED_ATTRS,
  ownerOnlyMoveReason,
  siblingMoversOf,
} from '../../../src/analyzer/diff-calculator/sibling-moved-attrs.js';
import { isAlwaysLiveAttribute } from '../../../src/deployment/intrinsic-resolver/getatt.js';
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
        const [id, attr] = obj['Fn::GetAtt'] as [string, string];
        const attrValue = state.resources[id]?.attributes?.[attr];
        if (attrValue === undefined) throw new Error(`GetAtt ${id}.${attr} not found`);
        return attrValue;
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

describe('every always-live attribute decides its movers (#8032)', () => {
  const { resources } = loadSpec();
  const attributesOf = new Map<string, Set<string>>();
  for (const r of resources as { cloudFormationType?: string; attributes?: object }[]) {
    if (typeof r.cloudFormationType !== 'string') continue;
    attributesOf.set(r.cloudFormationType, new Set(Object.keys(r.attributes ?? {})));
  }
  const propertiesOf = new Map<string, Set<string>>();
  for (const r of resources as { cloudFormationType?: string; properties?: object }[]) {
    if (typeof r.cloudFormationType !== 'string') continue;
    propertiesOf.set(r.cloudFormationType, new Set(Object.keys(r.properties ?? {})));
  }

  it('is listed with sibling movers or as moved only by its owner, with a reason', () => {
    const alwaysLive: string[] = [];
    for (const [type, attrs] of attributesOf) {
      for (const attr of attrs) {
        if (isAlwaysLiveAttribute(type, attr)) alwaysLive.push(`${type}.${attr}`);
      }
    }
    // Anchors: an empty universe would pass vacuously.
    expect(alwaysLive).toContain('AWS::EC2::VPC.Ipv6CidrBlocks');
    expect(alwaysLive).toContain('AWS::Route53::HostedZone.HostedZoneFeatures.ChangeHistory');
    const undecided = alwaysLive.filter((key) => {
      const dot = key.indexOf('.', key.lastIndexOf('::') + 2);
      const [type, attr] = [key.slice(0, dot), key.slice(dot + 1)];
      const movers = siblingMoversOf(type, attr);
      const reason = ownerOnlyMoveReason(type, attr);
      return (movers === undefined || movers.length === 0) === (reason === undefined || reason === '');
    });
    expect(undecided).toEqual([]);
  });

  it('names real types, attributes and properties', () => {
    const problems: string[] = [];
    const tables = [
      ...Object.entries(SIBLING_MOVED_ATTRS),
      ...Object.entries(ALWAYS_LIVE_ATTRS_MOVED_ONLY_BY_OWNER),
    ];
    for (const [type, byAttr] of tables) {
      for (const attr of Object.keys(byAttr)) {
        if (!attributesOf.get(type)?.has(attr)) problems.push(`${type}.${attr}`);
      }
    }
    for (const [ownerType, byAttr] of Object.entries(SIBLING_MOVED_ATTRS)) {
      for (const mover of Object.values(byAttr).flat()) {
        const props = propertiesOf.get(mover.moverType);
        if (!props) problems.push(mover.moverType);
        for (const path of mover.paths) {
          if (!props?.has(path.split('.')[0]!)) problems.push(`${mover.moverType}.${path}`);
        }
        if (mover.movingProperties !== 'any') {
          for (const p of mover.movingProperties) {
            if (!props?.has(p)) problems.push(`${mover.moverType}.${p}`);
          }
        }
        if (mover.viaOwnerPath && !propertiesOf.get(ownerType)?.has(mover.viaOwnerPath.split('.')[0]!)) {
          problems.push(`${ownerType}.${mover.viaOwnerPath}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
