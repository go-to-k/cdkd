import * as cdk from 'aws-cdk-lib';
import * as opensearch from 'aws-cdk-lib/aws-opensearchservice';
import { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8708: an `AWS::OpenSearchService::Application` reads back
 * `IamIdentityCenterOptions` with empty ARNs. Every Cloud Control update
 * removed them up front (#8078), and the handler refuses that as "Invalid
 * update request", so removing `Tags` failed where CloudFormation's update
 * completes.
 *
 * `CDKD_TEST_UPDATE=no-tags` removes `Tags`.
 */
export class OpenSearchApplicationTagsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new opensearch.CfnApplication(this, 'App', {
      name: 'cdkd-os-app-tags',
      appConfigs: [{ key: 'opensearchDashboards.dashboardAdmin.users', value: 'admin' }],
      ...(process.env.CDKD_TEST_UPDATE === 'no-tags' ? {} : { tags: [{ key: 'k1', value: 'v1' }] }),
    });
  }
}
