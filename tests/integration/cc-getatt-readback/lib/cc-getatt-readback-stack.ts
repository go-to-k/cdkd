import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as pipes from 'aws-cdk-lib/aws-pipes';
import * as rg from 'aws-cdk-lib/aws-resourcegroups';

// covers: AWS::Pipes::Pipe
export class CcGetattReadbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'Bucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const ap = new s3.CfnAccessPoint(this, 'Ap', {
      bucket: bucket.bucketName,
      // A rename replaces the access point on a plain deploy: it holds no data.
      name: process.env.CDKD_TEST_UPDATE === 'rename' ? 'cdkd-ccgar-ap2' : 'cdkd-ccgar-ap',
    });

    const src = new sqs.Queue(this, 'Src');
    const tgt = new sqs.Queue(this, 'Tgt');
    const pipeRole = new iam.Role(this, 'PipeRole', {
      assumedBy: new iam.ServicePrincipal('pipes.amazonaws.com'),
    });
    src.grantConsumeMessages(pipeRole);
    tgt.grantSendMessages(pipeRole);
    const pipe = new pipes.CfnPipe(this, 'Pipe', {
      name: 'cdkd-ccgar-pipe',
      roleArn: pipeRole.roleArn,
      source: src.queueArn,
      target: tgt.queueArn,
    });

    const group = new rg.CfnGroup(this, 'Rg', {
      name: 'cdkd-ccgar-rg',
      resourceQuery: {
        type: 'TAG_FILTERS_1_0',
        query: {
          resourceTypeFilters: ['AWS::AllSupported'],
          tagFilters: [{ key: 'cdkd-integ', values: ['cc-getatt-readback'] }],
        },
      },
    });

    new cdk.CfnOutput(this, 'PipeArn', { value: pipe.attrArn });
    new cdk.CfnOutput(this, 'ApArn', { value: ap.attrArn });
    new cdk.CfnOutput(this, 'ApAlias', { value: ap.attrAlias });
    new cdk.CfnOutput(this, 'RgArn', { value: group.attrArn });
    new cdk.CfnOutput(this, 'BucketName', { value: bucket.bucketName });
  }
}
