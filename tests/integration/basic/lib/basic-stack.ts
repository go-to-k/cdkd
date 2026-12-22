import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class BasicStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'ExampleBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
      versioned: true,
      lifecycleRules: [
        {
          transitions: [
            {
              storageClass: s3.StorageClass.INFREQUENT_ACCESS,
              transitionAfter: cdk.Duration.days(30),
            },
          ],
          expiration: cdk.Duration.days(90),
        },
      ],
      cors: [
        {
          allowedMethods: [s3.HttpMethods.GET],
          allowedOrigins: ['*'],
          allowedHeaders: ['*'],
        },
      ],
    });

    cdk.Tags.of(bucket).add('Environment', 'Test');
    cdk.Tags.of(bucket).add('Project', 'cdkd');

    if (process.env.CDKD_TEST_UPDATE === 'true') {
      cdk.Tags.of(bucket).add('UpdateTest', 'true');
    }

    new ssm.CfnDocument(this, 'TestDocument', {
      content: {
        schemaVersion: '2.2',
        description: 'Test SSM document for cdkd',
        mainSteps: [{
          action: 'aws:runShellScript',
          name: 'test',
          inputs: { runCommand: ['echo "hello"'] },
        }],
      },
      documentType: 'Command',
      name: `${this.stackName}-test-doc`,
    });

    new cdk.CfnOutput(this, 'BucketName', {
      value: bucket.bucketName,
      description: 'Name of the S3 bucket',
    });

    new cdk.CfnOutput(this, 'BucketArn', {
      value: bucket.bucketArn,
      description: 'ARN of the S3 bucket',
    });

    // 9999999 is deliberately out of range (max 1209600) so CreateQueue fails and triggers
    // rollback.
    if (process.env.CDKD_TEST_FAIL === 'true') {
      new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
    }
  }
}
