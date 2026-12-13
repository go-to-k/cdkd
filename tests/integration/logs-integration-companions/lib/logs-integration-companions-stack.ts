import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8232: an `AWS::Logs::Integration` of type OPENSEARCH makes
 * CloudWatch Logs create an OpenSearch Serverless collection, four policies
 * and a direct-query data source on the user's behalf. Deleting the
 * integration leaves them all (CloudFormation's delete too), so cdkd names
 * each with its delete command after the delete.
 *
 * `CDKD_TEST_REMOVE=true` drops the integration from the template (the
 * template-removal delete path); the role stays.
 *
 * covers: AWS::Logs::Integration
 */
export class LogsIntegrationCompanionsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const role = new iam.Role(this, 'DataSourceRole', {
      assumedBy: new iam.CompositePrincipal(
        new iam.ServicePrincipal('logs.amazonaws.com'),
        new iam.ServicePrincipal('directquery.opensearchservice.amazonaws.com')
      ),
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['aoss:APIAccessAll', 'logs:StartQuery', 'logs:GetQueryResults', 'logs:DescribeLogGroups'],
        resources: ['*'],
      })
    );

    if (process.env.CDKD_TEST_REMOVE !== 'true') {
      new logs.CfnIntegration(this, 'Integration', {
        // verify.sh names it per run, so its cleanup deletes only its own.
        integrationName: process.env.CDKD_TEST_INTEGRATION_NAME ?? 'cdkd-integ-logs-int',
        integrationType: 'OPENSEARCH',
        resourceConfig: {
          openSearchResourceConfig: {
            dataSourceRoleArn: role.roleArn,
            dashboardViewerPrincipals: [`arn:aws:iam::${this.account}:root`],
            retentionDays: 30,
          },
        },
      });
    }
  }
}
