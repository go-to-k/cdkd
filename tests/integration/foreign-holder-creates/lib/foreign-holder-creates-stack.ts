import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7433. verify.sh makes the "other owner's" objects out of band
 * and passes their ids in: a VPC (CDKD_INTEG_VPC) with a subnet
 * (CDKD_INTEG_SUBNET) and an internal ALB (CDKD_INTEG_LB_ARN). Modes
 * (CDKD_TEST_UPDATE, comma-separated):
 * - `listener`: an HTTP:80 listener on that ALB, identical to the one
 *   verify.sh puts there;
 * - `nacl`: an association of the subnet with this stack's network ACL;
 * - `renamed`: both under other construct ids, so their new logical ids are
 *   created while the old records still hold the listener and association
 *   (the stack's own holders, which the creates may land on);
 * - `port8080`: the listener on port 8080 instead (go-to-k/cdkd#7656);
 * - `subnetb`: the association of the second subnet (CDKD_INTEG_SUBNET_B)
 *   instead (go-to-k/cdkd#7656).
 */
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
