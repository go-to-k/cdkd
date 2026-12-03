import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * An SSM patch baseline whose `RejectedPatches` starts as `[]` (issue #7658).
 *
 * `AWS::SSM::PatchBaseline` has no SDK provider, so it goes through Cloud
 * Control, which applies an update patch to the model its read handler
 * returns. That model leaves out an empty `RejectedPatches`, so cdkd's
 * `replace /RejectedPatches` failed with `noSuchPath`, where CloudFormation
 * updates the baseline.
 *
 * `CDKD_TEST_UPDATE=true` sets `RejectedPatches: ['kernel*']` and changes the
 * description and approval rule. The baseline carries a stack tag, so the
 * teardown finds one a failed deploy created before state recorded it.
 *
 * covers: AWS::SSM::PatchBaseline
 */
export class CcPatchAbsentKeyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updated = process.env.CDKD_TEST_UPDATE === 'true';

    const baseline = new ssm.CfnPatchBaseline(this, 'Baseline', {
      name: `${this.stackName}-pb`,
      operatingSystem: 'AMAZON_LINUX_2023',
      description: updated ? 'cdkd integ baseline v2' : 'cdkd integ baseline v1',
      approvalRules: {
        patchRules: [
          {
            approveAfterDays: updated ? 14 : 7,
            complianceLevel: 'LOW',
            patchFilterGroup: {
              patchFilters: [{ key: 'CLASSIFICATION', values: ['Security'] }],
            },
          },
        ],
      },
      // Deliberately an EMPTY list first: the read model leaves it out.
      rejectedPatches: updated ? ['kernel*'] : [],
      tags: [{ key: 'cdkd-integ', value: this.stackName }],
    });

    new cdk.CfnOutput(this, 'BaselineId', { value: baseline.ref });
  }
}
