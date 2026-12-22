import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/** covers: AWS::SSM::Parameter */
export class RollbackAttributeOnlyRevertStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const flipped = process.env.CDKD_TEST_UPDATE === 'true';

    const kept = new ssm.StringParameter(this, 'Kept', {
      parameterName: `/${this.stackName}/kept`,
      stringValue: 'kept',
    });
    kept.applyRemovalPolicy(flipped ? cdk.RemovalPolicy.DESTROY : cdk.RemovalPolicy.RETAIN);

    const dropped = new ssm.StringParameter(this, 'Dropped', {
      parameterName: `/${this.stackName}/dropped`,
      stringValue: 'dropped',
    });
    dropped.applyRemovalPolicy(flipped ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY);

    if (flipped) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing`,
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(kept);
      failing.node.addDependency(dropped);
    }
  }
}
