import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';

export class ProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'IntegBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    new cdk.CfnOutput(this, 'IntegBucketArnOutput', {
      value:
        process.env.CDKD_INTEG_CHANGE_EXPORT === '1'
          ? cdk.Fn.join('', [bucket.bucketArn, '-v2'])
          : bucket.bucketArn,
      exportName: 'IntegBucketArn',
      description:
        'Exported by Producer; imported by Consumer via Fn::ImportValue to ' +
        'exercise the strong-reference destroy refusal.',
    });

    // #9308: a second export the verify script adds and then removes, so a deploy lists it in its lock.
    if (process.env.CDKD_INTEG_RETIRING_PROBE === '1') {
      new cdk.CfnOutput(this, 'IntegRetiringProbeOutput', {
        value: bucket.bucketName,
        exportName: 'IntegRetiringProbe',
      });
    }
  }
}
