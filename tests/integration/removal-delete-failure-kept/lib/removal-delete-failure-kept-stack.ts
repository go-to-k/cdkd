import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

export class RemovalDeleteFailureKeptStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removed = process.env.CDKD_TEST_UPDATE === 'true';

    new sqs.Queue(this, 'Main', {
      visibilityTimeout: cdk.Duration.seconds(removed ? 60 : 30),
    });

    const probe = new ssm.CfnParameter(this, 'Probe', {
      name: `${this.stackName}-probe`,
      type: 'String',
      value: 'probe',
    });

    if (!removed) {
      const anchor = new sqs.Queue(this, 'Anchor');
      const bucket = new s3.Bucket(this, 'Data', {
        bucketName: `cdkd-removal-kept-${this.account}-${this.region}`,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      bucket.node.addDependency(anchor);
      new sqs.Queue(this, 'Doomed');
    }

    if (process.env.CDKD_TEST_OUTPUT_FAIL === 'true') {
      // Low-level getAtt, so synth does not reject the nonexistent attribute.
      new cdk.CfnOutput(this, 'BadOutput', {
        value: cdk.Fn.getAtt(probe.logicalId, 'BogusName').toString(),
      });
    }
  }
}
