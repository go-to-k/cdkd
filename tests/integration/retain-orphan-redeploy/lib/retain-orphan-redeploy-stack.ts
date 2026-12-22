import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class RetainOrphanRedeployStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const role = new iam.Role(this, 'OrphanedRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Resource whose cdkd-generated name the redeploy collides with',
    });
    role.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'RoleName', { value: role.roleName });
  }
}

export class RetainOrphanAdoptStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env['CDKD_TEST_ADOPT'] ?? 'fixed';

    const role = new iam.Role(this, 'AdoptedRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      description: 'Retain resource the rollback orphans and the next deploy leaves alone',
    });
    role.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    // SQS accepts 60..1209600, so 1 is invalid. L1 so the bad value reaches AWS instead of failing
    // at synth.
    const queue = new sqs.CfnQueue(this, 'Gate', {
      messageRetentionPeriod: mode === 'fail' ? 1 : 60,
    });
    // The role must exist before the queue fails, or the rollback has nothing to orphan.
    queue.node.addDependency(role);

    if (mode === 'fixed') {
      const kept = new sns.CfnTopic(this, 'KeptTopic', {});
      kept.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    }

    new cdk.CfnOutput(this, 'AdoptedRoleName', { value: role.roleName });
  }
}

export class RetainOrphanResourceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env['CDKD_TEST_ORPHAN_RESOURCE'] ?? 'with';

    let value = 'detached';
    if (mode === 'with') {
      const queue = new sqs.Queue(this, 'DetachedQueue', {
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      value = queue.queueUrl;
      new cdk.CfnOutput(this, 'DetachedQueueName', { value: queue.queueName });
    }

    const keeper = new ssm.StringParameter(this, 'Keeper', { stringValue: value });
    keeper.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
