import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as datazone from 'aws-cdk-lib/aws-datazone';
import type { Construct } from 'constructs';

/**
 * A DataZone domain and one project in it (go-to-k/cdkd#8754). The project's
 * `DomainIdentifier` is required, write-only and create-only, so Cloud
 * Control refuses every in-place update of it; cdkd must refuse the
 * `RWC_PHASE=2` Description change at the plan, before any AWS call.
 * `RWC_PHASE=3` adds a new name, which `--replace-resource` needs: the new
 * copy is created first.
 */
export class CcRequiredWriteOnlyCreateOnlyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const suffix = process.env.RWC_SUFFIX ?? 'local';
    const phase = process.env.RWC_PHASE ?? '1';

    const executionRole = new iam.Role(this, 'DomainExecutionRole', {
      roleName: `cdkd-rwc-exec-${suffix}`,
      assumedBy: new iam.ServicePrincipal('datazone.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AmazonDataZoneDomainExecutionRolePolicy'
        ),
      ],
    });
    executionRole.assumeRolePolicy?.addStatements(
      new iam.PolicyStatement({
        actions: ['sts:TagSession'],
        principals: [new iam.ServicePrincipal('datazone.amazonaws.com')],
      })
    );

    const domain = new datazone.CfnDomain(this, 'Domain', {
      name: `cdkd-rwc-${suffix}`,
      domainExecutionRole: executionRole.roleArn,
    });

    new datazone.CfnProject(this, 'Project', {
      domainIdentifier: domain.attrId,
      name: phase === '3' ? `cdkd-rwc-prj-${suffix}-2` : `cdkd-rwc-prj-${suffix}`,
      description: phase === '1' ? 'cdkd integ project v1' : 'cdkd integ project v2',
    });
  }
}
