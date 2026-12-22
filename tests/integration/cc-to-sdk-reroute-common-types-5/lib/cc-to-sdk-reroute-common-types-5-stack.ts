import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';

/**
 * Consecutive deploys must declare different values: a NO_CHANGE resource is never provisioned, so
 * cannot flip.
 */
const VALUE_BY_PHASE: Record<string, 'a' | 'b'> = {
  base: 'a',
  seed: 'b',
  pinned: 'a',
  flip: 'b',
};

/**
 * AWS refuses UpdateService in an HTTP namespace, so that service changes only Tags.
 * covers: AWS::ServiceDiscovery::Service
 */
export class CcToSdkRerouteCommonTypes5Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const value = VALUE_BY_PHASE[process.env.CDKD_TEST_PHASE ?? 'base'] ?? 'a';
    const phase = `phase-${value}`;
    const fixed = (resource: cdk.CfnResource, logicalId: string): void => {
      resource.overrideLogicalId(logicalId);
    };

    const hostVpc = new ec2.CfnVPC(this, 'HostVpc', {
      cidrBlock: '10.46.0.0/24',
      enableDnsHostnames: true,
      enableDnsSupport: true,
    });
    const dnsNamespace = new servicediscovery.CfnPrivateDnsNamespace(this, 'DnsNamespace', {
      name: 'cdkd-reroute-common-types-5.internal',
      vpc: hostVpc.ref,
    });
    const httpNamespace = new servicediscovery.CfnHttpNamespace(this, 'HttpNamespace', {
      name: `${this.stackName}-ns`,
    });

    fixed(
      new servicediscovery.CfnService(this, 'DnsService', {
        name: 'dns-svc',
        namespaceId: dnsNamespace.attrId,
        dnsConfig: { dnsRecords: [{ type: 'A', ttl: 60 }] },
        description: phase,
      }),
      'RerouteDnsService'
    );

    fixed(
      new servicediscovery.CfnService(this, 'HttpService', {
        name: 'http-svc',
        namespaceId: httpNamespace.attrId,
        tags: [{ key: 'cdkd-phase', value: phase }],
      }),
      'RerouteHttpService'
    );

    new cdk.CfnOutput(this, 'HostVpcId', { value: hostVpc.ref });
    new cdk.CfnOutput(this, 'DnsNamespaceId', { value: dnsNamespace.attrId });
    new cdk.CfnOutput(this, 'HttpNamespaceId', { value: httpNamespace.attrId });
  }
}
