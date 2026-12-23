import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

const PHASES: Record<string, { maxRules?: number; rules: number; prefixList?: string }> = {
  many: { maxRules: 80, rules: 65 },
  // Fewer rules and a limit below the old rule count, in one update.
  few: { maxRules: 5, rules: 3 },
  unset: { rules: 3 },
  prefix: { rules: 0, prefixList: process.env.CDKD_TEST_PREFIX_LIST },
};

/** covers: AWS::EC2::SecurityGroup, AWS::EC2::VPC */
export class Ec2SgMaxRulesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = PHASES[process.env.CDKD_TEST_PHASE ?? 'many'];
    if (phase === undefined) throw new Error(`unknown phase ${process.env.CDKD_TEST_PHASE}`);

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.98.0.0/16',
      tags: [{ key: 'cdkd-integ', value: 'ec2-sg-max-rules' }],
    });
    const group = new ec2.CfnSecurityGroup(this, 'Group', {
      groupDescription: 'cdkd MaxRules group',
      vpcId: vpc.ref,
      securityGroupIngress: [
        ...Array.from({ length: phase.rules }, (_, i) => ({
          ipProtocol: 'tcp',
          fromPort: 1000 + i,
          toPort: 1000 + i,
          cidrIp: '10.98.0.0/16',
        })),
        ...(phase.prefixList !== undefined
          ? [{ ipProtocol: 'tcp', fromPort: 443, toPort: 443, sourcePrefixListId: phase.prefixList }]
          : []),
      ],
    });
    // aws-cdk-lib does not model the property yet.
    if (phase.maxRules !== undefined) group.addPropertyOverride('MaxRules', phase.maxRules);
  }
}
