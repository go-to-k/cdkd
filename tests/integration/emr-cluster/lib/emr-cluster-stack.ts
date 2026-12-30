import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as emr from 'aws-cdk-lib/aws-emr';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/** verify.sh reads and sweeps this log group by name, so keep the name in sync there. */
const SESSION_LOG_GROUP_NAME = '/cdkd-integ/emr-cluster/session';

const NEVER_SCALES: emr.CfnCluster.AutoScalingPolicyProperty = {
  constraints: { minCapacity: 2, maxCapacity: 3 },
  rules: [
    {
      name: 'cdkd-integ-never',
      action: {
        simpleScalingPolicyConfiguration: {
          adjustmentType: 'EXACT_CAPACITY',
          scalingAdjustment: 2,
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
          threshold: 1,
          dimensions: [{ key: 'JobFlowId', value: '${emr.clusterId}' }],
        },
      },
    },
  ],
};

/**
 * VisibleToAllUsers is deliberately not asserted: AWS deprecated it, so setting false is a no-op.
 * covers: AWS::EMR::Cluster
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::SecurityGroup
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::InstanceProfile
 */
export class EmrClusterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';
    const isMalformedScalingPolicy = process.env.CDKD_TEST_MALFORMED_SCALING_POLICY === 'true';
    const isInstancesReplace = process.env.CDKD_TEST_INSTANCES_REPLACE === 'true';
    const isInstancesInPlace =
      isInstancesReplace && process.env.CDKD_TEST_INSTANCES_IN_PLACE === 'true';
    const isInstancesRemoval =
      isInstancesInPlace && process.env.CDKD_TEST_INSTANCES_REMOVAL === 'true';
    const isAutoScaling = isInstancesInPlace && process.env.CDKD_TEST_AUTO_SCALING === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });

    const serviceRole = new iam.Role(this, 'EmrServiceRole', {
      assumedBy: new iam.ServicePrincipal('elasticmapreduce.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonElasticMapReduceRole'),
      ],
    });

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

    // Create-only on the cluster, so every phase declares it; only the auto scaling phase uses it.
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

    // Share one SG for master and slave: EMR's own groups are outside the template, and two
    // distinct groups cross-reference each other; either blocks VPC teardown.
    const emrSg = new ec2.SecurityGroup(this, 'EmrSg', {
      vpc,
      description: 'cdkd integ EMR managed SG (shared master/slave)',
      allowAllOutbound: true,
    });

    const extraMasterSg = isInstancesReplace
      ? new ec2.SecurityGroup(this, 'ExtraMasterSg', {
          vpc,
          description: 'cdkd integ EMR additional master SG (issue 5418)',
          allowAllOutbound: true,
        })
      : undefined;

    const cluster = new emr.CfnCluster(this, 'Cluster', {
      name: 'cdkd-integ-emr',
      releaseLabel: 'emr-7.9.0',
      serviceRole: serviceRole.roleArn,
      jobFlowRole: instanceProfile.ref,
      autoScalingRole: autoScalingRole.roleName,
      ...(isRemoval ? {} : { stepConcurrencyLevel: isUpdate ? 5 : 1 }),
      autoTerminationPolicy: { idleTimeout: isUpdate ? 7200 : 3600 },
      // Keep two nesting levels: the ConfigurationProperties -> Properties rename must apply at
      // every Configurations depth.
      configurations: [
        {
          classification: 'core-site',
          configurationProperties: { 'cdkd.integ.marker': 'top-level' },
        },
        {
          classification: 'hadoop-env',
          configurations: [
            {
              classification: 'export',
              configurationProperties: { CDKD_INTEG_NESTED: 'yes' },
            },
          ],
        },
      ],
      // Steps are create-only: keep this block identical in the UPDATE phase.
      steps: [
        {
          name: 'cdkd-integ-step',
          actionOnFailure: 'CONTINUE',
          hadoopJarStep: {
            jar: 'command-runner.jar',
            args: ['echo', 'cdkd-integ'],
            stepProperties: [{ key: 'cdkd.integ.step', value: 'yes' }],
          },
        },
      ],
      instances: {
        ec2SubnetId: vpc.publicSubnets[0].subnetId,
        emrManagedMasterSecurityGroup: emrSg.securityGroupId,
        emrManagedSlaveSecurityGroup: emrSg.securityGroupId,
        ...(extraMasterSg && {
          additionalMasterSecurityGroups: [extraMasterSg.securityGroupId],
        }),
        keepJobFlowAliveWhenNoSteps: true,
        terminationProtected: false,
        ...(isInstancesInPlace && !isInstancesRemoval && { unhealthyNodeReplacement: false }),
        ...(isInstancesReplace && {
          coreInstanceGroup: {
            instanceCount: isInstancesInPlace ? 2 : 1,
            instanceType: 'm5.xlarge',
            market: 'ON_DEMAND',
            name: 'Core',
            ...(isAutoScaling && { autoScalingPolicy: NEVER_SCALES }),
          },
          // Market is left out on purpose: EMR fills it in inside the list entry (#9815).
          taskInstanceGroups: [{ instanceCount: 1, instanceType: 'm5.xlarge', name: 'Task' }],
        }),
        masterInstanceGroup: {
          instanceCount: 1,
          instanceType: 'm5.xlarge',
          market: 'ON_DEMAND',
          name: 'Master',
          configurations: [
            {
              classification: 'core-site',
              configurationProperties: { 'cdkd.integ.marker': 'master-group' },
            },
          ],
        },
      },
      tags: [
        { key: 'cdkd-integ', value: 'emr-cluster' },
        { key: 'env', value: isUpdate ? 'changed' : 'test' },
        ...(isUpdate ? [] : [{ key: 'dropme', value: 'yes' }]),
        ...(isRemoval ? [{ key: 'removal', value: 'yes' }] : []),
      ],
    });
    if (isMalformedScalingPolicy) {
      cluster.addPropertyOverride('ManagedScalingPolicy', 'not-a-policy');
    }

    // IAM must exist before RunJobFlow references the roles / instance profile.
    cluster.node.addDependency(serviceRole, ec2Role, instanceProfile, autoScalingRole);

    // Keep the same name and fixture tag as `Cluster` so every cluster sweep covers this one.
    if (process.env.INJECT_CLUSTER_ORPHAN === 'true') {
      const fixForward = process.env.CLUSTER_FIX_FORWARD === 'true';
      const orphanCluster = new emr.CfnCluster(this, 'OrphanCluster', {
        name: 'cdkd-integ-emr',
        releaseLabel: 'emr-7.9.0',
        serviceRole: serviceRole.roleArn,
        jobFlowRole: instanceProfile.ref,
        autoTerminationPolicy: { idleTimeout: 3600 },
        ...(!fixForward && {
          bootstrapActions: [
            {
              name: 'cdkd-integ-missing-script',
              scriptBootstrapAction: {
                path: 's3://elasticmapreduce/bootstrap-actions/cdkd-integ-4606-missing.sh',
              },
            },
          ],
        }),
        instances: {
          ec2SubnetId: vpc.publicSubnets[0].subnetId,
          emrManagedMasterSecurityGroup: emrSg.securityGroupId,
          emrManagedSlaveSecurityGroup: emrSg.securityGroupId,
          keepJobFlowAliveWhenNoSteps: true,
          terminationProtected: false,
          masterInstanceGroup: {
            instanceCount: 1,
            instanceType: 'm5.xlarge',
            market: 'ON_DEMAND',
            name: 'Master',
          },
        },
        tags: [{ key: 'cdkd-integ', value: 'emr-cluster' }],
      });
      orphanCluster.node.addDependency(serviceRole, ec2Role, instanceProfile);
    }

    // Separate cluster: these need newer releases than `Cluster`'s. Values differ from AWS
    // defaults on purpose; no Logs grant is intended.
    const sessionCluster = new emr.CfnCluster(this, 'SessionCluster', {
      name: 'cdkd-integ-emr',
      releaseLabel: 'emr-spark-8.0.0',
      applications: [{ name: 'Spark' }, { name: 'AmazonCloudWatchAgent' }],
      serviceRole: serviceRole.roleArn,
      jobFlowRole: instanceProfile.ref,
      // Must outlast Phase 1 to 4: Phase 4 asserts the destroy, not the idle timeout, terminated
      // this cluster.
      autoTerminationPolicy: { idleTimeout: 14400 },
      instances: {
        ec2SubnetId: vpc.publicSubnets[0].subnetId,
        emrManagedMasterSecurityGroup: emrSg.securityGroupId,
        emrManagedSlaveSecurityGroup: emrSg.securityGroupId,
        // Leave keepJobFlowAliveWhenNoSteps out of the first deploy: with no steps, EMR's own
        // default ends the cluster during the create. Declaring true later is an in-place update.
        ...(isUpdate ? { keepJobFlowAliveWhenNoSteps: true } : {}),
        terminationProtected: false,
        masterInstanceGroup: {
          instanceCount: 1,
          instanceType: 'm5.xlarge',
          market: 'ON_DEMAND',
          name: 'Master',
        },
      },
      tags: [{ key: 'cdkd-integ', value: 'emr-cluster' }],
    });
    // aws-cdk-lib's CfnCluster models neither property, hence the CloudFormation-spelled
    // overrides.
    sessionCluster.addPropertyOverride('SessionEnabled', true);
    sessionCluster.addPropertyOverride('MonitoringConfiguration', {
      CloudWatchLogConfiguration: {
        Enabled: true,
        LogGroupName: SESSION_LOG_GROUP_NAME,
        LogStreamNamePrefix: 'cdkd-integ',
        LogTypes: { STEP_LOGS: ['STDERR'] },
      },
    });
    sessionCluster.node.addDependency(serviceRole, ec2Role, instanceProfile);
    new cdk.CfnOutput(this, 'SessionClusterId', { value: sessionCluster.ref });

    new cdk.CfnOutput(this, 'ClusterId', { value: cluster.ref });
    new cdk.CfnOutput(this, 'MasterPublicDns', { value: cluster.attrMasterPublicDns });
  }
}
