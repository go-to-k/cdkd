import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';

/**
 * A Cloud Map service whose `DnsConfig.RoutingPolicy` changes MULTIVALUE ->
 * WEIGHTED under `CDKD_TEST_UPDATE=true` (go-to-k/cdkd#8610).
 *
 * `UpdateService` has no member for the routing policy, so the update reports
 * success and the service keeps MULTIVALUE, as CloudFormation leaves it
 * (go-to-k/cdkd#5373). The record then holds WEIGHTED while AWS holds
 * MULTIVALUE: the real-AWS shape of a provider update that returns success
 * without applying a sent value. Before #8610 the post-write read (MULTIVALUE)
 * became the drift baseline and `cdkd drift` reported no drift.
 *
 * A `PrivateDnsNamespace` needs only a VPC id, so a bare `CfnVPC` keeps the
 * fixture light (no subnets, NAT or ENIs). No stateful L2 construct is used.
 */
export class DriftUnappliedUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updated = process.env.CDKD_TEST_UPDATE === 'true';

    cdk.Tags.of(this).add('Project', 'cdkd');
    cdk.Tags.of(this).add('Example', 'drift-unapplied-update');

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.0.0.0/16' });
    const namespace = new servicediscovery.CfnPrivateDnsNamespace(this, 'Namespace', {
      name: 'cdkd-drift-unapplied.local',
      vpc: vpc.ref,
    });

    new servicediscovery.CfnService(this, 'Service', {
      name: 'cdkd-drift-unapplied-svc',
      dnsConfig: {
        namespaceId: namespace.attrId,
        dnsRecords: [{ type: 'A', ttl: 60 }],
        routingPolicy: updated ? 'WEIGHTED' : 'MULTIVALUE',
      },
    });
  }
}
