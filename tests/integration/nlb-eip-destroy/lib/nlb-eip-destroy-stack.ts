import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import type { Construct } from 'constructs';

/**
 * covers: AWS::ElasticLoadBalancingV2::LoadBalancer
 * covers: AWS::EC2::EIP
 */
export class NlbEipDestroyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    // CDKD_TEST_FREE_EIP leaves one address that nothing in the stack uses.
    if (process.env.CDKD_TEST_FREE_EIP === 'true') {
      new ec2.CfnEIP(this, 'FreeEip', { domain: 'vpc' });
      return;
    }
    // CDKD_TEST_REMOVE_NLB drops the load balancer and its addresses in one deploy.
    if (process.env.CDKD_TEST_REMOVE_NLB === 'true') return;
    const nlb = new elbv2.CfnLoadBalancer(this, 'Nlb', {
      type: 'network',
      scheme: 'internet-facing',
      subnetMappings: vpc.publicSubnets.map((subnet, i) => ({
        subnetId: subnet.subnetId,
        allocationId: new ec2.CfnEIP(this, `Eip${i}`, { domain: 'vpc' }).attrAllocationId,
      })),
    });
    nlb.node.addDependency(vpc.internetConnectivityEstablished);
  }
}
