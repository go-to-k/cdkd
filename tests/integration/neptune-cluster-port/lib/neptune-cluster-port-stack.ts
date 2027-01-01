import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as neptune from 'aws-cdk-lib/aws-neptune';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Use only properties the Neptune SDK provider handles, so the cluster stays on the SDK route.
 * covers: AWS::Neptune::DBCluster, AWS::Neptune::DBInstance, AWS::Neptune::DBSubnetGroup, AWS::SSM::Parameter
 */
export class NeptuneClusterPortStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const port = Number(process.env['CDKD_TEST_DB_PORT'] ?? '8182');

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });

    const subnetGroup = new neptune.CfnDBSubnetGroup(this, 'SubnetGroup', {
      dbSubnetGroupDescription: 'Subnet group for the neptune-cluster-port fixture',
      subnetIds: vpc.isolatedSubnets.map((s) => s.subnetId),
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const cluster = new neptune.CfnDBCluster(this, 'Cluster', {
      dbClusterIdentifier: `${this.stackName.toLowerCase()}-cluster`,
      dbSubnetGroupName: subnetGroup.ref,
      // Set from the first deploy, so the update phase CHANGES it.
      dbPort: port,
      deletionProtection: false,
    });
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new ssm.StringParameter(this, 'PortReader', {
      parameterName: `/${id}/cluster-port`,
      stringValue: cluster.attrPort,
    });
    new cdk.CfnOutput(this, 'ClusterPort', { value: cluster.attrPort });

    // Its template never changes: only the cluster's update moves the port it listens on.
    const instance = new neptune.CfnDBInstance(this, 'Instance', {
      dbInstanceIdentifier: `${this.stackName.toLowerCase()}-instance`,
      dbInstanceClass: 'db.t4g.medium',
      dbClusterIdentifier: cluster.ref,
    });
    instance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    new ssm.StringParameter(this, 'InstancePortReader', {
      parameterName: `/${id}/instance-port`,
      stringValue: instance.attrPort,
    });
    new cdk.CfnOutput(this, 'InstancePort', { value: instance.attrPort });
    if (process.env['CDKD_TEST_LATE_READER'] === 'true') {
      new ssm.StringParameter(this, 'LateInstancePortReader', {
        parameterName: `/${id}/late-instance-port`,
        stringValue: instance.attrPort,
      });
    }
  }
}
