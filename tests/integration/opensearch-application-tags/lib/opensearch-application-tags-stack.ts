import * as cdk from 'aws-cdk-lib';
import * as opensearch from 'aws-cdk-lib/aws-opensearchservice';
import { Construct } from 'constructs';

export class OpenSearchApplicationTagsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new opensearch.CfnApplication(this, 'App', {
      name: 'cdkd-os-app-tags',
      appConfigs: [{ key: 'opensearchDashboards.dashboardAdmin.users', value: 'admin' }],
      ...(process.env.CDKD_TEST_UPDATE === 'no-tags' ? {} : { tags: [{ key: 'k1', value: 'v1' }] }),
    });
    // go-to-k/cdkd#9103: no AppConfigs, so AWS refuses a request that touches the empty list.
    new opensearch.CfnApplication(this, 'Bare', {
      name: 'cdkd-os-app-bare',
      tags: [{ key: 'k1', value: process.env.CDKD_TEST_UPDATE === 'no-tags' ? 'v2' : 'v1' }],
    });
  }
}
