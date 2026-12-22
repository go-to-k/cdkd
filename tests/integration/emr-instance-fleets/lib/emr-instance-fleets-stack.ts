import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as emr from 'aws-cdk-lib/aws-emr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * covers: AWS::EMR::Cluster
 * covers: AWS::EMR::InstanceFleetConfig
 * covers: AWS::EC2::VPC
 * covers: AWS::EC2::SecurityGroup
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::InstanceProfile
 */
export class EmrInstanceFleetsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';
    const isCapacityRemoval = process.env.CDKD_TEST_CAPACITY_REMOVAL === 'true';
    const isCapacityRollback =
      isCapacityRemoval && process.env.CDKD_TEST_CAPACITY_ROLLBACK === 'true';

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

    // A shared SG stops EMR creating its own, which cdkd cannot delete and which block VPC
    // teardown.
    const emrSg = new ec2.SecurityGroup(this, 'EmrSg', {
      vpc,
      description: 'cdkd integ EMR managed SG (shared master/slave)',
      allowAllOutbound: true,
    });

    const markerConfigurations = (marker: string) => [
      {
        classification: 'core-site',
        configurationProperties: { 'cdkd.integ.marker': marker },
      },
    ];

    const cluster = new emr.CfnCluster(this, 'Cluster', {
      name: 'cdkd-integ-emr-instance-fleets',
      releaseLabel: 'emr-7.9.0',
      serviceRole: serviceRole.roleArn,
      jobFlowRole: instanceProfile.ref,
      autoTerminationPolicy: { idleTimeout: 3600 },
      instances: {
        ec2SubnetIds: [vpc.publicSubnets[0].subnetId],
        emrManagedMasterSecurityGroup: emrSg.securityGroupId,
        emrManagedSlaveSecurityGroup: emrSg.securityGroupId,
        // EMR rejects AddInstanceFleet on a master-only job flow, so the CORE fleet is required.
        keepJobFlowAliveWhenNoSteps: true,
        terminationProtected: false,
        masterInstanceFleet: {
          name: 'Master',
          targetOnDemandCapacity: 1,
          instanceTypeConfigs: [
            {
              instanceType: 'm5.xlarge',
              weightedCapacity: 1,
              configurations: markerConfigurations('master-fleet'),
            },
          ],
        },
        coreInstanceFleet: {
          name: 'Core',
          targetOnDemandCapacity: 1,
          instanceTypeConfigs: [
            {
              instanceType: 'm5.xlarge',
              weightedCapacity: 1,
              configurations: markerConfigurations('core-fleet'),
            },
          ],
        },
      },
      tags: [
        // Must match the tag verify.sh uses to find leftover clusters.
        { key: 'cdkd-integ', value: 'emr-instance-fleets' },
      ],
    });
    cluster.node.addDependency(serviceRole, ec2Role, instanceProfile);

    const taskFleet = new emr.CfnInstanceFleetConfig(this, 'TaskFleet', {
      clusterId: cluster.ref,
      instanceFleetType: 'TASK',
      name: 'cdkd-integ-task-fleet',
      ...(isCapacityRemoval
        ? { targetSpotCapacity: 0, ...(isCapacityRollback ? { targetOnDemandCapacity: 2 } : {}) }
        : { targetOnDemandCapacity: isUpdate && !isRemoval ? 2 : 1 }),
      ...(isCapacityRemoval
        ? { resizeSpecifications: { onDemandResizeSpecification: { timeoutDurationMinutes: 35 } } }
        : isRemoval
          ? {}
          : { resizeSpecifications: { onDemandResizeSpecification: { timeoutDurationMinutes: 25 } } }),
      instanceTypeConfigs: [
        {
          instanceType: 'm5.xlarge',
          weightedCapacity: 1,
          configurations: markerConfigurations('task-fleet'),
        },
      ],
    });
    taskFleet.node.addDependency(cluster);

    if (isCapacityRollback) {
      // Invalid on purpose (SQS minimum retention is 60 s); created after the fleet so its update
      // rolls back.
      const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
      doomed.addDependency(taskFleet);
    }

    new cdk.CfnOutput(this, 'ClusterId', { value: cluster.ref });
    new cdk.CfnOutput(this, 'TaskFleetId', { value: taskFleet.ref });
    // Use getAtt(): CFn renamed `Id` to `InstanceFleetId`, so L1 getter names vary by aws-cdk-lib
    // version.
    new cdk.CfnOutput(this, 'TaskFleetAttrId', { value: taskFleet.getAtt('Id').toString() });
    new cdk.CfnOutput(this, 'TaskFleetAttrInstanceFleetId', {
      value: taskFleet.getAtt('InstanceFleetId').toString(),
    });
  }
}
