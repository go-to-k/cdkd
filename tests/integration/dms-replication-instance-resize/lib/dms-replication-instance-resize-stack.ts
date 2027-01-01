import * as cdk from 'aws-cdk-lib';
import * as dms from 'aws-cdk-lib/aws-dms';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * Phase 1 creates the instance. Phase 2 changes its class, and then a parameter that depends on it
 * fails, so the deploy changes the class back. DMS applies each change for longer than the Cloud
 * Control handler waits.
 */
export class DmsReplicationInstanceResizeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const resized = process.env.DMS_PHASE === '2';
    const name = `cdkd-dms-${process.env.DMS_SUFFIX ?? 'example'}`;

    const vpc = new ec2.Vpc(this, 'Vpc', {
      natGateways: 0,
      maxAzs: 2,
      subnetConfiguration: [{ name: 'iso', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
      restrictDefaultSecurityGroup: false,
    });
    const subnetGroup = new dms.CfnReplicationSubnetGroup(this, 'SubnetGroup', {
      replicationSubnetGroupIdentifier: name,
      replicationSubnetGroupDescription: 'cdkd integ',
      subnetIds: vpc.isolatedSubnets.map((subnet) => subnet.subnetId),
    });
    // DMS reads the VPC through this account-wide role, which an account may hold already.
    if (process.env.DMS_CREATE_ROLE === '1') {
      subnetGroup.node.addDependency(
        new iam.Role(this, 'DmsVpcRole', {
          roleName: 'dms-vpc-role',
          assumedBy: new iam.ServicePrincipal('dms.amazonaws.com'),
          managedPolicies: [
            iam.ManagedPolicy.fromAwsManagedPolicyName(
              'service-role/AmazonDMSVPCManagementRole'
            ),
          ],
        })
      );
    }

    const instance = new dms.CfnReplicationInstance(this, 'Instance', {
      replicationInstanceIdentifier: name,
      replicationInstanceClass: resized ? 'dms.t3.medium' : 'dms.t3.small',
      allocatedStorage: 20,
      multiAz: false,
      publiclyAccessible: false,
      replicationSubnetGroupIdentifier: subnetGroup.ref,
    });

    if (resized) {
      const boom = new ssm.CfnParameter(this, 'Boom', {
        type: 'String',
        value: 'x',
        allowedPattern: '^y$',
      });
      boom.addDependency(instance);
    }
  }
}
