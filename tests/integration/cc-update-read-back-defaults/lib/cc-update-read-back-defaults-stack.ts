import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';

/**
 * Independent stacks so a rejected patch cannot prevent probing the others.
 * covers: AWS::Logs::Delivery
 * covers: AWS::AutoScaling::AutoScalingGroup
 * covers: AWS::SNS::Topic
 * covers: AWS::EC2::Volume
 * covers: AWS::DynamoDB::GlobalTable
 * covers: AWS::CloudFront::Distribution
 */
export class CcUpdateReadBackDefaultsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, subject: string, props: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';
    if (subject === 'Delivery') {
      const name = id.toLowerCase();
      const group = new logs.CfnLogGroup(this, 'Group', {
        logGroupName: `/aws/vendedlogs/${name}`, retentionInDays: 1,
      });
      const bus = new events.CfnEventBus(this, 'Bus', {
        name, logConfig: { level: 'INFO', includeDetail: 'FULL' },
      });
      const source = new logs.CfnDeliverySource(this, 'Source', {
        name: `${name}-source`, logType: 'INFO_LOGS', resourceArn: bus.attrArn,
      });
      const destination = new logs.CfnDeliveryDestination(this, 'Destination', {
        name: `${name}-dest`, destinationResourceArn: group.attrArn,
      });
      new logs.CfnDelivery(this, subject, {
        deliverySourceName: source.ref, deliveryDestinationArn: destination.attrArn,
        recordFields: update ? ['resource_arn', 'event_bus_name'] : ['resource_arn'],
      });
    }
    if (subject === 'Asg') {
      const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.33.0.0/16' });
      const subnet = new ec2.CfnSubnet(this, 'Subnet', { vpcId: vpc.ref, cidrBlock: '10.33.0.0/24' });
      const group = new ec2.CfnSecurityGroup(this, 'Group', { vpcId: vpc.ref, groupDescription: 'No inbound rules' });
      const launch = new ec2.CfnLaunchTemplate(this, 'Launch', {
        launchTemplateData: {
          imageId: ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId,
          instanceType: 't3.nano', metadataOptions: { httpTokens: 'required' }, securityGroupIds: [group.ref],
        },
      });
      // #8696: the legacy singular reads back from Cloud Control as an entry
      // of NotificationConfigurations; verify.sh adds, changes and removes it.
      const topic = new sns.CfnTopic(this, 'Topic');
      // Its own topic: AutoScaling keeps one set of notification types per topic.
      const pluralTopic = new sns.CfnTopic(this, 'PluralTopic');
      const [notify, plural] = (process.env.CDKD_TEST_NOTIFY ?? '').split(':');
      new autoscaling.CfnAutoScalingGroup(this, subject, {
        minSize: '0', desiredCapacity: '0', maxSize: update ? '2' : '1',
        skipZonalShiftValidation: update ? undefined : false,
        launchTemplate: { launchTemplateId: launch.ref, version: '1' },
        vpcZoneIdentifier: [subnet.ref],
        notificationConfiguration: notify
          ? { topicArn: topic.ref, notificationTypes: [`autoscaling:EC2_INSTANCE_${notify}`] }
          : undefined,
        notificationConfigurations: plural
          ? [{ topicArn: pluralTopic.ref, notificationTypes: [`autoscaling:EC2_INSTANCE_${plural}`] }]
          : undefined,
      });
    }
    if (subject === 'GlobalTable') {
      new dynamodb.CfnGlobalTable(this, subject, {
        tableName: id.toLowerCase(),
        attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
        keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
        billingMode: 'PAY_PER_REQUEST',
        multiRegionConsistency: 'EVENTUAL',
        replicas: [{ region: 'us-east-1' }, { region: 'us-east-2' }],
        streamSpecification: { streamViewType: 'NEW_AND_OLD_IMAGES' },
        writeOnDemandThroughputSettings: { maxWriteRequestUnits: update ? 500 : 400 },
      });
    }
    if (subject === 'Distribution') {
      new cloudfront.CfnDistribution(this, subject, {
        distributionConfig: {
          enabled: false,
          comment: update ? 'probe B' : 'probe A',
          origins: [{ id: 'origin', domainName: 'example.com', customOriginConfig: { originProtocolPolicy: 'https-only' } }],
          defaultCacheBehavior: {
            targetOriginId: 'origin', viewerProtocolPolicy: 'redirect-to-https',
            cachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
          },
        },
      });
    }
    if (subject === 'Volume') {
      for (const logicalId of ['Volume', 'Standby', 'StandbyOmit']) {
        const volume = new ec2.CfnVolume(this, logicalId, {
          availabilityZone: process.env.CDKD_PRIMARY_ZONE ?? 'us-east-1a',
          volumeType: 'gp3', size: 2, encrypted: true,
          tags: [{ key: 'Phase', value: update ? 'volume' : 'seed' }],
        });
        // CloudFormation keeps the standby when the configuration leaves
        // the template. Only the tag should change on either volume.
        if (logicalId === 'Standby' || (logicalId === 'StandbyOmit' && !update)) {
          volume.addPropertyOverride('MultiAvailabilityZoneConfiguration', {
            ConfigurationType: 'multi-az-1',
            StandbyAvailabilityZones: [{ AvailabilityZone: process.env.CDKD_STANDBY_ZONE ?? 'us-east-1b' }],
          });
        }
      }
    }
  }
}
