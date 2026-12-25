import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';

export class DriftUnappliedUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updated = process.env.CDKD_TEST_UPDATE === 'true';
    const described = process.env.CDKD_TEST_DESC === 'true';

    cdk.Tags.of(this).add('Project', 'cdkd');
    cdk.Tags.of(this).add('Example', 'drift-unapplied-update');

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.0.0.0/16' });
    const namespace = new servicediscovery.CfnPrivateDnsNamespace(this, 'Namespace', {
      name: 'cdkd-drift-unapplied.local',
      vpc: vpc.ref,
    });

    new servicediscovery.CfnService(this, 'Service', {
      name: 'cdkd-drift-unapplied-svc',
      ...(described && { description: 'cdkd desc' }),
      dnsConfig: {
        namespaceId: namespace.attrId,
        dnsRecords: [{ type: 'A', ttl: 60 }],
        routingPolicy: updated ? 'WEIGHTED' : 'MULTIVALUE',
      },
    });
  }
}
