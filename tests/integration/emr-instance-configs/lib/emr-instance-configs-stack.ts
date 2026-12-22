import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as emr from 'aws-cdk-lib/aws-emr';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/**
 * covers: AWS::EMR::Cluster
 * covers: AWS::EMR::InstanceGroupConfig
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::SecurityGroup
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::InstanceProfile
 */
export class EmrInstanceConfigsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updateMode = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const isUpdate = updateMode.includes('true');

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

    // AutoScalingRole is create-only, so declare it from the first deploy though only
    // `scaled-group` mode uses it.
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

    // One shared EMR-managed SG: EMR's own auto-created groups are outside the template and would
    // block VPC teardown.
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
      autoTerminationPolicy: { idleTimeout: 3600 },
      instances: {
        ec2SubnetId: vpc.publicSubnets[0].subnetId,
        emrManagedMasterSecurityGroup: emrSg.securityGroupId,
        emrManagedSlaveSecurityGroup: emrSg.securityGroupId,
        // The core node is required: EMR rejects AddInstanceGroups on a master-only job flow.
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
        { key: 'cdkd-integ', value: 'emr-instance-configs' },
      ],
    });
    cluster.node.addDependency(serviceRole, ec2Role, instanceProfile, autoScalingRole);

    const taskGroup = new emr.CfnInstanceGroupConfig(this, 'TaskGroup', {
      jobFlowId: cluster.ref,
      instanceRole: 'TASK',
      instanceType: 'm5.xlarge',
      instanceCount: isUpdate ? 2 : 1,
      market: 'ON_DEMAND',
      name: 'cdkd-integ-task-group',
      // Configurations is create-only: keep it identical in the UPDATE phase.
      configurations: [
        {
          classification: 'core-site',
          configurationProperties: { 'cdkd.integ.marker': 'task-group' },
        },
      ],
    });
    taskGroup.node.addDependency(cluster);
    if (updateMode.includes('instancecount-removal')) {
      taskGroup.addPropertyDeletionOverride('InstanceCount');
    }
    if (updateMode.includes('instances-removal')) {
      cluster.addPropertyDeletionOverride('Instances');
    }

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
                // Keep `market`: CloudFormation accepts it, but AddInstanceGroups refuses the
                // group if it is forwarded.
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
    new cdk.CfnOutput(this, 'TaskGroupId', { value: taskGroup.ref });
    // Use getAtt: aws-cdk-lib renamed the `Id` attribute accessor, so attrId or
    // attrInstanceGroupId breaks synth on some versions.
    new cdk.CfnOutput(this, 'TaskGroupAttrId', {
      value: cdk.Token.asString(taskGroup.getAtt('InstanceGroupId')),
    });
  }
}
