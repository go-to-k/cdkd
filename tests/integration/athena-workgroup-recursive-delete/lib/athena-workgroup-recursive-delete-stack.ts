import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as athena from 'aws-cdk-lib/aws-athena';
import * as s3 from 'aws-cdk-lib/aws-s3';

/**
 * Integ probe for an Athena workgroup's write-only `RecursiveDeleteOption`
 * on the delete (go-to-k/cdkd#7514, recurrence of #5875).
 *
 * covers: AWS::Athena::WorkGroup
 * covers: AWS::S3::Bucket
 *
 * The workgroups go through Cloud Control, whose `DeleteResource` sends only
 * the identifier, so the option never reached the handler: a workgroup
 * holding a named query failed `WorkGroup ... is not empty` on removal and on
 * destroy. verify.sh uses `Removed` and `Destroyed` (a named query and a
 * finished query execution each), then removes `Removed` from the template
 * (CDKD_TEST_REMOVAL=true) and destroys the stack. `Plain` declares no option
 * and is never used: the control that stays on the Cloud Control delete.
 */
export class AthenaWorkgroupRecursiveDeleteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';

    const results = new s3.Bucket(this, 'ResultsBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const configuration = (prefix: string) => ({
      resultConfiguration: { outputLocation: `s3://${results.bucketName}/${prefix}/` },
    });

    if (!removal) {
      new athena.CfnWorkGroup(this, 'Removed', {
        name: `${this.stackName}-removed`,
        recursiveDeleteOption: true,
        workGroupConfiguration: configuration('removed'),
      });
    }
    new athena.CfnWorkGroup(this, 'Destroyed', {
      name: `${this.stackName}-destroyed`,
      recursiveDeleteOption: true,
      workGroupConfiguration: configuration('destroyed'),
    });
    new athena.CfnWorkGroup(this, 'Plain', {
      name: `${this.stackName}-plain`,
      workGroupConfiguration: configuration('plain'),
    });

    new cdk.CfnOutput(this, 'ResultsBucketName', { value: results.bucketName });
  }
}
