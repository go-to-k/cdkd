import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as msk from 'aws-cdk-lib/aws-msk';
import type { Construct } from 'constructs';

/**
 * One resource whose Cloud Control create takes over 30 minutes: past both the
 * 15-minute poll cap and the 30-minute deadline every ordinary type used to
 * have (go-to-k/cdkd#8869).
 *
 * covers: AWS::MSK::Cluster, AWS::MSK::Configuration
 */
export class CcSlowCreateDefaultTimeoutStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        { name: 'kafka', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    const group = new ec2.SecurityGroup(this, 'Group', { vpc, allowAllOutbound: false });
    const logGroup = new logs.LogGroup(this, 'BrokerLogs', {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const configuration = new msk.CfnConfiguration(this, 'Configuration', {
      name: 'cdkd-integ-cc-slow-create',
      serverProperties: 'auto.create.topics.enable=true\ndefault.replication.factor=2\n',
    });
    new msk.CfnCluster(this, 'Kafka', {
      clusterName: 'cdkd-integ-cc-slow-create',
      kafkaVersion: '3.8.x',
      numberOfBrokerNodes: 2,
      brokerNodeGroupInfo: {
        instanceType: 'kafka.t3.small',
        clientSubnets: vpc.isolatedSubnets.map((subnet) => subnet.subnetId),
        securityGroups: [group.securityGroupId],
        storageInfo: { ebsStorageInfo: { volumeSize: 10 } },
      },
      configurationInfo: { arn: configuration.attrArn, revision: 1 },
      loggingInfo: {
        brokerLogs: { cloudWatchLogs: { enabled: true, logGroup: logGroup.logGroupName } },
      },
    });
    cdk.Tags.of(this).add('cdkd-integ', 'cc-slow-create-default-timeout');
  }
}
