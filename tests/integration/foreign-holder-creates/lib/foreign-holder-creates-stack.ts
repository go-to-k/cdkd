import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import type { Construct } from 'constructs';

export class ForeignHolderCreatesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const suffix = modes.includes('renamed') ? 'Moved' : '';
    const need = (name: string): string => {
      const value = process.env[name];
      if (!value) throw new Error(`${name} is required`);
      return value;
    };

    // Keeps the stack non-empty before either mode joins it.
    const acl = new ec2.CfnNetworkAcl(this, 'Acl', { vpcId: need('CDKD_INTEG_VPC') });

    // allow-mode-gated-drop: phase 2's `nacl` step omits the listener, whose
    // `listener` step was refused and created nothing.
    if (modes.includes('listener')) {
      new elbv2.CfnListener(this, `Listener${suffix}`, {
        loadBalancerArn: need('CDKD_INTEG_LB_ARN'),
        port: modes.includes('port8080') ? 8080 : 80,
        protocol: 'HTTP',
        defaultActions: [
          {
            type: 'fixed-response',
            fixedResponseConfig: { statusCode: '200', contentType: 'text/plain', messageBody: 'cdkd-integ' },
          },
        ],
      });
    }
    if (modes.includes('nacl')) {
      new ec2.CfnSubnetNetworkAclAssociation(this, `Assoc${suffix}`, {
        subnetId: need(modes.includes('subnetb') ? 'CDKD_INTEG_SUBNET_B' : 'CDKD_INTEG_SUBNET'),
        networkAclId: acl.ref,
      });
    }
  }
}
