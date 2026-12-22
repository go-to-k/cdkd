import * as cdk from 'aws-cdk-lib';
import * as rss from 'aws-cdk-lib/aws-redshiftserverless';
import type { Construct } from 'constructs';

/**
 * covers: AWS::RedshiftServerless::Namespace
 * covers: AWS::RedshiftServerless::Workgroup
 */
export class RedshiftServerlessSnapshotCopyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const runId = process.env.CDKD_INTEG_RUN_ID ?? 'local';
    const destination = process.env.CDKD_TEST_COPY_REGION ?? 'us-west-2';
    const name = `cdkd-rssc-${runId}`;
    const namespace = new rss.CfnNamespace(this, 'Namespace', {
      namespaceName: name,
      snapshotCopyConfigurations: [{ destinationRegion: destination, snapshotRetentionPeriod: 1 }],
    });
    namespace.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // A snapshot needs a workgroup; an idle one bills nothing.
    const workgroup = new rss.CfnWorkgroup(this, 'Workgroup', {
      workgroupName: name,
      namespaceName: name,
      baseCapacity: 8,
    });
    workgroup.addDependency(namespace);
  }
}
