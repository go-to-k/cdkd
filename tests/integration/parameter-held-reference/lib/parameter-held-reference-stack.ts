import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const NAME_PREFIX = 'cdkd-held-ref-out';

/** A function's environment takes any string, so verify.sh can put the reference text there. */
const row = (scope: Construct, id: string, roleArn: string, value: string): void => {
  new lambda.CfnFunction(scope, id, {
    functionName: `${NAME_PREFIX}-${id.toLowerCase()}`,
    runtime: 'nodejs22.x',
    handler: 'index.handler',
    role: roleArn,
    code: { zipFile: 'exports.handler = async () => 1;' },
    environment: { variables: { HELD: value } },
  });
};

class ChildStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps) {
    super(scope, id, props);
    const passed = new cdk.CfnParameter(this, 'Passed', { type: 'String' });
    const role = new cdk.CfnParameter(this, 'RoleArn', { type: 'String' });
    row(this, 'Nested', role.valueAsString, passed.valueAsString);
    const hidden = new cdk.CfnParameter(this, 'PassedHidden', { type: 'String' });
    row(this, 'HiddenNested', role.valueAsString, hidden.valueAsString);
    const moved = new cdk.CfnParameter(this, 'PassedMoved', { type: 'String' });
    row(this, 'EncodedNested', role.valueAsString, cdk.Fn.base64(moved.valueAsString));
  }
}

interface OwnTextProps extends cdk.NestedStackProps {
  text: string;
}

/** The parent does not pass the text, so its row does not change when this stack must run. */
class OwnTextStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props: OwnTextProps) {
    super(scope, id, props);
    const role = new cdk.CfnParameter(this, 'RoleArn', { type: 'String' });
    const own = new cdk.CfnParameter(this, 'OwnText', { default: props.text });
    row(this, 'Own', role.valueAsString, own.valueAsString);
    const hidden = new cdk.CfnParameter(this, 'OwnHidden', { default: props.text, noEcho: true });
    row(this, 'HiddenOwn', role.valueAsString, hidden.valueAsString);
  }
}

/**
 * covers: AWS::Lambda::Function
 * covers: AWS::CloudFormation::Stack
 * covers: AWS::SSM::Parameter
 */
export class ParameterHeldReferenceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Must match the names verify.sh seeds.
    const secretToken = `{{resolve:secretsmanager:cdkd-held-ref-in-${this.account}:SecretString:pw}}`;
    const secureToken = `{{resolve:ssm-secure:cdkd-held-ref-in-secure-${this.account}:1}}`;
    const publicToken = `{{resolve:ssm:cdkd-held-ref-in-public-${this.account}:1}}`;

    // verify.sh points this one at another secret value of the same secret.
    const movedField = process.env.HELD_MOVED_FIELD ?? 'pw';
    const moved = new cdk.CfnParameter(this, 'MovedText', {
      default: `{{resolve:secretsmanager:cdkd-held-ref-in-${this.account}:SecretString:${movedField}}}`,
    });

    const secret = new cdk.CfnParameter(this, 'SecretText', { default: secretToken });
    const hidden = new cdk.CfnParameter(this, 'HiddenText', { default: secretToken, noEcho: true });
    const secure = new cdk.CfnParameter(this, 'SecureText', { default: secureToken });
    const open = new cdk.CfnParameter(this, 'PublicText', { default: publicToken });
    const map = new cdk.CfnMapping(this, 'Texts', { mapping: { all: { secret: secretToken } } });

    const role = new iam.Role(this, 'Role', {
      roleName: `${NAME_PREFIX}-role`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });

    row(this, 'Secret', role.roleArn, secret.valueAsString);
    row(this, 'Secure', role.roleArn, secure.valueAsString);
    row(this, 'Public', role.roleArn, open.valueAsString);
    row(this, 'Mapped', role.roleArn, map.findInMap('all', 'secret'));
    // Resolved by every earlier cdkd: the redeploy over an older record must not send it.
    row(this, 'Joined', role.roleArn, cdk.Fn.join('', ['joined-', secret.valueAsString]));

    // CloudFormation refuses the type for a SecureString, and so must a deploy of the whole stack.
    if (process.env.HELD_SSM_TYPED === 'secure') {
      const typed = new cdk.CfnParameter(this, 'TypedSecure', {
        type: 'AWS::SSM::Parameter::Value<String>',
        default: `cdkd-held-ref-in-secure-${this.account}`,
      });
      row(this, 'Typed', role.roleArn, typed.valueAsString);
    }

    // State holds a mask on both sides of a change of the reference.
    row(this, 'Encoded', role.roleArn, cdk.Fn.base64(moved.valueAsString));

    // Compared by a MAC: the record holds the mask, not the reference.
    row(this, 'Hidden', role.roleArn, hidden.valueAsString);
    // Refused by every earlier cdkd.
    row(this, 'HiddenJoined', role.roleArn, cdk.Fn.join('', ['joined-', hidden.valueAsString]));

    // Read back through Fn::GetAtt: state must hold the same text on both sides.
    const source = new ssm.CfnParameter(this, 'Source', {
      name: `${NAME_PREFIX}-source`,
      type: 'String',
      value: secretToken,
      description: process.env.HELD_SOURCE_DESCRIPTION ?? 'one',
    });
    new ssm.CfnParameter(this, 'ReadBack', {
      name: `${NAME_PREFIX}-readback`,
      type: 'String',
      value: source.attrValue,
    });
    new ssm.CfnParameter(this, 'ReadBackJoined', {
      name: `${NAME_PREFIX}-readbackjoined`,
      type: 'String',
      value: cdk.Fn.join('/', ['pre', source.attrValue]),
    });

    new ChildStack(this, 'Child', {
      parameters: {
        Passed: secret.valueAsString,
        PassedHidden: hidden.valueAsString,
        PassedMoved: moved.valueAsString,
        RoleArn: role.roleArn,
      },
    });
    new OwnTextStack(this, 'OwnChild', {
      text: secretToken,
      parameters: { RoleArn: role.roleArn },
    });
  }
}
