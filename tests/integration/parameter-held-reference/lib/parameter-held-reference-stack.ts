import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const NAME_PREFIX = 'cdkd-held-ref-out';

class ChildStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps) {
    super(scope, id, props);
    const passed = new cdk.CfnParameter(this, 'Passed', { type: 'String' });
    new ssm.CfnParameter(this, 'Nested', {
      name: `${NAME_PREFIX}-nested`,
      type: 'String',
      value: passed.valueAsString,
    });
  }
}

/**
 * covers: AWS::SSM::Parameter
 * covers: AWS::CloudFormation::Stack
 */
export class ParameterHeldReferenceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Must match the names verify.sh seeds.
    const secretToken = `{{resolve:secretsmanager:cdkd-held-ref-in-${this.account}:SecretString:pw}}`;
    const secureToken = `{{resolve:ssm-secure:cdkd-held-ref-in-secure-${this.account}:1}}`;
    const publicToken = `{{resolve:ssm:cdkd-held-ref-in-public-${this.account}:1}}`;

    const secret = new cdk.CfnParameter(this, 'SecretText', { default: secretToken });
    const secure = new cdk.CfnParameter(this, 'SecureText', { default: secureToken });
    const open = new cdk.CfnParameter(this, 'PublicText', { default: publicToken });
    const map = new cdk.CfnMapping(this, 'Texts', { mapping: { all: { secret: secretToken } } });

    const row = (rowId: string, value: string): void => {
      new ssm.CfnParameter(this, rowId, {
        name: `${NAME_PREFIX}-${rowId.toLowerCase()}`,
        type: 'String',
        value,
      });
    };
    row('Secret', secret.valueAsString);
    row('Secure', secure.valueAsString);
    row('Public', open.valueAsString);
    row('Mapped', map.findInMap('all', 'secret'));
    // Resolved by every earlier cdkd: the redeploy over an older record must not send it.
    row('Joined', cdk.Fn.join('', ['joined-', secret.valueAsString]));

    new ChildStack(this, 'Child', { parameters: { Passed: secret.valueAsString } });
  }
}
