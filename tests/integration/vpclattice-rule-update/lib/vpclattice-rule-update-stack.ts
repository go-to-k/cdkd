import * as cdk from 'aws-cdk-lib';
import * as lattice from 'aws-cdk-lib/aws-vpclattice';
import type { Construct } from 'constructs';

/**
 * A VPC Lattice listener rule whose `match.httpMatch` declares no
 * `headerMatches` (issue #8033).
 *
 * The types have no SDK provider, so they go through Cloud Control, whose
 * read model spells the unset `Match.HttpMatch.HeaderMatches` as `[]`. Cloud
 * Control applies an update patch on top of that model, and `UpdateRule`
 * refuses the empty list (`Value '[]' at 'match.httpMatch.headerMatches'
 * failed to satisfy constraint: Member must have length greater than or equal
 * to 1`) in the update's FAILED event, so a priority-only update failed on
 * `cdkd deploy` and on `cdkd drift --revert`. cdkd now re-sends the patch once
 * with that member removed (`src/provisioning/cc-model-validation-empty-key-retry.ts`).
 *
 * `CDKD_TEST_UPDATE=true` changes ONLY `priority` (20 -> 25), so the patch
 * never rewrites `match`. No VPC is needed: the service is not associated.
 *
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
