import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';

/**
 * go-to-k/cdkd#8047: an `AWS::CloudFront::KeyValueStore` created with an
 * `ImportSource`, then deployed without it.
 *
 * The registry schema leaves `ImportSource` mutable, but CloudFormation plans
 * a replacement on it (and fails it, since the required `Name` is kept). cdkd
 * used to send the removal as an in-place Cloud Control update that AWS
 * applied as a no-op, exiting 0. It now plans the replacement, which the
 * stateful-type guard refuses before any AWS call.
 *
 * The import object is created by `verify.sh` outside the stack and passed in
 * `CDKD_KVS_SOURCE_ARN`; `CDKD_TEST_PHASE=drop` removes the property.
 */
export class KvsImportSourceReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const sourceArn = process.env.CDKD_KVS_SOURCE_ARN;
    if (!sourceArn) throw new Error('CDKD_KVS_SOURCE_ARN is required');
    const drop = process.env.CDKD_TEST_PHASE === 'drop';

    const kvs = new cloudfront.CfnKeyValueStore(this, 'Kvs', {
      name: `${this.stackName}-kvs`,
      comment: 'cdkd #8047',
      importSource: drop ? undefined : { sourceType: 'S3', sourceArn },
    });

    new cdk.CfnOutput(this, 'KvsId', { value: kvs.attrId });
  }
}
