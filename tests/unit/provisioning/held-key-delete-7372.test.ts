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
  replayStackRecordsView,
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import type { ResourceState } from '../../../src/types/state.js';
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
