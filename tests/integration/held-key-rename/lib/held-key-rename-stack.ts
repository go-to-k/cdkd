import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7372: four SDK-routed types whose create lands on a key another
 * record of the stack holds, renamed (a construct moved gets a new logical
 * id, created before the old one is deleted):
 *
 *   - AWS::Lambda::EventInvokeConfig     PutFunctionEventInvokeConfig upserts
 *                                        the function's $LATEST configuration
 *   - AWS::CloudWatch::AnomalyDetector   PutAnomalyDetector upserts the model
 *                                        of a metric descriptor
 *   - AWS::IAM::UserToGroupAddition      AddUserToGroup succeeds for a member
 *   - AWS::EC2::SubnetNetworkAclAssociation  the replace moves the subnet
 *                                        whatever association it is on
 *
 * The A and B records declare DIFFERENT settings (retries, time zone, ACL),
 * so a rollback that deletes the A creates must put the B settings back.
 *
 * CDKD_TEST_UPDATE (comma-separated modes):
 *   (unset)     ids EicA / DetA / AddA / AssocA
 *   rename      ids EicB / DetB / AddB / AssocB
 *   back,fail   ids A again, plus a queue whose create always fails
 *               (out-of-range MessageRetentionPeriod), created after the
 *               four, so the deploy rolls the A creates back.
 */
export class HeldKeyRenameStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const g = modes.includes('rename') ? 'B' : 'A';
    const settings =
      g === 'A'
        ? { retries: 1, timeZone: 'UTC', acl: 'AclX' }
        : { retries: 2, timeZone: 'Asia/Tokyo', acl: 'AclY' };

    // Lambda function + its $LATEST EventInvokeConfig.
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

    // An anomaly detector on a metric of the stack's own namespace.
    const det = new cloudwatch.CfnAnomalyDetector(this, `Det${g}`, {
      namespace: id,
      metricName: 'Probe',
      stat: 'Average',
      configuration: { metricTimeZone: settings.timeZone },
    });

    // A user in a group.
    const user = new iam.CfnUser(this, 'User', { userName: `${id}-user` });
    const group = new iam.CfnGroup(this, 'Group', { groupName: `${id}-group` });
    const add = new iam.CfnUserToGroupAddition(this, `Add${g}`, {
      groupName: group.ref,
      users: [user.ref],
    });

    // A subnet associated with one of two custom network ACLs (no NAT, no IGW).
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
    // After phase 3 the B record's association id is one the rollback's
    // replace retired (go-to-k/cdkd#7395), so its destroy delete leaves the
    // subnet on ACL Y: the subnet is deleted before the ACLs, which frees them.
    subnet.addDependency(acls.AclX);
    subnet.addDependency(acls.AclY);
    const assoc = new ec2.CfnSubnetNetworkAclAssociation(this, `Assoc${g}`, {
      subnetId: subnet.ref,
      networkAclId: acls[settings.acl as keyof typeof acls].ref,
    });

    if (modes.includes('fail')) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 1 });
      failing.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
      for (const dep of [eic, det, add, assoc]) failing.addDependency(dep);
    }
  }
}
