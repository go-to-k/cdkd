import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * Cloud Control refuses every update of a link that masks no responder errors, so its modules, log
 * settings and tags change through RTB Fabric, and so do the tags of an external link.
 *
 * covers: AWS::RTBFabric::InboundExternalLink
 * covers: AWS::RTBFabric::Link
 * covers: AWS::RTBFabric::RequesterGateway
 * covers: AWS::RTBFabric::ResponderGateway
 */
export class RtbfabricLinkUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_UPDATE ?? 'before';
    const run = process.env.CDKD_TEST_RUN_ID ?? 'standalone';
    const name = `cdkd-rtb-${run}`;
    // A gateway's description takes letters, digits and spaces only.
    const description = name.replaceAll('-', ' ');
    const add = (logicalId: string, type: string, properties: Record<string, unknown>) => {
      const resource = new cdk.CfnResource(this, logicalId, { type, properties });
      resource.overrideLogicalId(logicalId);
      return resource;
    };

    const vpc = add('Vpc', 'AWS::EC2::VPC', {
      CidrBlock: '10.98.16.0/24',
      Tags: [{ Key: 'Name', Value: name }],
    });
    const subnet = add('Subnet', 'AWS::EC2::Subnet', {
      VpcId: vpc.ref,
      CidrBlock: '10.98.16.0/26',
      // The account's quota is one Availability Zone for each gateway.
      AvailabilityZone: `${this.region}a`,
      Tags: [{ Key: 'Name', Value: name }],
    });
    const group = add('Group', 'AWS::EC2::SecurityGroup', { VpcId: vpc.ref, GroupDescription: name });
    const network = {
      VpcId: vpc.ref,
      SubnetIds: [subnet.ref],
      SecurityGroupIds: [group.getAtt('GroupId')],
      Tags: [{ Key: 'Run', Value: run }],
    };
    const requester = add('Requester', 'AWS::RTBFabric::RequesterGateway', { ...network, Description: description });
    const responder = add('Responder', 'AWS::RTBFabric::ResponderGateway', {
      ...network,
      Description: description,
      DomainName: 'rtb.example.com',
      Port: 80,
      Protocol: 'HTTP',
    });

    const noBid = (PassThroughPercentage: number) => ({
      Name: 'NoBidA',
      Version: 'v1',
      ModuleParameters: { NoBid: { PassThroughPercentage } },
    });
    const filter = {
      Name: 'FilterB',
      Version: 'v1',
      ModuleParameters: {
        OpenRtbAttribute: {
          FilterType: 'INCLUDE',
          FilterConfiguration: [{ Criteria: [{ Path: '$.id', Values: ['x'] }] }],
          Action: { NoBid: { NoBidReasonCode: 1 } },
          HoldbackPercentage: 1,
        },
      },
    };
    // A link takes modules only once it was accepted, so no template can create it with them.
    const modules: Record<string, unknown[] | undefined> = {
      before: undefined,
      modules: [noBid(5), filter],
      mixed: [filter, noBid(7)],
      rollback: [filter, noBid(7)],
      'tag-fails': [filter],
      kept: [noBid(5), filter],
      cleared: undefined,
      logs: undefined,
    };
    const later = phase === 'mixed' || phase === 'rollback';
    const settled = later || ['settled', 'tag-fails', 'cleared', 'logs', 'refused', 'kept'].includes(phase);
    const link = add('Link', 'AWS::RTBFabric::Link', {
      GatewayId: requester.getAtt('GatewayId'),
      PeerGatewayId: responder.getAtt('GatewayId'),
      HttpResponderAllowed: true,
      LinkLogSettings: {
        ApplicationLogs: {
          LinkApplicationLogSampling: later
            ? { ErrorLog: 20, FilterLog: 0 }
            : settled
              ? // RTB Fabric refuses a rate over 100, and the log settings go before the modules.
                { ErrorLog: phase === 'refused' ? 101 : ['logs', 'kept'].includes(phase) ? 15 : 10, FilterLog: 5 }
              : { ErrorLog: 0, FilterLog: 0 },
        },
      },
      ModuleConfigurationList: phase in modules ? modules[phase] : [noBid(5)],
      Tags: [
        { Key: 'Run', Value: run },
        { Key: 'Probe', Value: later ? 'mixed' : phase === 'tagged' || settled ? 'after' : 'before' },
        ...(phase === 'tagged' || settled ? [] : [{ Key: 'Dropped', Value: 'x' }]),
        // RTB Fabric takes the modules, then refuses more than 50 tags.
        ...(phase === 'tag-fails' || phase === 'kept'
          ? Array.from({ length: 50 }, (_, i) => ({ Key: `Extra${i}`, Value: 'x' }))
          : []),
      ],
    });
    const inbound = add('Inbound', 'AWS::RTBFabric::InboundExternalLink', {
      GatewayId: responder.getAtt('GatewayId'),
      LinkLogSettings: {
        ApplicationLogs: { LinkApplicationLogSampling: { ErrorLog: 0, FilterLog: 0 } },
      },
      Tags: [
        { Key: 'Run', Value: run },
        { Key: 'Probe', Value: phase === 'tagged' || settled ? 'after' : 'before' },
      ],
    });
    inbound.addDependency(link);
    if (phase === 'rollback') {
      // SSM refuses the reserved prefix, once the link holds its new values.
      const refused = add('Refused', 'AWS::SSM::Parameter', {
        Name: `/aws/cdkd-refused/${name}`,
        Type: 'String',
        Value: 'x',
      });
      refused.addDependency(link);
    }
  }
}
