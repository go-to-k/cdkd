import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lakeformation from 'aws-cdk-lib/aws-lakeformation';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const PHASES = ['initial', 'update', 'failing', 'removal'] as const;

/**
 * `MutationType` is left out, as CDK leaves it out. verify.sh makes the `-pre`, `-extra` and
 * `-failed` roles, so none disappears while the Region's settings still name it.
 */
export class DataLakeSettingsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_PHASE ?? 'initial';
    if (!(PHASES as readonly string[]).includes(phase)) {
      throw new Error(`CDKD_TEST_PHASE must be one of ${PHASES.join(', ')}, got ${phase}`);
    }
    const role = new iam.Role(this, 'AdminRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    (role.node.defaultChild as iam.CfnRole).overrideLogicalId('AdminRole');
    const named = (suffix: string) =>
      cdk.Stack.of(this).formatArn({
        service: 'iam',
        region: '',
        resource: 'role',
        resourceName: `${id}-${suffix}`,
      });
    const admins = [role.roleArn, named('pre')];
    if (phase === 'update' || phase === 'failing') admins.push(named('extra'));
    if (phase === 'failing') admins.push(named('failed'));

    const settings = new lakeformation.CfnDataLakeSettings(this, 'Settings', {
      admins: admins.map((dataLakePrincipalIdentifier) => ({ dataLakePrincipalIdentifier })),
      allowFullTableExternalDataAccess: true,
    });
    settings.overrideLogicalId('Settings');

    if (phase === 'failing') {
      const refused = new ssm.CfnParameter(this, 'Refused', {
        type: 'String',
        value: 'not-allowed',
        allowedPattern: '^only-this$',
      });
      refused.addDependency(settings);
    }
    new cdk.CfnOutput(this, 'AdminRoleArn', { value: role.roleArn });
  }
}
