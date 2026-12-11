import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#7372: a construct renamed gets a new logical id, created before
// the old one is deleted. Where the create lands on the object the old record
// holds (an idempotent create, a `Put*` upsert, an add that succeeds on a
// member already there), both records describe one AWS object, and the delete
// of either (the deploy's cleanup of the old id, a rollback's delete of the
// new CREATE) removed what the surviving record describes.

const send = vi.fn();
const fakeClient = { send, config: { region: () => Promise.resolve('us-east-1') } };

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () =>
    new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : fakeClient) }),
}));

// go-to-k/cdkd#8076's parent-slot read (its own suite: parent-slot-8076):
// here the slot always holds the deleted record's value.
vi.mock('../../../src/provisioning/cloud-control/parent-slot.js', () => ({
  readParentSlot: async () => ({ kind: 'holds' }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import {
  deployStackRecordsView,
  destroyStackRecordsView,
  replayStackRecordsView,
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import type { ResourceState } from '../../../src/types/state.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { LambdaEventInvokeConfigProvider } from '../../../src/provisioning/providers/lambda-event-invoke-config-provider.js';
import { CloudWatchAnomalyDetectorProvider } from '../../../src/provisioning/providers/cloudwatch-anomaly-detector-provider.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { EC2VPNGatewayRoutePropagationProvider } from '../../../src/provisioning/providers/ec2-vpn-gateway-route-propagation-provider.js';
import { ELBv2ListenerCertificateProvider } from '../../../src/provisioning/providers/elbv2-listener-certificate-provider.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

function record(
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown> = {},
  provisionedBy: 'sdk' | 'cc-api' = 'sdk'
): ResourceState {
  return {
    resourceType,
    physicalId,
    properties,
    attributes: {},
    dependencies: [],
    provisionedBy,
  } as ResourceState;
}

const sent = (name: string): unknown[] =>
  send.mock.calls.map((c) => c[0]).filter((cmd) => cmd?.constructor?.name === name);
const sentNames = (): string[] => send.mock.calls.map((c) => c[0]?.constructor?.name as string);

/** The deploy's cleanup of `old`, the records in `fresh` written by this run. */
function cleanupView(
  records: Record<string, ResourceState>,
  old: string,
  fresh: readonly string[] = []
): StackRecordsView {
  return deployStackRecordsView(records, records, new Set([old]), () => false, undefined, (lid) =>
    fresh.includes(lid)
  );
}

beforeEach(() => {
  send.mockReset();
  send.mockImplementation(async () => ({}));
});

/** A delete that proceeds to AWS: the first call is recorded, then refused so no wait runs. */
function stopAtFirstCall(): void {
  send.mockImplementation(async () => {
    throw Object.assign(new Error('stop'), { name: 'StopForTest' });
  });
}

describe('same-id upserts: AWS::Lambda::EventInvokeConfig and AWS::CloudWatch::AnomalyDetector', () => {
  const eicType = 'AWS::Lambda::EventInvokeConfig';
  const EIC_ID = 'fn|$LATEST';
  const eic = (retries: number) => ({ FunctionName: 'fn', Qualifier: '$LATEST', MaximumRetryAttempts: retries });

  it("leaves the configuration on the deploy's cleanup of the renamed-away id", async () => {
    const records = { CfgA: record(eicType, EIC_ID, eic(1)), CfgB: record(eicType, EIC_ID, eic(2)) };
    await withStackRecords(cleanupView(records, 'CfgA', ['CfgB']), () =>
      new LambdaEventInvokeConfigProvider().delete('CfgA', EIC_ID, eicType, eic(1))
    );
    expect(sentNames()).toEqual([]);
  });

  it("puts the surviving record's configuration back when a rollback deletes the CREATE that overwrote it", async () => {
    const records = { CfgA: record(eicType, EIC_ID, eic(1)), CfgB: record(eicType, EIC_ID, eic(2)) };
    await withStackRecords(replayStackRecordsView(records), () =>
      new LambdaEventInvokeConfigProvider().delete('CfgB', EIC_ID, eicType, eic(2))
    );
    expect(sentNames()).toEqual(['PutFunctionEventInvokeConfigCommand']);
    expect((sent('PutFunctionEventInvokeConfigCommand')[0] as { input: unknown }).input).toMatchObject({
      FunctionName: 'fn',
      MaximumRetryAttempts: 1,
    });
  });

  it('warns and writes nothing when the surviving record holds a redacted value', async () => {
    const held = { ...eic(1), DestinationConfig: { OnFailure: { Destination: '***' } } };
    const records = { CfgA: record(eicType, EIC_ID, held), CfgB: record(eicType, EIC_ID, eic(2)) };
    await withStackRecords(replayStackRecordsView(records), () =>
      new LambdaEventInvokeConfigProvider().delete('CfgB', EIC_ID, eicType, eic(2))
    );
    expect(sentNames()).toEqual([]);
  });

  it('deletes a configuration no other record names, and one of another function', async () => {
    const records = {
      CfgA: record(eicType, EIC_ID, eic(1)),
      Other: record(eicType, 'other|$LATEST', { FunctionName: 'other' }),
    };
    await withStackRecords(cleanupView(records, 'CfgA'), () =>
      new LambdaEventInvokeConfigProvider().delete('CfgA', EIC_ID, eicType, eic(1))
    );
    expect(sentNames()).toEqual(['DeleteFunctionEventInvokeConfigCommand']);
  });

  const adType = 'AWS::CloudWatch::AnomalyDetector';
  const AD_ID = '123456789012:ns:m:Average:';
  const ad = (zone: string) => ({
    Namespace: 'ns',
    MetricName: 'm',
    Stat: 'Average',
    Configuration: { MetricTimeZone: zone },
  });

  it("leaves the model on the deploy's cleanup, puts the survivor's back on a rollback, deletes it alone", async () => {
    const records = { DetA: record(adType, AD_ID, ad('UTC')), DetB: record(adType, AD_ID, ad('Asia/Tokyo')) };
    await withStackRecords(cleanupView(records, 'DetA', ['DetB']), () =>
      new CloudWatchAnomalyDetectorProvider().delete('DetA', AD_ID, adType, ad('UTC'))
    );
    expect(sentNames()).toEqual([]);

    await withStackRecords(replayStackRecordsView(records), () =>
      new CloudWatchAnomalyDetectorProvider().delete('DetB', AD_ID, adType, ad('Asia/Tokyo'))
    );
    expect(sentNames()).toEqual(['PutAnomalyDetectorCommand']);
    expect((sent('PutAnomalyDetectorCommand')[0] as { input: { Configuration?: unknown } }).input.Configuration).toEqual({
      MetricTimezone: 'UTC',
    });

    send.mockClear();
    await withStackRecords(cleanupView({ DetA: records.DetA }, 'DetA'), () =>
      new CloudWatchAnomalyDetectorProvider().delete('DetA', AD_ID, adType, ad('UTC'))
    );
    expect(sentNames()).toEqual(['DeleteAnomalyDetectorCommand']);
  });
});

describe('same-id creates: Listener, ECS service, VPN gateway attachment, Cloud Control', () => {
  const LISTENER = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/lb/1/2';
  const lType = 'AWS::ElasticLoadBalancingV2::Listener';

  function elbv2(): ELBv2Provider {
    const p = new ELBv2Provider();
    vi.spyOn(p, 'getClient').mockReturnValue(fakeClient as never);
    return p;
  }

  it('leaves a listener another surviving record names, and deletes one no record names', async () => {
    const records = { LisA: record(lType, LISTENER), LisB: record(lType, LISTENER) };
    await withStackRecords(cleanupView(records, 'LisA', ['LisB']), () =>
      elbv2().delete('LisA', LISTENER, lType, {})
    );
    expect(sentNames()).toEqual([]);

    await withStackRecords(cleanupView({ LisA: records.LisA }, 'LisA'), () =>
      elbv2().delete('LisA', LISTENER, lType, {})
    );
    expect(sentNames()).toEqual(['DeleteListenerCommand']);
  });

  const SERVICE = 'arn:aws:ecs:us-east-1:123456789012:service/c1/svc';
  const sType = 'AWS::ECS::Service';

  function ecs(): ECSProvider {
    const p = new ECSProvider();
    vi.spyOn(p, 'getClient').mockReturnValue(fakeClient as never);
    return p;
  }

  it('leaves a service a surviving record of the same cluster names', async () => {
    const records = {
      SvcA: record(sType, SERVICE, { Cluster: 'c1', ServiceName: 'svc' }),
      SvcB: record(sType, SERVICE, { Cluster: 'c1', ServiceName: 'svc' }),
    };
    await withStackRecords(replayStackRecordsView(records), () =>
      ecs().delete('SvcB', SERVICE, sType, { Cluster: 'c1', ServiceName: 'svc' })
    );
    expect(sentNames()).toEqual([]);
  });

  it('deletes a service whose same-id record names another cluster', async () => {
    const records = {
      SvcA: record(sType, SERVICE, { Cluster: 'c1' }),
      SvcB: record(sType, SERVICE, { Cluster: 'c2' }),
    };
    stopAtFirstCall();
    await withStackRecords(cleanupView(records, 'SvcA'), () =>
      ecs().delete('SvcA', SERVICE, sType, { Cluster: 'c1' }).catch(() => undefined)
    );
    expect(sentNames()[0]).toBe('UpdateServiceCommand');
  });

  it('deletes a service whose recorded Cluster is redacted, which names no cluster to compare', async () => {
    const records = {
      SvcA: record(sType, SERVICE, { Cluster: '***' }),
      SvcB: record(sType, SERVICE, { Cluster: '***' }),
    };
    stopAtFirstCall();
    await withStackRecords(cleanupView(records, 'SvcA'), () =>
      ecs().delete('SvcA', SERVICE, sType, { Cluster: '***' }).catch(() => undefined)
    );
    expect(sentNames()[0]).toBe('UpdateServiceCommand');
  });

  const aType = 'AWS::EC2::VPCGatewayAttachment';
  const ATTACH = 'vgw-0123|vpc-0123';

  it('leaves a VPN gateway attachment another surviving record names, and detaches one alone', async () => {
    const props = { VpcId: 'vpc-0123', VpnGatewayId: 'vgw-0123' };
    const records = { AttA: record(aType, ATTACH, props), AttB: record(aType, ATTACH, props) };
    await withStackRecords(cleanupView(records, 'AttA', ['AttB']), () =>
      new EC2Provider().delete('AttA', ATTACH, aType, props)
    );
    expect(sentNames()).toEqual([]);

    stopAtFirstCall();
    await withStackRecords(cleanupView({ AttA: records.AttA }, 'AttA'), () =>
      new EC2Provider().delete('AttA', ATTACH, aType, props).catch(() => undefined)
    );
    expect(sentNames()).toContain('DetachVpnGatewayCommand');
  });

  const ccType = 'AWS::EC2::VPCDHCPOptionsAssociation';
  const CC_ID = 'dopt-0123|vpc-0123';

  it('leaves a Cloud Control resource whose identifier another surviving Cloud Control record carries', async () => {
    const records = {
      AssocA: record(ccType, CC_ID, {}, 'cc-api'),
      AssocB: record(ccType, CC_ID, {}, 'cc-api'),
    };
    await withStackRecords(cleanupView(records, 'AssocA', ['AssocB']), () =>
      new CloudControlProvider().delete('AssocA', CC_ID, ccType, {})
    );
    expect(sentNames()).toEqual([]);
  });

  it('deletes through Cloud Control when the same-id holder is not a Cloud Control record', async () => {
    const records = {
      AssocA: record(ccType, CC_ID, {}, 'cc-api'),
      AssocB: record(ccType, CC_ID, {}, 'sdk'),
    };
    stopAtFirstCall();
    await withStackRecords(cleanupView(records, 'AssocA'), () =>
      new CloudControlProvider().delete('AssocA', CC_ID, ccType, {}).catch(() => undefined)
    );
    expect(sentNames()).toContain('DeleteResourceCommand');
  });
});

describe('member adds: VPN route propagation, listener certificates, group memberships', () => {
  it('disables only the route tables no surviving record propagates the gateway to', async () => {
    const type = 'AWS::EC2::VPNGatewayRoutePropagation';
    const records = {
      PropA: record(type, 'PropA-1', { VpnGatewayId: 'vgw-1', RouteTableIds: ['rtb-1', 'rtb-2'] }),
      PropB: record(type, 'PropB-1', { VpnGatewayId: 'vgw-1', RouteTableIds: ['rtb-1'] }),
      Other: record(type, 'Other-1', { VpnGatewayId: 'vgw-9', RouteTableIds: ['rtb-2'] }),
    };
    await withStackRecords(cleanupView(records, 'PropA', ['PropB']), () =>
      new EC2VPNGatewayRoutePropagationProvider().delete('PropA', 'PropA-1', type, records.PropA.properties)
    );
    expect(sent('DisableVgwRoutePropagationCommand').map((c) => (c as { input: unknown }).input)).toEqual([
      { GatewayId: 'vgw-1', RouteTableId: 'rtb-2' },
    ]);
  });

  it('removes only the certificates no surviving record adds to the listener', async () => {
    const type = 'AWS::ElasticLoadBalancingV2::ListenerCertificate';
    const L = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/lb/1/2';
    const records = {
      CertA: record(type, 'CertA-1', {
        ListenerArn: L,
        Certificates: [{ CertificateArn: 'arn:cert1' }, { CertificateArn: 'arn:cert2' }],
      }),
      CertB: record(type, 'CertB-1', { ListenerArn: L, Certificates: [{ CertificateArn: 'arn:cert1' }] }),
    };
    const provider = new ELBv2ListenerCertificateProvider();
    (provider as unknown as { getClient: () => unknown }).getClient = () => fakeClient;
    await withStackRecords(replayStackRecordsView(records), () =>
      provider.delete('CertA', 'CertA-1', type, records.CertA.properties)
    );
    expect(sent('RemoveListenerCertificatesCommand').map((c) => (c as { input: unknown }).input)).toEqual([
      { ListenerArn: L, Certificates: [{ CertificateArn: 'arn:cert2' }] },
    ]);
  });

  it('removes only the users no surviving record adds to the group, comparing names case-insensitively', async () => {
    const type = 'AWS::IAM::UserToGroupAddition';
    const records = {
      AddA: record(type, 'AddA', { GroupName: 'devs', Users: ['alice', 'bob'] }),
      AddB: record(type, 'AddB', { GroupName: 'Devs', Users: ['Alice'] }),
    };
    await withStackRecords(cleanupView(records, 'AddA', ['AddB']), () =>
      new IAMUserGroupProvider().delete('AddA', 'AddA', type, records.AddA.properties)
    );
    expect(sent('RemoveUserFromGroupCommand').map((c) => (c as { input: unknown }).input)).toEqual([
      { GroupName: 'devs', UserName: 'bob' },
    ]);
  });
});

describe('what is not the same object (review round 1)', () => {
  const eicType = 'AWS::Lambda::EventInvokeConfig';
  const EIC_ID = 'fn|$LATEST';
  const eic = (retries: number) => ({ FunctionName: 'fn', Qualifier: '$LATEST', MaximumRetryAttempts: retries });

  it('leaves the slot on a rollback when the survivor records the same properties', async () => {
    const records = { CfgA: record(eicType, EIC_ID, eic(1)), CfgB: record(eicType, EIC_ID, eic(1)) };
    await withStackRecords(replayStackRecordsView(records), () =>
      new LambdaEventInvokeConfigProvider().delete('CfgB', EIC_ID, eicType, eic(1))
    );
    expect(sentNames()).toEqual([]);
  });

  it('writes nothing when two survivors of the slot disagree', async () => {
    const records = {
      CfgA: record(eicType, EIC_ID, eic(1)),
      CfgC: record(eicType, EIC_ID, eic(3)),
      CfgB: record(eicType, EIC_ID, eic(2)),
    };
    await withStackRecords(replayStackRecordsView(records), () =>
      new LambdaEventInvokeConfigProvider().delete('CfgB', EIC_ID, eicType, eic(2))
    );
    expect(sentNames()).toEqual([]);
  });

  it('wraps a failed put-back as the delete failure, never as already deleted', async () => {
    const records = { CfgA: record(eicType, EIC_ID, eic(1)), CfgB: record(eicType, EIC_ID, eic(2)) };
    send.mockImplementation(async () => {
      throw Object.assign(new Error('Function not found: fn'), { name: 'ResourceNotFoundException' });
    });
    await expect(
      withStackRecords(replayStackRecordsView(records), () =>
        new LambdaEventInvokeConfigProvider().delete('CfgB', EIC_ID, eicType, eic(2))
      )
    ).rejects.toSatisfy(
      (e: unknown) =>
        isMarkedNotGone(e) && /Failed to delete Lambda EventInvokeConfig CfgB: putting back/.test(String(e))
    );
  });

  it("wraps a failed anomaly detector put-back as the delete failure, never as already deleted", async () => {
    const type = 'AWS::CloudWatch::AnomalyDetector';
    const ID = '123456789012:ns:m:Average:';
    const ad = (zone: string) => ({ Namespace: 'ns', MetricName: 'm', Stat: 'Average', Configuration: { MetricTimeZone: zone } });
    const records = { DetA: record(type, ID, ad('UTC')), DetB: record(type, ID, ad('Asia/Tokyo')) };
    send.mockImplementation(async () => {
      throw Object.assign(new Error('Metric not found'), { name: 'ResourceNotFoundException' });
    });
    await expect(
      withStackRecords(replayStackRecordsView(records), () =>
        new CloudWatchAnomalyDetectorProvider().delete('DetB', ID, type, ad('Asia/Tokyo'))
      )
    ).rejects.toSatisfy(
      (e: unknown) =>
        isMarkedNotGone(e) && /Failed to delete CloudWatch anomaly detector DetB: putting back/.test(String(e))
    );
  });

  it('deletes an anomaly detector whose same-spelled id names another descriptor', async () => {
    const type = 'AWS::CloudWatch::AnomalyDetector';
    const ID = '123456789012:ns:m:Average:A=x,B=y';
    const mine = { Namespace: 'ns', MetricName: 'm', Stat: 'Average', Dimensions: [{ Name: 'A', Value: 'x,B=y' }] };
    const other = {
      Namespace: 'ns',
      MetricName: 'm',
      Stat: 'Average',
      Dimensions: [
        { Name: 'A', Value: 'x' },
        { Name: 'B', Value: 'y' },
      ],
    };
    const records = { DetA: record(type, ID, mine), DetB: record(type, ID, other) };
    await withStackRecords(cleanupView(records, 'DetA', ['DetB']), () =>
      new CloudWatchAnomalyDetectorProvider().delete('DetA', ID, type, mine)
    );
    expect(sentNames()).toEqual(['DeleteAnomalyDetectorCommand']);
  });

  it('deletes a listener while a survivor names another listener, and leaves one a retained record names on a destroy', async () => {
    const type = 'AWS::ElasticLoadBalancingV2::Listener';
    const L1 = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/lb/1/2';
    const L2 = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/lb/1/3';
    const p = new ELBv2Provider();
    vi.spyOn(p, 'getClient').mockReturnValue(fakeClient as never);
    await withStackRecords(cleanupView({ A: record(type, L1), B: record(type, L2) }, 'A', ['B']), () =>
      p.delete('A', L1, type, {})
    );
    expect(sentNames()).toEqual(['DeleteListenerCommand']);

    send.mockClear();
    const retained = { ...record(type, L1), deletionPolicy: 'Retain' } as ResourceState;
    await withStackRecords(destroyStackRecordsView({ A: record(type, L1), B: retained }), () =>
      p.delete('A', L1, type, {})
    );
    expect(sentNames()).toEqual([]);

    await withStackRecords(destroyStackRecordsView({ A: record(type, L1), B: record(type, L1) }), () =>
      p.delete('A', L1, type, {})
    );
    expect(sentNames()).toEqual(['DeleteListenerCommand']);
  });

  it('detaches while a survivor names another VPC, or when the ids name no gateway', async () => {
    const type = 'AWS::EC2::VPCGatewayAttachment';
    stopAtFirstCall();
    await withStackRecords(
      cleanupView({ A: record(type, 'vgw-0123|vpc-0123'), B: record(type, 'vgw-0123|vpc-0999') }, 'A'),
      () => new EC2Provider().delete('A', 'vgw-0123|vpc-0123', type, { VpcId: 'vpc-0123', VpnGatewayId: 'vgw-0123' }).catch(() => undefined)
    );
    expect(sentNames()).toContain('DetachVpnGatewayCommand');

    send.mockClear();
    const props = { VpcId: 'vpc-0123', VpnGatewayId: 'vgw-0123' };
    await withStackRecords(cleanupView({ A: record(type, 'VGW|vpc-0123', props), B: record(type, 'VGW|vpc-0123', props) }, 'A'), () =>
      new EC2Provider().delete('A', 'VGW|vpc-0123', type, props).catch(() => undefined)
    );
    expect(sentNames()).not.toEqual([]);
  });

  it('deletes through Cloud Control while a survivor carries another identifier', async () => {
    const type = 'AWS::EC2::VPCDHCPOptionsAssociation';
    stopAtFirstCall();
    await withStackRecords(
      cleanupView({ A: record(type, 'dopt-1|vpc-1', {}, 'cc-api'), B: record(type, 'dopt-2|vpc-1', {}, 'cc-api') }, 'A'),
      () => new CloudControlProvider().delete('A', 'dopt-1|vpc-1', type, {}).catch(() => undefined)
    );
    expect(sentNames()).toContain('DeleteResourceCommand');
  });

  it('removes a certificate a survivor adds to another listener', async () => {
    const type = 'AWS::ElasticLoadBalancingV2::ListenerCertificate';
    const L1 = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/lb/1/2';
    const L2 = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/lb/1/3';
    const mine = { ListenerArn: L1, Certificates: [{ CertificateArn: 'arn:cert1' }] };
    const provider = new ELBv2ListenerCertificateProvider();
    (provider as unknown as { getClient: () => unknown }).getClient = () => fakeClient;
    await withStackRecords(
      cleanupView(
        { A: record(type, 'A-1', mine), B: record(type, 'B-1', { ListenerArn: L2, Certificates: [{ CertificateArn: 'arn:cert1' }] }) },
        'A'
      ),
      () => provider.delete('A', 'A-1', type, mine)
    );
    expect(sentNames()).toEqual(['RemoveListenerCertificatesCommand']);
  });

  it('removes a user a survivor adds to another group, and reads past a survivor whose Users is not a list', async () => {
    const type = 'AWS::IAM::UserToGroupAddition';
    const mine = { GroupName: 'devs', Users: ['alice'] };
    const records = {
      A: record(type, 'A', mine),
      B: record(type, 'B', { GroupName: 'ops', Users: ['alice'] }),
      C: record(type, 'C', { GroupName: 'devs', Users: 'alice' }),
    };
    await withStackRecords(cleanupView(records, 'A'), () => new IAMUserGroupProvider().delete('A', 'A', type, mine));
    expect(sent('RemoveUserFromGroupCommand').map((c) => (c as { input: unknown }).input)).toEqual([
      { GroupName: 'devs', UserName: 'alice' },
    ]);
  });
});

describe('AWS::EC2::SubnetNetworkAclAssociation with a surviving record of the same subnet', () => {
  const type = 'AWS::EC2::SubnetNetworkAclAssociation';
  const props = (acl: string, subnet = 'subnet-1') => ({ SubnetId: subnet, NetworkAclId: acl });
  const replaces = () => sent('ReplaceNetworkAclAssociationCommand').map((c) => (c as { input: unknown }).input);
  const notFound = () =>
    Object.assign(new Error('The association ID is not valid'), {
      name: 'InvalidAssociationID.NotFound',
      Code: 'InvalidAssociationID.NotFound',
    });

  it("sends nothing on the deploy's cleanup when the survivor declares the same ACL", async () => {
    const records = { A: record(type, 'aclassoc-a', props('acl-x')), B: record(type, 'aclassoc-b', props('acl-x')) };
    await withStackRecords(cleanupView(records, 'A', ['B']), () =>
      new EC2Provider().delete('A', 'aclassoc-a', type, props('acl-x'))
    );
    expect(sentNames()).toEqual([]);
  });

  it("moves the subnet to the survivor's ACL when a rollback deletes the CREATE that replaced it", async () => {
    const records = { A: record(type, 'aclassoc-a', props('acl-x')), B: record(type, 'aclassoc-b', props('acl-y')) };
    await withStackRecords(replayStackRecordsView(records), () =>
      new EC2Provider().delete('B', 'aclassoc-b', type, props('acl-y'))
    );
    expect(replaces()).toEqual([{ AssociationId: 'aclassoc-b', NetworkAclId: 'acl-x' }]);
  });

  it('leaves the subnet when the replace finds the association retired by the survivor, never moving it to the default ACL', async () => {
    send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'ReplaceNetworkAclAssociationCommand') throw notFound();
      return {};
    });
    const records = { A: record(type, 'aclassoc-a', props('acl-x')), B: record(type, 'aclassoc-b', props('acl-y')) };
    await withStackRecords(cleanupView(records, 'A', ['B']), () =>
      new EC2Provider().delete('A', 'aclassoc-a', type, props('acl-x'))
    );
    expect(replaces()).toEqual([{ AssociationId: 'aclassoc-a', NetworkAclId: 'acl-y' }]);
  });

  it('warns and sends nothing when the survivor records no usable ACL id', async () => {
    const records = { A: record(type, 'aclassoc-a', props('acl-x')), B: record(type, 'aclassoc-b', props('***')) };
    await withStackRecords(replayStackRecordsView(records), () =>
      new EC2Provider().delete('A', 'aclassoc-a', type, props('acl-x'))
    );
    expect(sentNames()).toEqual([]);
  });

  it('returns the subnet to the default ACL when the only other record names another subnet', async () => {
    send.mockImplementation(async (cmd: { constructor: { name: string }; input: { Filters?: Array<{ Name: string }> } }) => {
      if (cmd.constructor.name !== 'DescribeNetworkAclsCommand') return {};
      const filters = (cmd.input.Filters ?? []).map((f) => f.Name);
      if (filters.includes('default')) return { NetworkAcls: [{ NetworkAclId: 'acl-default' }] };
      return {
        NetworkAcls: [
          { NetworkAclId: 'acl-x', VpcId: 'vpc-1', IsDefault: false, Associations: [{ SubnetId: 'subnet-1', NetworkAclAssociationId: 'aclassoc-a' }] },
        ],
      };
    });
    const records = { A: record(type, 'aclassoc-a', props('acl-x')), B: record(type, 'aclassoc-b', props('acl-x', 'subnet-2')) };
    await withStackRecords(cleanupView(records, 'A'), () =>
      new EC2Provider().delete('A', 'aclassoc-a', type, props('acl-x'))
    );
    expect(replaces()).toEqual([{ AssociationId: 'aclassoc-a', NetworkAclId: 'acl-default' }]);
  });
});
