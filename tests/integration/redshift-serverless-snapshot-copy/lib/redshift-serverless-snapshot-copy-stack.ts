import * as cdk from 'aws-cdk-lib';
import * as rss from 'aws-cdk-lib/aws-redshiftserverless';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8557: a Redshift Serverless namespace with a snapshot copy
 * configuration. A snapshot verify.sh takes is copied to the destination
 * region, and the namespace's delete (Cloud Control's, as CloudFormation's)
 * leaves that copy there: the destroy must name it with the command that
 * deletes it.
 *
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
    // A snapshot needs a workgroup: an idle one bills nothing.
    const workgroup = new rss.CfnWorkgroup(this, 'Workgroup', {
      workgroupName: name,
      namespaceName: name,
      baseCapacity: 8,
    });
    workgroup.addDependency(namespace);
  }
}
