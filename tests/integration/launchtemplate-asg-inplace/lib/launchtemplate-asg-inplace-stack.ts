import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as sns from 'aws-cdk-lib/aws-sns';

/**
 * LaunchTemplate + AutoScalingGroup in-place GetAtt propagation fixture (issue #985)
 * + UPDATE property-removal reset fixture (issue #1160).
 *
 * Issue #985 leg: the ASG's `LaunchTemplate.Version` is
 * `Fn::GetAtt [Lt, LatestVersionNumber]`. An in-place edit of the
 * LaunchTemplate's `instanceType` (t3.micro -> t3.small under
 * CDKD_TEST_UPDATE=true) bumps the LaunchTemplate's computed
 * LatestVersionNumber 1 -> 2. Before the fix, the ASG was classified NO_CHANGE
 * (its raw template did not change and the diff-time resolution saw the pre-update
 * version "1"), so it stayed pinned at version "1" and only caught up on the NEXT
 * deploy. The verify.sh asserts the ASG re-points to version "2" in the SAME
 * deploy as the LaunchTemplate edit.
 *
 * Issue #1160 leg: phases 1-2 set non-default HealthCheckGracePeriod /
 * MaxInstanceLifetime / TerminationPolicies / AvailabilityZoneImpairmentPolicy
 * on the ASG; the removal phase (CDKD_TEST_REMOVAL=true) drops them from the
 * template. UpdateAutoScalingGroup has merge semantics (absent = unchanged);
 * verify.sh asserts what CloudFormation does: MaxInstanceLifetime and the
 * impairment policy are cleared, the other two keep their live values (#5004).
 *
 * Issue #2762 leg (SDK-route backfill): phases 1-2 declare a spread
 * PlacementGroup and an InstanceLifecyclePolicy (TerminateHookAbandon: retain),
 * both first sent by CreateAutoScalingGroup. The removal phase drops both
 * (CloudFormation A/B: PlacementGroup is cleared, the policy is KEPT) and ADDS
 * AvailabilityZoneIds, the zone ids of the group's own subnets, which verify.sh
 * reads off the live group after phase 1 and passes in CDKD_ASG_AZ_IDS.
 *
 * min/max/desiredCapacity are all 0 so no instances launch — keeps the deploy
 * cheap and destroy fast (no instance teardown wait).
 */
export class LaunchTemplateAsgInplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // CDKD_TEST_UPDATE toggles ONLY the instance type — every other property
    // (incl. all ASG props) is identical across phases 1 and 2, so the only
    // template delta is the LaunchTemplate's instanceType (the #985 leg needs
    // the ASG's raw template to be UNCHANGED in that phase).
    // CDKD_TEST_REMOVAL keeps the phase-2 instance type and ADDITIONALLY drops
    // the four non-default ASG properties below (the #1160 removal leg).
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

    // ASG consumes the LaunchTemplate. CDK renders LaunchTemplate.Version as
    // Fn::GetAtt [Lt, LatestVersionNumber]. Capacity is pinned to 0 so no EC2
    // instances are ever launched.
    // Issue #3995 leg: `MetricsCollection` and `NotificationConfigurations` are
    // not CreateAutoScalingGroup members, so cdkd must send them itself on the
    // FIRST deploy. Identical in phases 1 and 2, so the #985 leg's ASG template
    // stays unchanged across them.
    //
    // Issue #4013 leg: TWO `GroupMetrics`, both rendered at `1Minute`. The
    // removal phase drops GroupMaxSize from the FIRST entry and keeps the second
    // as is: pre-fix the update keyed entries by granularity, kept only the
    // LAST one on each side, saw no change, and left GroupMaxSize enabled.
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

    // Issue #1160 removal leg: set non-default values for four optional
    // mutable ASG properties in phases 1-2, then REMOVE them from the template
    // in the removal phase. Set via the L1 escape hatch so the exact CFn
    // property names land in the template (no L2 API drift).
    const cfnAsg = asg.node.defaultChild as autoscaling.CfnAutoScalingGroup;
    // A stable logical id, so verify.sh reads THIS record's provisionedBy.
    cfnAsg.overrideLogicalId('Asg');
    // Issue #6437 leg: in every phase, so only verify.sh's `--update-policy`
    // differs between the Phase 2 and Phase 3 deploys. The L2 already declares
    // it by default; set explicitly so the leg does not hang on that default.
    cfnAsg.cfnOptions.updatePolicy = {
      autoScalingScheduledAction: { ignoreUnmodifiedGroupSizeProperties: true },
    };

    // Issue #2762 leg. The placement group stays in every phase, so the removal
    // phase drops only the group's reference to it. Spread works with any
    // instance type. The two ASG properties are set by their CloudFormation
    // names, independent of the aws-cdk-lib version the fixture resolves.
    const placementGroup = new ec2.CfnPlacementGroup(this, 'Pg', { strategy: 'spread' });
    if (!isRemoval) {
      cfnAsg.addPropertyOverride('PlacementGroup', placementGroup.ref);
      // AWS's default is `terminate`.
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

    // Issue #7942 leg (CDKD_TEST_LT_SPEC, on top of the removal template): a
    // LaunchTemplate with only `Version` used to be dropped from the update
    // while the deploy exited 0. `no-id` declares it outright (the deploy
    // pre-flight refuses it); `if-novalue` hides the id behind an `Fn::If`
    // that resolves to `AWS::NoValue`, which only the provider can see.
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
      cfnAsg.healthCheckGracePeriod = 90; // CFn default: 0
      cfnAsg.maxInstanceLifetime = 604800; // 7 days; CFn default: none (API min is 86400)
      cfnAsg.terminationPolicies = ['OldestInstance']; // CFn default: ['Default']
      // Issue #1160 (CloudFormation A/B): a removed policy is reset — CFn sends
      // ZonalShiftEnabled false with the previous behavior and AWS then
      // reports no policy.
      cfnAsg.availabilityZoneImpairmentPolicy = {
        zonalShiftEnabled: true,
        impairedZoneHealthCheckBehavior: 'ReplaceUnhealthy',
      };
    }
  }
}
