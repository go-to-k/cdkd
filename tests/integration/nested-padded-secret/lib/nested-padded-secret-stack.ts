import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const NAME_PREFIX = 'cdkd-padded-secret-out';
const EXPORT_NAME = 'cdkd-padded-secret-bound';

/** A function's environment keeps edge whitespace, so AWS shows which text was sent. */
const row = (
  scope: Construct,
  id: string,
  roleArn: string,
  variables: Record<string, string>
): lambda.CfnFunction =>
  new lambda.CfnFunction(scope, id, {
    functionName: `${NAME_PREFIX}-${id.toLowerCase()}`,
    runtime: 'nodejs22.x',
    handler: 'index.handler',
    role: roleArn,
    code: { zipFile: 'exports.handler = async () => 1;' },
    environment: { variables },
  });

interface ChildProps extends cdk.NestedStackProps {
  token: string;
}

class ChildStack extends cdk.NestedStack {
  readonly bound: string;
  readonly login: string;
  readonly hidden: string;

  constructor(scope: Construct, id: string, props: ChildProps) {
    super(scope, id, props);
    const passed = new cdk.CfnParameter(this, 'Passed', { type: 'String' });
    const role = new cdk.CfnParameter(this, 'RoleArn', { type: 'String' });
    // The template's own reference keeps the whitespace; the parameter's value does not.
    const fn = row(this, 'Child', role.valueAsString, {
      HELD: passed.valueAsString,
      OWN: props.token,
      STEP: process.env.PADDED_FAIL === 'true' ? 'second' : 'first',
    });
    this.bound = passed.valueAsString;
    this.login = new cdk.CfnParameter(this, 'Login', { type: 'String' }).valueAsString;
    this.hidden = new cdk.CfnParameter(this, 'Hidden', { type: 'String', noEcho: true }).valueAsString;
    // The provider refuses an update whose two sides name the document differently.
    const documentName = new cdk.CfnParameter(this, 'DocumentName', { type: 'String' });
    // The `step` tag is removed first, then SSM refuses the other tag's value.
    const refused = process.env.PADDED_FAIL === 'document';
    new ssm.CfnDocument(this, 'Document', {
      name: documentName.valueAsString,
      documentType: 'Command',
      updateMethod: 'NewVersion',
      tags: [refused ? { key: 'refused', value: 'x*y' } : { key: 'step', value: 'first' }],
      content: {
        schemaVersion: '2.2',
        description: NAME_PREFIX,
        mainSteps: [
          {
            action: 'aws:runShellScript',
            name: 'step',
            inputs: { runCommand: ['true'] },
          },
        ],
      },
    });
    if (process.env.PADDED_FAIL === 'true') {
      // SSM refuses it: the value does not match its own pattern.
      new ssm.CfnParameter(this, 'Refused', {
        name: `${NAME_PREFIX}-refused`,
        type: 'String',
        value: 'x',
        allowedPattern: '^y$',
      }).addDependency(fn);
    }
  }
}

/**
 * covers: AWS::Lambda::Function
 * covers: AWS::CloudFormation::Stack
 * covers: AWS::SSM::Document
 */
export class PaddedSecretStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    // Must match the name verify.sh seeds.
    const tokenOf = (key: string): string =>
      `{{resolve:secretsmanager:cdkd-padded-secret-in-${this.account}:SecretString:${key}}}`;
    const token = tokenOf('pw');
    const role = new iam.Role(this, 'Role', {
      roleName: `${NAME_PREFIX}-role`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    const child = new ChildStack(this, 'Nested', {
      token,
      parameters: { Passed: token, Login: `u:${token}`, Hidden: `n:${token}`, DocumentName: tokenOf('document'), RoleArn: role.roleArn },
    });
    const bound = new cdk.CfnOutput(child, 'Bound', { value: child.bound });
    const url = new cdk.CfnOutput(child, 'Url', {
      value: `${process.env.PADDED_SCHEME ?? 'db'}://${child.login}@h`,
    });
    // State holds these two only as `***`. `Hidden` differs from `Login`, whose text would be masked too.
    const scheme = process.env.PADDED_HIDDEN ?? 'one';
    const hidden = new cdk.CfnOutput(child, 'HiddenUrl', { value: `${scheme}://${child.hidden}@h` });
    const encoded = new cdk.CfnOutput(child, 'Encoded', {
      value: cdk.Fn.base64(`${scheme}://${child.login}@h`),
    });
    const readOf = (output: cdk.CfnOutput): string =>
      cdk.Fn.getAtt(
        this.getLogicalId(child.nestedStackResource as cdk.CfnResource),
        `Outputs.${child.getLogicalId(output)}`
      ).toString();
    const read = readOf(bound);
    row(this, 'Parent', role.roleArn, { HELD: read });
    row(this, 'Direct', role.roleArn, {
      URL: cdk.Fn.sub(
        `url=\${${this.getLogicalId(child.nestedStackResource as cdk.CfnResource)}.Outputs.${child.getLogicalId(url)}}`
      ),
    });
    row(this, 'Masked', role.roleArn, {
      URL: readOf(hidden),
      ENCODED: readOf(encoded),
      EDIT: process.env.PADDED_EDIT ?? 'first',
    });
    new cdk.CfnOutput(this, 'ParentBound', { value: read, exportName: EXPORT_NAME });
    new cdk.CfnOutput(this, 'ParentUrl', { value: readOf(url), exportName: `${EXPORT_NAME}-url` });
    new cdk.CfnOutput(this, 'RoleArn', { value: role.roleArn, exportName: `${EXPORT_NAME}-role` });
  }
}

export class PaddedSecretConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    row(this, 'Consumer', cdk.Fn.importValue(`${EXPORT_NAME}-role`), {
      HELD: cdk.Fn.importValue(EXPORT_NAME),
      URL: cdk.Fn.importValue(`${EXPORT_NAME}-url`),
    });
  }
}
