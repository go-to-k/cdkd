import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
 * Separate minimal stack: `cdkd export` aborts on any unresolvable resource, so add no other types
 * here.
 */
export class SgIngressExportStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'sg-circular-dependency');

    // L1 on purpose: ec2.Vpc always synthesizes a subnet, route table and route.
    const vpc = new ec2.CfnVPC(this, 'ExportVpc', {
      cidrBlock: '10.61.0.0/16',
    });

    const sgA = new ec2.CfnSecurityGroup(this, 'ExportSgA', {
      groupDescription: 'Export SG-A - allows ingress from Export SG-B (issue #1761)',
      vpcId: vpc.ref,
    });

    const sgB = new ec2.CfnSecurityGroup(this, 'ExportSgB', {
      groupDescription: 'Export SG-B - allows ingress from Export SG-A (issue #1761)',
      vpcId: vpc.ref,
    });

    new ec2.CfnSecurityGroupIngress(this, 'ExportSgAfromB', {
      groupId: sgA.attrGroupId,
      sourceSecurityGroupId: sgB.attrGroupId,
      ipProtocol: 'tcp',
      fromPort: 443,
      toPort: 443,
      description: 'Allow HTTPS from Export SG-B',
    });

    new ec2.CfnSecurityGroupIngress(this, 'ExportSgBfromA', {
      groupId: sgB.attrGroupId,
      sourceSecurityGroupId: sgA.attrGroupId,
      ipProtocol: 'tcp',
      fromPort: 443,
      toPort: 443,
      description: 'Allow HTTPS from Export SG-A',
    });

    new cdk.CfnOutput(this, 'ExportVpcId', {
      value: vpc.ref,
      description: 'VPC ID (both export-arm SGs live in this VPC)',
    });
  }
}
