import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as dsql from 'aws-cdk-lib/aws-dsql';

/**
 * DSQL's API turns deletion protection ON by default, which would block destroy.
 * covers: AWS::DSQL::Cluster (single-Region, and multi-Region in PENDING_SETUP)
 */
export class DsqlStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const phase = update ? 'two' : 'one';

    const cluster = new dsql.CfnCluster(this, 'Cluster', {
      deletionProtectionEnabled: update,
      tags: [
        { key: 'cdkd-integ', value: 'dsql' },
        { key: 'phase', value: phase },
      ],
    });

    // Unchanged `MultiRegionProperties` (write-only) must stay out of the patch: re-sending it
    // makes the handler call UpdateCluster again.
    const region = process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1';
    const multiRegion = new dsql.CfnCluster(this, 'MultiRegionCluster', {
      deletionProtectionEnabled: false,
      multiRegionProperties: { witnessRegion: region === 'us-west-2' ? 'us-east-2' : 'us-west-2' },
      tags: [
        { key: 'cdkd-integ', value: 'dsql' },
        { key: 'phase', value: phase },
      ],
    });
    multiRegion.addPropertyOverride('MultiRegionProperties.MultiRegionEnabled', true);

    new cdk.CfnOutput(this, 'ClusterId', { value: cluster.ref });
    new cdk.CfnOutput(this, 'ClusterArn', { value: cluster.attrResourceArn });
    new cdk.CfnOutput(this, 'MultiRegionClusterId', { value: multiRegion.ref });
  }
}
