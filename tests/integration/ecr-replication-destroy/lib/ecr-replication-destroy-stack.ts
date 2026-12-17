import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import type { Construct } from 'constructs';

/**
 * covers: AWS::ECR::ReplicationConfiguration
 * covers: AWS::ECR::Repository
 *
 * go-to-k/cdkd#8546: a registry replication rule (filtered to this run's
 * `cdkd-integ-<run>` prefix) copying into a second region. ECR creates the
 * destination repository on the first replicated push; deleting the
 * configuration leaves it. The configuration depends on the source
 * repository, so the destroy deletes it first, while the repository it
 * reads still exists.
 *
 * A replication configuration is REGISTRY-WIDE (one per account and region):
 * verify.sh refuses to deploy unless the region's configuration is empty.
 */
export class EcrReplicationDestroyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const run = process.env.CDKD_INTEG_RUN_ID ?? 'local';
    const destination = process.env.CDKD_TEST_ECR_DEST ?? 'us-west-2';
    const repo = new ecr.CfnRepository(this, 'Source', {
      repositoryName: `cdkd-integ-${run}/app`,
      emptyOnDelete: true,
    });
    const replication = new ecr.CfnReplicationConfiguration(this, 'Replication', {
      replicationConfiguration: {
        rules: [
          {
            destinations: [{ region: destination, registryId: this.account }],
            repositoryFilters: [{ filter: `cdkd-integ-${run}`, filterType: 'PREFIX_MATCH' }],
          },
        ],
      },
    });
    replication.addDependency(repo);
  }
}
