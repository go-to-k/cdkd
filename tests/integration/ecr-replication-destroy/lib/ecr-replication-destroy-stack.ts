import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import type { Construct } from 'constructs';

/**
 * A replication configuration is registry-wide. It must depend on the source repo so the destroy
 * deletes it first.
 * covers: AWS::ECR::ReplicationConfiguration
 * covers: AWS::ECR::Repository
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
