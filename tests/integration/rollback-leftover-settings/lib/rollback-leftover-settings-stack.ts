import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

export class RollbackLeftoverSettingsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Both fail. The first changes a declared property of each resource; the second also adds
    // settings v1 leaves to AWS.
    const step = process.env.ROLLBACK_LEFTOVER_FAIL;
    const suffix = process.env.NAME_SUFFIX ?? 'local';
    const fail = step === 'second';
    const changed = step !== undefined;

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

    if (changed) {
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
  }
}
