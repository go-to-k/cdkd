import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as emr from 'aws-cdk-lib/aws-emr';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/**
 * Minimal fixture for the AWS::EMR::InstanceGroupConfig SDK provider
 * (issue #1070). Both InstanceGroupConfig and InstanceFleetConfig were
 * ProvisioningType: NON_PROVISIONABLE when the providers landed (AWS has since
 * given them Cloud Control handlers) — this fixture is the end-to-end proof of the InstanceGroupConfig SDK
 * provider.
 *
 * A cluster is created group-based (its master is a `masterInstanceGroup`), so
 * a standalone `AWS::EMR::InstanceGroupConfig` (the group-based sibling of the
 * inline `Cluster.Instances`) can be attached to it. A single cluster's
 * instance-collection type is fixed at create (groups XOR fleets), so ONE
 * cluster can only exercise ONE of the two new types; the InstanceFleetConfig
 * provider — structurally identical (same create-poll / no-op-delete /
 * scale-to-0-TASK design, different API) — is covered by unit tests. Keeping a
 * single cluster is a deliberate cost bound (an EMR cluster bills per
 * instance-hour).
 *
 * covers: AWS::EMR::Cluster
 * covers: AWS::EMR::InstanceGroupConfig
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::SecurityGroup
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::InstanceProfile
 *
 * Smallest LEGAL shape for this type: a master + one core node (1x m5.xlarge
 * each) plus a standalone TASK instance group (1x m5.xlarge, ON_DEMAND),
 * `emr-7.9.0`, in a public subnet (no NAT). The core node is REQUIRED — EMR
 * rejects AddInstanceGroups on a master-only job flow, so a standalone TASK
 * group needs a cluster that already has a core group. An
 * `AutoTerminationPolicy` idle-timeout of 1 hour bounds the worst-case cost if
 * a destroy is ever skipped.
 *
 * UPDATE phase (CDKD_TEST_UPDATE=true) resizes the TASK group from 1 -> 2
 * instances (`ModifyInstanceGroups`, polled until RUNNING) against the SAME
 * cluster + group — the group Id must stay unchanged (no replacement).
 *
 * DELETE: there is no standalone "delete instance group" API in EMR. The
 * group is released when the cluster terminates (`TerminateJobFlows`); the
 * InstanceGroupConfig provider's delete additionally best-effort scales a TASK
 * group to 0 first. On destroy the group depends on the cluster (via
 * `JobFlowId`), so it is deleted before the cluster — zero orphans once the
 * cluster terminates.
 *
 * `scaled-group` mode (go-to-k/cdkd#6806) adds a second TASK group carrying
 * an `AutoScalingPolicy`; the next deploy drops it, so cdkd deletes it while
 * the cluster stays up. The delete must remove the policy before the scale to
 * 0, or its CloudWatch alarm and Application Auto Scaling target outlive the
 * group.
 */
export class EmrInstanceConfigsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updateMode = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const isUpdate = updateMode.includes('true');

    // VPC with 1 AZ, public subnet only, no NAT (cheapest legal shape).
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });

    // EMR service role — assumed by the EMR service to manage the cluster.
    const serviceRole = new iam.Role(this, 'EmrServiceRole', {
      assumedBy: new iam.ServicePrincipal('elasticmapreduce.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonElasticMapReduceRole'),
      ],
    });

    // EMR EC2 (JobFlow) role — assumed by the cluster's EC2 instances, wrapped
    // in an instance profile that the cluster references as its JobFlowRole.
    const ec2Role = new iam.Role(this, 'EmrEc2Role', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AmazonElasticMapReduceforEC2Role'
        ),
      ],
    });
    const instanceProfile = new iam.CfnInstanceProfile(this, 'EmrEc2InstanceProfile', {
      roles: [ec2Role.roleName],
    });

    // The role EMR automatic scaling acts through (go-to-k/cdkd#6806). A
    // cluster's AutoScalingRole is create-only, so it is declared from the
    // first deploy, though only the `scaled-group` mode's policy uses it.
    const autoScalingRole = new iam.Role(this, 'EmrAutoScalingRole', {
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('elasticmapreduce.amazonaws.com'),
        new iam.ServicePrincipal('application-autoscaling.amazonaws.com')
      ),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AmazonElasticMapReduceforAutoScalingRole'
        ),
      ],
    });

    // Explicit EMR-managed security group shared by master + slave. Providing
    // one stops EMR from auto-creating its own `ElasticMapReduce-master` /
    // `-slave` groups (which are NOT in the CDK template, so cdkd's destroy
    // can't delete them and they'd block the VPC teardown). A single shared
    // group gets only SELF-referencing rules, which do not block
    // `DeleteSecurityGroup`. (See the emr-cluster fixture for the full
    // rationale.)
    const emrSg = new ec2.SecurityGroup(this, 'EmrSg', {
      vpc,
      description: 'cdkd integ EMR managed SG (shared master/slave)',
      allowAllOutbound: true,
    });

    const cluster = new emr.CfnCluster(this, 'Cluster', {
      name: 'cdkd-integ-emr-instance-configs',
      releaseLabel: 'emr-7.9.0',
      serviceRole: serviceRole.roleArn,
      jobFlowRole: instanceProfile.ref,
      autoScalingRole: autoScalingRole.roleName,
      // Cap orphan cost if a destroy is ever skipped.
      autoTerminationPolicy: { idleTimeout: 3600 },
      instances: {
        ec2SubnetId: vpc.publicSubnets[0].subnetId,
        emrManagedMasterSecurityGroup: emrSg.securityGroupId,
        emrManagedSlaveSecurityGroup: emrSg.securityGroupId,
        // Master + one core node. A CORE group is REQUIRED before a standalone
        // TASK instance group can be attached — EMR rejects AddInstanceGroups on
        // a master-only job flow ("Cannot add instance groups to a master only
        // job flow"). Both are 1x m5.xlarge; the cluster stays alive with no
        // steps so the standalone TASK group can be added and resized.
        keepJobFlowAliveWhenNoSteps: true,
        terminationProtected: false,
        masterInstanceGroup: {
          instanceCount: 1,
          instanceType: 'm5.xlarge',
          market: 'ON_DEMAND',
          name: 'Master',
        },
        coreInstanceGroup: {
          instanceCount: 1,
          instanceType: 'm5.xlarge',
          market: 'ON_DEMAND',
          name: 'Core',
        },
      },
      tags: [
        // Constant tag used by verify.sh cleanup to find leftover clusters.
        { key: 'cdkd-integ', value: 'emr-instance-configs' },
      ],
    });
    cluster.node.addDependency(serviceRole, ec2Role, instanceProfile, autoScalingRole);

    // The standalone TASK instance group — the resource under test. It is
    // added to the EXISTING cluster (referenced by JobFlowId) via
    // AddInstanceGroups, rather than declared inline in Cluster.Instances.
    const taskGroup = new emr.CfnInstanceGroupConfig(this, 'TaskGroup', {
      jobFlowId: cluster.ref,
      instanceRole: 'TASK',
      instanceType: 'm5.xlarge',
      instanceCount: isUpdate ? 2 : 1,
      market: 'ON_DEMAND',
      name: 'cdkd-integ-task-group',
      // Issue #1383: the standalone InstanceGroupConfig provider forwards this
      // blob to AddInstanceGroups, where CFn `ConfigurationProperties` must be
      // renamed to the SDK's `Properties` — a conversion site distinct from the
      // inline `Cluster.Instances` one the emr-cluster fixture covers.
      // `Configurations` is create-only, so it is identical in the UPDATE phase
      // (which resizes InstanceCount only).
      configurations: [
        {
          classification: 'core-site',
          configurationProperties: { 'cdkd.integ.marker': 'task-group' },
        },
      ],
    });
    // AddInstanceGroups requires the cluster to be WAITING/RUNNING first; the
    // JobFlowId Ref already induces this ordering, but make it explicit.
    taskGroup.node.addDependency(cluster);
    // go-to-k/cdkd#7538: CloudFormation FAILS an update removing InstanceCount
    // ("required key [InstanceCount] not found"), so cdkd refuses it before
    // any call; before, it scaled the group to 0.
    if (updateMode.includes('instancecount-removal')) {
      taskGroup.addPropertyDeletionOverride('InstanceCount');
    }
    // go-to-k/cdkd#7538: CloudFormation FAILS an update removing the cluster's
    // Instances ("required key [Instances] not found", cluster unchanged), so
    // cdkd's required-property pre-flight refuses it before any call.
    if (updateMode.includes('instances-removal')) {
      cluster.addPropertyDeletionOverride('Instances');
    }

    // go-to-k/cdkd#6806: a TASK group with an automatic scaling policy. One
    // scale-out rule that an idle cluster never trips (YARN memory available
    // stays near 100%), so the group keeps its 1 instance. verify.sh reads its
    // id from state (logical id ScaledTaskGroup).
    // allow-mode-gated-drop: the deploy after the scaled-group one drops it ON PURPOSE; that delete, with the cluster still up, is the arm (go-to-k/cdkd#6806).
    if (updateMode.includes('scaled-group')) {
      new emr.CfnInstanceGroupConfig(this, 'ScaledTaskGroup', {
        jobFlowId: cluster.ref,
        instanceRole: 'TASK',
        instanceType: 'm5.xlarge',
        instanceCount: 1,
        market: 'ON_DEMAND',
        name: 'cdkd-integ-scaled-task-group',
        autoScalingPolicy: {
          constraints: { minCapacity: 1, maxCapacity: 2 },
          rules: [
            {
              name: 'cdkd-integ-scale-out',
              action: {
                // go-to-k/cdkd#7912: CloudFormation accepts an Action.Market on
                // an instance group and EMR stores none; AddInstanceGroups
                // refused the group when cdkd forwarded it.
                market: 'ON_DEMAND',
                simpleScalingPolicyConfiguration: {
                  adjustmentType: 'CHANGE_IN_CAPACITY',
                  scalingAdjustment: 1,
                  coolDown: 300,
                },
              },
              trigger: {
                cloudWatchAlarmDefinition: {
                  comparisonOperator: 'LESS_THAN',
                  metricName: 'YARNMemoryAvailablePercentage',
                  namespace: 'AWS/ElasticMapReduce',
                  period: 300,
                  evaluationPeriods: 1,
                  statistic: 'AVERAGE',
                  threshold: 15,
                  unit: 'PERCENT',
                  dimensions: [{ key: 'JobFlowId', value: cluster.ref }],
                },
              },
            },
          ],
        },
      }).node.addDependency(cluster);
    }

    new cdk.CfnOutput(this, 'ClusterId', { value: cluster.ref });
    // Ref / Fn::GetAtt Id of the standalone instance group — proves the
    // provider's physicalId + attribute wiring.
    new cdk.CfnOutput(this, 'TaskGroupId', { value: taskGroup.ref });
    // getAtt, not attrId / attrInstanceGroupId: the schema renamed the
    // attribute `Id` -> `InstanceGroupId` and aws-cdk-lib dropped `attrId`,
    // so either accessor breaks synth on one side of the fixture's semver range.
    new cdk.CfnOutput(this, 'TaskGroupAttrId', {
      value: cdk.Token.asString(taskGroup.getAtt('InstanceGroupId')),
    });
  }
}
