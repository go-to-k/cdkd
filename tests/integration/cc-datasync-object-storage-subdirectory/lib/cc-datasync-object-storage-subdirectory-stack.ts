import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * covers: AWS::DataSync::LocationObjectStorage
 *
 * An agentless object storage location (no agent, no network reach: DataSync
 * stores the location without contacting the host). Phase 2 removes the
 * write-only Subdirectory. CloudFormation completes that update and AWS keeps
 * the subdirectory in the location URI (#8040 batch 11); cdkd leaves the key
 * out of the Cloud Control patch and completes too.
 *
 * Phase 1b (CDKD_TEST_FAIL) removes it beside a queue that fails after the
 * location's update, so the rollback reverts the omitted removal.
 */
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
      // Out of range (60..1209600): the create fails after the location's update.
      const failing = new cdk.CfnResource(this, 'FailingQueue', {
        type: 'AWS::SQS::Queue',
        properties: { MessageRetentionPeriod: 10 },
      });
      failing.node.addDependency(loc);
    }
  }
}
