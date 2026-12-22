import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * Never vary a Description by phase: that turns the NO_CHANGE deploy into an UPDATE of both
 * resources.
 * covers: AWS::SSM::Parameter
 */

export const MARKED_PARAM_NAME = '/cdkd/schema-v9-to-v10-migration/marked';

export const CONTROL_PARAM_NAME = '/cdkd/schema-v9-to-v10-migration/control';

export const SECRET_NAME = 'cdkd/schema-v9-to-v10-migration/secret';

export const CONTROL_TEMPLATE_VALUE = 'control-template-literal';

export const FALSE_BRANCH_LITERAL = 'dev-placeholder';

export const FALSE_BRANCH_LITERAL_UPDATED = 'dev-placeholder-updated';

type Phase = 'import' | 'deploy' | 'deploy-update';

function phase(): Phase {
  const raw = process.env['CDKD_TEST_SCHEMA_PHASE'] ?? 'import';
  if (raw !== 'import' && raw !== 'deploy' && raw !== 'deploy-update') {
    throw new Error(
      `Unknown CDKD_TEST_SCHEMA_PHASE '${raw}' — expected one of: import, deploy, deploy-update. ` +
        `Refusing rather than defaulting: a silent default would synthesize a template the ` +
        `calling phase is not asserting against, and the run would still read as green.`
    );
  }
  return raw;
}

export class SchemaV9ToV10MigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const current = phase();

    // The import phase must have no Default, so SecretsOn downgrades to false. Deploy phases
    // require one; 'false' keeps the resolved properties identical.
    const secretsEnabled = new cdk.CfnParameter(this, 'SecretsEnabled', {
      type: 'String',
      allowedValues: ['true', 'false'],
      description:
        'Whether the marked parameter takes its value from Secrets Manager. ' +
        'Deliberately has no Default in the import phase so cdkd import cannot bind it.',
      ...(current === 'import' ? {} : { default: 'false' }),
    });

    const secretsOn = new cdk.CfnCondition(this, 'SecretsOn', {
      expression: cdk.Fn.conditionEquals(secretsEnabled.valueAsString, 'true'),
    });

    const falseBranch =
      current === 'deploy-update' ? FALSE_BRANCH_LITERAL_UPDATED : FALSE_BRANCH_LITERAL;

    new ssm.CfnParameter(this, 'MarkedProbe', {
      type: 'String',
      name: MARKED_PARAM_NAME,
      value: cdk.Fn.conditionIf(
        secretsOn.logicalId,
        `{{resolve:secretsmanager:${SECRET_NAME}:SecretString}}`,
        falseBranch
      ).toString(),
      description:
        'cdkd schema v9->v10 integ: the REFUSED resource. AWS holds the secret the deployed ' +
        'branch resolved; the recorded properties hold the downgraded false-branch literal.',
    });

    new ssm.CfnParameter(this, 'ControlProbe', {
      type: 'String',
      name: CONTROL_PARAM_NAME,
      value: CONTROL_TEMPLATE_VALUE,
      description:
        'cdkd schema v9->v10 integ: the CONTROL resource. Never refused, so a run in which ' +
        'the marked resource was skipped is distinguishable from one that did nothing at all.',
    });
  }
}
