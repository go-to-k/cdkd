import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';
import type { Construct } from 'constructs';

/**
 * An S3 bucket created OUTSIDE the stack (by `verify.sh`), given an event
 * notification through `Bucket.fromBucketName(...).addEventNotification`:
 * CDK synthesizes an unmanaged `Custom::S3BucketNotifications`, whose handler
 * writes its rule next to whatever else the bucket holds, Id
 * `<StackId>-<hash>` (issue #7491). The function logs each object key it is
 * told about, so `verify.sh` can tell that a notification was delivered.
 *
 * covers: Custom::S3BucketNotifications
 * covers: AWS::Lambda::Function
 * covers: AWS::Lambda::Permission
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::Policy
 */
export class ExportImportedBucketNotificationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucketName = process.env['CDKD_INTEG_NOTIF_BUCKET'];
    if (!bucketName) {
      throw new Error('CDKD_INTEG_NOTIF_BUCKET must name the bucket verify.sh created');
    }

    const fn = new lambda.Function(this, 'Fn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        "exports.handler = async (e) => { for (const r of e.Records || []) console.log('CDKD_NOTIF_KEY ' + r.s3.object.key); return {}; };"
      ),
    });

    s3.Bucket.fromBucketName(this, 'Shared', bucketName).addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(fn),
      { prefix: 'in/' }
    );

    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
  }
}
