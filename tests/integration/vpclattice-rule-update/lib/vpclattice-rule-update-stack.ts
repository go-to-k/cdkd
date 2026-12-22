import * as cdk from 'aws-cdk-lib';
import * as lattice from 'aws-cdk-lib/aws-vpclattice';
import type { Construct } from 'constructs';

/**
 * CDKD_TEST_UPDATE=true must change only `priority`, so the update patch never rewrites `match`.
 * covers: AWS::VpcLattice::Service
 * covers: AWS::VpcLattice::Listener
 * covers: AWS::VpcLattice::Rule
 */
export class VpcLatticeRuleUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updating = process.env.CDKD_TEST_UPDATE === 'true';

    const service = new lattice.CfnService(this, 'Service', {
      name: 'cdkd-lattice-rule-update',
      authType: 'NONE',
    });
    const listener = new lattice.CfnListener(this, 'Listener', {
      serviceIdentifier: service.attrId,
      name: 'http',
      protocol: 'HTTP',
      port: 80,
      defaultAction: { fixedResponse: { statusCode: 404 } },
    });
    // Deliberately no `headerMatches`: the case under test.
    const rule = new lattice.CfnRule(this, 'Rule', {
      serviceIdentifier: service.attrId,
      listenerIdentifier: listener.attrId,
      name: 'v2-post',
      priority: updating ? 25 : 20,
      match: {
        httpMatch: {
          pathMatch: { match: { prefix: '/v2' }, caseSensitive: true },
          method: 'POST',
        },
      },
      action: { fixedResponse: { statusCode: 404 } },
    });

    new cdk.CfnOutput(this, 'RuleArn', { value: rule.attrArn });
  }
}
