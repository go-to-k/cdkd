import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';

/** covers: AWS::ServiceDiscovery::HttpNamespace, AWS::ServiceDiscovery::Service */
export class ServiceDiscoveryHttpNamespaceUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const namespace = new servicediscovery.CfnHttpNamespace(this, 'Namespace', {
      name: `${this.stackName}-ns`,
    });
    const service = new servicediscovery.CfnService(this, 'Service', {
      name: 'api',
      namespaceId: namespace.attrId,
      description: update ? 'description-b' : 'description-a',
    });
    service.overrideLogicalId('HttpService');

    new cdk.CfnOutput(this, 'NamespaceId', { value: namespace.attrId });
  }
}
