import * as cdk from 'aws-cdk-lib';
import * as athena from 'aws-cdk-lib/aws-athena';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

export class RollbackLeftoverSettingsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // All fail. `own` fails only the interface's own update. The first changes a declared property of the older resources; the second also adds
    // settings v1 leaves to AWS, and fails on the bucket's own update.
    const step = process.env.ROLLBACK_LEFTOVER_FAIL;
    const suffix = process.env.NAME_SUFFIX ?? 'local';
    const fail = step === 'second';
    const own = step === 'own';
    const changed = step === 'first' || fail;

    // Cloud Control: nested members.
    const check = new route53.CfnHealthCheck(this, 'Check', {
      healthCheckConfig: {
        type: 'HTTP',
        fullyQualifiedDomainName: `cdkd-rb-leftover-${suffix}.example.com`,
        port: changed ? 81 : 80,
        requestInterval: 30,
        disabled: true,
        ...(fail && { inverted: true, failureThreshold: 5, resourcePath: '/h' }),
      },
    });

    // Cloud Control: top-level properties.
    const pool = new cognito.CfnUserPool(this, 'Pool', { userPoolName: `${this.stackName}-pool-${suffix}` });
    const client = new cognito.CfnUserPoolClient(this, 'Client', {
      userPoolId: pool.ref,
      clientName: changed ? 'two' : 'one',
      ...(fail && { enableTokenRevocation: false, refreshTokenValidity: 2 }),
    });

    // SDK provider: an attribute list.
    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.67.0.0/24',
      tags: [{ key: 'Name', value: `${this.stackName}-vpc-${suffix}` }],
    });
    const group = new elbv2.CfnTargetGroup(this, 'Group', {
      name: `cdkd-rb-leftover-${suffix}`,
      port: 80,
      protocol: 'HTTP',
      targetType: 'ip',
      vpcId: vpc.ref,
      healthCheckPath: changed ? '/two' : '/one',
      ...(fail && {
        targetGroupAttributes: [{ key: 'deregistration_delay.timeout_seconds', value: '17' }],
      }),
    });

    // SDK provider: the failing deploy declares what AWS holds already, and the revert resets it.
    const workGroup = new athena.CfnWorkGroup(this, 'WorkGroup', {
      name: `cdkd-rb-leftover-${suffix}`,
      recursiveDeleteOption: true,
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true,
        ...(fail && { publishCloudWatchMetricsEnabled: false }),
      },
    });

    // Cloud Control: a removal AWS refuses.
    const subnet = new ec2.CfnSubnet(this, 'Subnet', { vpcId: vpc.ref, cidrBlock: '10.67.0.0/28' });
    const networkInterface = new ec2.CfnNetworkInterface(this, 'Interface', {
      subnetId: subnet.ref,
      ...((fail || own) && { sourceDestCheck: false }),
      // EC2 refuses the group, so whether it applied the other setting first is up to the handler.
      ...(own && { groupSet: ['sg-invalid'] }),
    });

    // The revert puts both back, so the rollback names neither.
    const topic = new sns.CfnTopic(this, 'Topic', {
      topicName: `cdkd-rb-leftover-${suffix}`,
      ...(fail && { tracingConfig: 'Active' }),
    });
    const secret = new secretsmanager.CfnSecret(this, 'Secret', {
      name: `cdkd-rb-leftover-${suffix}`,
      ...(fail && { description: 'added' }),
    });

    // Its own update fails: S3 refuses the ACL, and may or may not have applied the ownership first.
    const bucket = new s3.CfnBucket(this, 'Bucket', {
      ...(fail && {
        ownershipControls: { rules: [{ objectOwnership: 'ObjectWriter' }] },
        accessControl: 'LogDeliveryWrite',
      }),
    });
    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    cdk.Tags.of(bucket).add('cdkd-integ', `rb-leftover-${suffix}`);
    if (fail) {
      for (const resource of [check, client, group, workGroup, networkInterface, topic, secret]) {
        bucket.addDependency(resource);
      }
    }

    if (step === 'first') {
      const bad = new ssm.CfnParameter(this, 'Bad', {
        type: 'String',
        value: 'not-a-number',
        allowedPattern: '^[0-9]+$',
      });
      for (const resource of [check, client, group]) bad.addDependency(resource);
    }

    new cdk.CfnOutput(this, 'CheckId', { value: check.ref });
    new cdk.CfnOutput(this, 'PoolId', { value: pool.ref });
    new cdk.CfnOutput(this, 'ClientId', { value: client.ref });
    new cdk.CfnOutput(this, 'GroupArn', { value: group.ref });
    new cdk.CfnOutput(this, 'WorkGroupName', { value: workGroup.ref });
    new cdk.CfnOutput(this, 'InterfaceId', { value: networkInterface.ref });
    new cdk.CfnOutput(this, 'TopicArn', { value: topic.ref });
    new cdk.CfnOutput(this, 'SecretArn', { value: secret.ref });
    new cdk.CfnOutput(this, 'BucketName', { value: bucket.ref });
  }
}
