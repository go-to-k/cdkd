import * as cdk from 'aws-cdk-lib';
import * as aps from 'aws-cdk-lib/aws-aps';
import type { Construct } from 'constructs';

/** No WorkspaceConfiguration: the settings under test must stay undeclared. */
export class ApsWorkspaceLateDefaultStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new aps.CfnWorkspace(this, 'Ws', { alias: `${this.stackName}-ws` });
  }
}
