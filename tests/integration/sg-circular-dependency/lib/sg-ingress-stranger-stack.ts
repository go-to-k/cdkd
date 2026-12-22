import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
 * Declares a rule identical to one verify.sh adds by hand to a group this stack does not own; cdkd
 * must refuse it.
 */
export class SgIngressStrangerStack extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props: cdk.StackProps & { groupId: string; cidr: string; failAfter?: boolean }
  ) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'sg-circular-dependency');

    // L1 with a fixed construct id: the L2 derives the logical id from the range, so changing the
    // range would not be a replacement.
    const stranger = new ec2.CfnSecurityGroupIngress(this, 'StrangerIngress', {
      groupId: props.groupId,
      ipProtocol: 'tcp',
      fromPort: 5432,
      toPort: 5432,
      cidrIp: props.cidr,
      description: 'Identical to a rule another owner added (go-to-k/cdkd#4355)',
    });

    if (props.failAfter) {
      const fail = new ec2.CfnSecurityGroupIngress(this, 'FailIngress', {
        groupId: 'sg-0000000000000000f',
        ipProtocol: 'tcp',
        fromPort: 5433,
        toPort: 5433,
        cidrIp: '10.63.0.0/16',
      });
      fail.addDependency(stranger);
    }
  }
}
