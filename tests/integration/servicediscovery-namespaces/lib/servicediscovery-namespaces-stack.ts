import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';

export class ServiceDiscoveryNamespacesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('Project', 'cdkd');
    cdk.Tags.of(this).add('Example', 'servicediscovery-namespaces');

    const removal = process.env.CDKD_TEST_REMOVAL === 'true';

    const httpNamespace = new servicediscovery.CfnHttpNamespace(this, 'HttpNamespace', {
      name: 'cdkd-integ-http-ns',
      ...(removal ? {} : { description: 'cdkd integ HTTP namespace' }),
      tags: [{ key: 'env', value: 'integ' }],
    });

    const publicDnsNamespace = new servicediscovery.CfnPublicDnsNamespace(
      this,
      'PublicDnsNamespace',
      {
        // Not *.example.com: Route 53 rejects hosted zones for AWS-reserved domains
        // (InvalidDomainName).
        name: 'cdkd-integ-ns.cdkd-integ-test.com',
        ...(removal
          ? {}
          : {
              description: 'cdkd integ public DNS namespace',
              properties: {
                dnsProperties: {
                  soa: { ttl: 90 },
                },
              },
            }),
        tags: [{ key: 'env', value: 'integ' }],
      }
    );

    new cdk.CfnOutput(this, 'HttpNamespaceId', {
      value: httpNamespace.attrId,
      description: 'Cloud Map HttpNamespace Id',
    });
    new cdk.CfnOutput(this, 'HttpNamespaceArn', {
      value: httpNamespace.attrArn,
      description: 'Cloud Map HttpNamespace Arn',
    });
    new cdk.CfnOutput(this, 'PublicDnsNamespaceId', {
      value: publicDnsNamespace.attrId,
      description: 'Cloud Map PublicDnsNamespace Id',
    });
    new cdk.CfnOutput(this, 'PublicDnsNamespaceHostedZoneId', {
      value: publicDnsNamespace.attrHostedZoneId,
      description: 'Route 53 public hosted zone created for the PublicDnsNamespace',
    });
  }
}
