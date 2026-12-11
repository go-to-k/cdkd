import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as athena from 'aws-cdk-lib/aws-athena';

/**
 * Benchmark stack: Cloud Control API only.
 *
 * All 5 resources fall back to the CC API path because cdkd has no native SDK
 * provider registered for AWS::CloudWatch::Dashboard or AWS::Athena::WorkGroup
 * (AWS::SSM::Document, used here before, gained one in go-to-k/cdkd#8052).
 * Resources are independent so cdkd can provision them in parallel.
 */
export class BenchCcapiStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    for (let i = 0; i < 3; i++) {
      new cloudwatch.CfnDashboard(this, `Dashboard${i}`, {
        dashboardName: `${this.stackName}-dash-${i}`,
        dashboardBody: JSON.stringify({
          widgets: [
            {
              type: 'text',
              x: 0,
              y: 0,
              width: 6,
              height: 3,
              properties: { markdown: `Benchmark dashboard ${i}` },
            },
          ],
        }),
      });
    }

    for (let i = 0; i < 2; i++) {
      new athena.CfnWorkGroup(this, `WorkGroup${i}`, {
        name: `${this.stackName}-wg-${i}`,
        recursiveDeleteOption: true,
        workGroupConfiguration: {
          enforceWorkGroupConfiguration: false,
          publishCloudWatchMetricsEnabled: false,
          requesterPaysEnabled: false,
        },
      });
    }
  }
}
