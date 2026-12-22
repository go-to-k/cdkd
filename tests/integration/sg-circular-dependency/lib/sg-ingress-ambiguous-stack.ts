import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
 * Own stack: `cdkd export` aborts the whole run on one unresolvable row, and this ingress row is
 * unresolvable on purpose.
 */
export class SgIngressAmbiguousStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'sg-circular-dependency');

    // L1 on purpose: ec2.Vpc synthesizes subnets and routes that could abort `cdkd export` before
    // the ingress row, failing for the wrong reason.
    const vpc = new ec2.CfnVPC(this, 'AmbiguousVpc', {
      cidrBlock: '10.62.0.0/16',
    });

    const sg = new ec2.CfnSecurityGroup(this, 'AmbiguousSg', {
      groupDescription: 'Ambiguity arm SG - carries one dual-source ingress rule (issue #1791)',
      vpcId: vpc.ref,
    });

    // Both CidrIp and CidrIpv6 on purpose: AWS mints two rules, so no single rule id resolves.
    // 2001:db8::/32 is a documentation range.
    new ec2.CfnSecurityGroupIngress(this, 'AmbiguousDualSourceIngress', {
      groupId: sg.attrGroupId,
      ipProtocol: 'tcp',
      fromPort: 8443,
      toPort: 8443,
      cidrIp: '10.62.0.0/16',
      cidrIpv6: '2001:db8::/32',
      description: 'Dual-source rule - AWS mints one sgr- rule per source (issue #1791)',
    });

    new cdk.CfnOutput(this, 'AmbiguousVpcId', {
      value: vpc.ref,
      description: 'VPC ID (the ambiguity-arm SG lives in this VPC)',
    });
  }
}
