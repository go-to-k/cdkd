import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as sns from 'aws-cdk-lib/aws-sns';

export class LaunchTemplateAsgInplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Phase 2 must change only the instance type: the ASG's raw template has to stay unchanged.
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';
    const instanceType =
      isUpdate || isRemoval
        ? ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.SMALL)
        : ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: 'private',
          subnetType: ec2.SubnetType.PRIVATE_ISOLATED,
          cidrMask: 24,
        },
      ],
    });

    const launchTemplate = new ec2.LaunchTemplate(this, 'Lt', {
      launchTemplateName: 'cdkd-lt-asg-inplace',
      instanceType,
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
    });

    // Keep two `1Minute` GroupMetrics; removal drops GroupMaxSize from the FIRST only. Same in
    // phases 1 and 2.
    const topic = new sns.Topic(this, 'AsgNotifications');
    const firstGroupMetrics = isRemoval
      ? new autoscaling.GroupMetrics(autoscaling.GroupMetric.MIN_SIZE)
      : new autoscaling.GroupMetrics(
          autoscaling.GroupMetric.MIN_SIZE,
          autoscaling.GroupMetric.MAX_SIZE
        );
    const asg = new autoscaling.AutoScalingGroup(this, 'Asg', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      launchTemplate,
      minCapacity: 0,
      maxCapacity: 0,
      desiredCapacity: 0,
      groupMetrics: [
        firstGroupMetrics,
        new autoscaling.GroupMetrics(autoscaling.GroupMetric.DESIRED_CAPACITY),
      ],
      notifications: [
        {
          topic,
          scalingEvents: new autoscaling.ScalingEvents(
            autoscaling.ScalingEvent.INSTANCE_LAUNCH,
            autoscaling.ScalingEvent.INSTANCE_TERMINATE
          ),
        },
      ],
    });

    const cfnAsg = asg.node.defaultChild as autoscaling.CfnAutoScalingGroup;
    // verify.sh reads this record by the logical id `Asg`.
    cfnAsg.overrideLogicalId('Asg');
    cfnAsg.cfnOptions.updatePolicy = {
      autoScalingScheduledAction: { ignoreUnmodifiedGroupSizeProperties: true },
    };

    const placementGroup = new ec2.CfnPlacementGroup(this, 'Pg', { strategy: 'spread' });
    if (!isRemoval) {
      cfnAsg.addPropertyOverride('PlacementGroup', placementGroup.ref);
      cfnAsg.addPropertyOverride('InstanceLifecyclePolicy', {
        RetentionTriggers: { TerminateHookAbandon: 'retain' },
      });
    } else {
      const zoneIds = (process.env.CDKD_ASG_AZ_IDS ?? '').split(',').filter((z: string) => z !== '');
      if (zoneIds.length === 0) {
        throw new Error('CDKD_TEST_REMOVAL=true needs CDKD_ASG_AZ_IDS (set by verify.sh)');
      }
      cfnAsg.addPropertyOverride('AvailabilityZoneIds', zoneIds);
    }

    const ltSpec = process.env.CDKD_TEST_LT_SPEC;
    if (ltSpec === 'no-id') {
      cfnAsg.addDeletionOverride('Properties.LaunchTemplate.LaunchTemplateId');
      cfnAsg.addDeletionOverride('Properties.LaunchTemplate.LaunchTemplateName');
    } else if (ltSpec === 'if-novalue') {
      const never = new cdk.CfnCondition(this, 'Never7942', {
        expression: cdk.Fn.conditionEquals('a', 'b'),
      });
      cfnAsg.addDeletionOverride('Properties.LaunchTemplate.LaunchTemplateName');
      cfnAsg.addPropertyOverride(
        'LaunchTemplate.LaunchTemplateId',
        cdk.Fn.conditionIf(never.logicalId, launchTemplate.launchTemplateId, cdk.Aws.NO_VALUE)
      );
    } else if (ltSpec !== undefined) {
      throw new Error(`CDKD_TEST_LT_SPEC must be no-id or if-novalue, got '${ltSpec}'`);
    }

    if (!isRemoval) {
      cfnAsg.healthCheckGracePeriod = 90;
      cfnAsg.maxInstanceLifetime = 604800;
      cfnAsg.terminationPolicies = ['OldestInstance'];
      cfnAsg.availabilityZoneImpairmentPolicy = {
        zonalShiftEnabled: true,
        impairedZoneHealthCheckBehavior: 'ReplaceUnhealthy',
      };
    }
  }
}
