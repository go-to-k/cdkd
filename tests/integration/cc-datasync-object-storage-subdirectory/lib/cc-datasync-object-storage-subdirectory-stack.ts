import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/** covers: AWS::DataSync::LocationObjectStorage */
export class CcDatasyncObjectStorageSubdirectoryStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removed = process.env.CDKD_TEST_REMOVAL === 'true';
    const fail = process.env.CDKD_TEST_FAIL === 'true';
    const loc = new cdk.CfnResource(this, 'Loc', {
      type: 'AWS::DataSync::LocationObjectStorage',
      properties: {
        ServerHostname: 'example.com',
        BucketName: 'cdkd-integ-bucket',
        // Placeholder keys, never a credential; DataSync requires the pair together.
        AccessKey: 'cdkd-integ-placeholder',
        SecretKey: 'cdkd-integ-placeholder',
        ...(removed ? {} : { Subdirectory: '/cdkd-sub' }),
        Tags: [{ Key: 'CdkdRun', Value: id }],
      },
    });
    if (fail) {
      // Out of range on purpose (60..1209600): this create must fail after the location's update.
      const failing = new cdk.CfnResource(this, 'FailingQueue', {
        type: 'AWS::SQS::Queue',
        properties: { MessageRetentionPeriod: 10 },
      });
      failing.node.addDependency(loc);
    }
  }
}
