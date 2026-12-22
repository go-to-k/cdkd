import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** The A and B settings must differ, so the check can tell a rollback restored B's. */
export class HeldKeyRenameStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const g = modes.includes('rename') ? 'B' : 'A';
    const settings =
      g === 'A'
        ? { retries: 1, timeZone: 'UTC', acl: 'AclX' }
        : { retries: 2, timeZone: 'Asia/Tokyo', acl: 'AclY' };

    const role = new iam.Role(this, 'FnRole', {
      roleName: `${id}-fn-role`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    const fn = new lambda.CfnFunction(this, 'Fn', {
      functionName: `${id}-fn`,
      runtime: 'nodejs22.x',
      handler: 'index.handler',
      role: role.roleArn,
      code: { zipFile: 'exports.handler = async () => ({ ok: true });' },
    });
    fn.node.addDependency(role);
    const eic = new lambda.CfnEventInvokeConfig(this, `Eic${g}`, {
      functionName: fn.ref,
      qualifier: '$LATEST',
      maximumRetryAttempts: settings.retries,
    });

    const det = new cloudwatch.CfnAnomalyDetector(this, `Det${g}`, {
      namespace: id,
      metricName: 'Probe',
      stat: 'Average',
      configuration: { metricTimeZone: settings.timeZone },
    });

    const user = new iam.CfnUser(this, 'User', { userName: `${id}-user` });
    const group = new iam.CfnGroup(this, 'Group', { groupName: `${id}-group` });
    const add = new iam.CfnUserToGroupAddition(this, `Add${g}`, {
      groupName: group.ref,
      users: [user.ref],
    });

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.77.0.0/16',
      tags: [{ key: 'Name', value: `${id}-vpc` }],
    });
    const subnet = new ec2.CfnSubnet(this, 'Subnet', {
      vpcId: vpc.ref,
      cidrBlock: '10.77.1.0/24',
      tags: [{ key: 'Name', value: `${id}-subnet` }],
    });
    const acls = {
      AclX: new ec2.CfnNetworkAcl(this, 'AclX', {
        vpcId: vpc.ref,
        tags: [{ key: 'Name', value: `${id}-acl-x` }],
      }),
      AclY: new ec2.CfnNetworkAcl(this, 'AclY', {
        vpcId: vpc.ref,
        tags: [{ key: 'Name', value: `${id}-acl-y` }],
      }),
    };
    const assoc = new ec2.CfnSubnetNetworkAclAssociation(this, `Assoc${g}`, {
      subnetId: subnet.ref,
      networkAclId: modes.includes('move') ? acls.AclX.ref : acls[settings.acl as keyof typeof acls].ref,
    });

    // allow-mode-gated-drop: the queue always fails to create, so the next ACL update has no queue to remove.
    if (modes.includes('fail')) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 1 });
      failing.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
      for (const dep of [eic, det, add, assoc]) failing.addDependency(dep);
    }
  }
}
