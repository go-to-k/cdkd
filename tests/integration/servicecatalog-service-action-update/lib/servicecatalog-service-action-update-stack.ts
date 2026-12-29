import * as cdk from 'aws-cdk-lib';
import * as servicecatalog from 'aws-cdk-lib/aws-servicecatalog';
import { Construct } from 'constructs';

/**
 * CDKD_TEST_DESCRIPTION: the description of the action. Its definition declares no `AssumeRole`,
 * so Service Catalog reads back a fourth entry without the `Value` the resource schema requires.
 * covers: AWS::ServiceCatalog::ServiceAction
 */
export class ServiceCatalogServiceActionUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const runId = process.env.CDKD_TEST_RUN_ID ?? 'standalone';

    new servicecatalog.CfnServiceAction(this, 'RestartInstance', {
      name: `cdkd-integ-restart-${runId}`,
      description: process.env.CDKD_TEST_DESCRIPTION ?? 'first',
      definitionType: 'SSM_AUTOMATION',
      definition: [
        { key: 'Name', value: 'AWS-RestartEC2Instance' },
        { key: 'Version', value: '1' },
        { key: 'Parameters', value: JSON.stringify([{ Name: 'InstanceId', Type: 'TARGET' }]) },
      ],
    });
  }
}
