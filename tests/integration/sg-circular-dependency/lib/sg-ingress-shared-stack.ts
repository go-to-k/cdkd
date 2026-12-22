import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';

/**
 * Two ingress resources describe one rule on purpose; the group is outside this stack so a revoke
 * stays observable after destroy.
 */
export class SgIngressSharedStack extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props: cdk.StackProps & { groupId: string; twin: boolean; failAfter: boolean }
  ) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'sg-circular-dependency');

    const rule = {
      groupId: props.groupId,
      ipProtocol: 'tcp',
      fromPort: 5432,
      toPort: 5432,
      cidrIp: '10.65.0.0/16',
    };
    new ec2.CfnSecurityGroupIngress(this, 'ExplicitIngress', {
      ...rule,
      description: 'Explicit rule (go-to-k/cdkd#4492)',
    });
    if (props.twin) {
      const twin = new ec2.CfnSecurityGroupIngress(this, 'TwinIngress', {
        ...rule,
        description: 'Same rule from another construct (go-to-k/cdkd#4492)',
      });
      if (props.failAfter) {
        const fail = new ec2.CfnSecurityGroupIngress(this, 'FailIngress', {
          groupId: 'sg-0000000000000000f',
          ipProtocol: 'tcp',
          fromPort: 5433,
          toPort: 5433,
          cidrIp: '10.66.0.0/16',
        });
        fail.addDependency(twin);
      }
    }
  }
}
