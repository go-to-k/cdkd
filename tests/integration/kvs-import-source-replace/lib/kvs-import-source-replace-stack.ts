import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';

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
