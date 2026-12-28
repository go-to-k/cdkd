import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as schemas from 'aws-cdk-lib/aws-eventschemas';
import * as ssm from 'aws-cdk-lib/aws-ssm';

// `Ref` of the registry is its ARN, so the physical id is a wrong value for `RegistryName`.
export class CcGetattUnreadStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const registry = new schemas.CfnRegistry(this, 'Registry', { registryName: 'cdkd-ccgar-reg' });
    new ssm.StringParameter(this, 'Reader', {
      parameterName: '/cdkd-ccgar/registry-name',
      stringValue: registry.attrRegistryName,
    });
  }
}
