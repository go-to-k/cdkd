import * as cdk from 'aws-cdk-lib';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

// covers: AWS::AppConfig::Environment
// covers: AWS::EC2::NetworkAclEntry
// covers: AWS::EC2::VPNGatewayRoutePropagation
// covers: AWS::Route53::RecordSet
// covers: AWS::SQS::QueuePolicy
/** Every child names its parent with `Fn::GetAtt`, and is written before it in the template. */
export class MigrateGetAttStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const idOf = (logicalId: string, attribute: string): string =>
      cdk.Token.asString(cdk.Fn.getAtt(logicalId, attribute));
    const suffix = cdk.Names.uniqueId(this).slice(-12).toLowerCase();

    new appconfig.CfnEnvironment(this, 'Environment', {
      applicationId: idOf('Application', 'ApplicationId'),
      name: 'get-att',
    });
    new appconfig.CfnApplication(this, 'Application', { name: `cdkd-migrate-getatt-${suffix}` });

    new sqs.CfnQueuePolicy(this, 'QueuePolicy', {
      queues: [idOf('Queue', 'QueueUrl')],
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'sns.amazonaws.com' },
            Action: 'sqs:SendMessage',
            Resource: idOf('Queue', 'Arn'),
          },
        ],
      },
    });
    new sqs.CfnQueue(this, 'Queue');

    new route53.CfnRecordSet(this, 'Record', {
      hostedZoneId: idOf('Zone', 'Id'),
      name: `www.${suffix}.cdkd-migrate.internal.`,
      type: 'A',
      ttl: '60',
      resourceRecords: ['203.0.113.5'],
    });
    new route53.CfnHostedZone(this, 'Zone', { name: `${suffix}.cdkd-migrate.internal.` });

    new ec2.CfnNetworkAclEntry(this, 'AclEntry', {
      networkAclId: idOf('Acl', 'Id'),
      ruleNumber: 100,
      protocol: -1,
      ruleAction: 'allow',
      egress: true,
      cidrBlock: '10.0.0.0/16',
    });
    const propagation = new ec2.CfnVPNGatewayRoutePropagation(this, 'Propagation', {
      vpnGatewayId: idOf('Gateway', 'VPNGatewayId'),
      routeTableIds: [idOf('RouteTable', 'RouteTableId')],
    });
    propagation.addDependency(
      new ec2.CfnVPCGatewayAttachment(this, 'Attachment', {
        vpcId: idOf('Vpc', 'VpcId'),
        vpnGatewayId: idOf('Gateway', 'VPNGatewayId'),
      })
    );
    new ec2.CfnNetworkAcl(this, 'Acl', { vpcId: idOf('Vpc', 'VpcId') });
    new ec2.CfnRouteTable(this, 'RouteTable', { vpcId: idOf('Vpc', 'VpcId') });
    new ec2.CfnVPNGateway(this, 'Gateway', { type: 'ipsec.1' });
    new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.0.0.0/16' });
  }
}
