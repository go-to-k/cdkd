import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as stepfunctions from 'aws-cdk-lib/aws-stepfunctions';

/**
 * Param.Description must stay a plain literal that contains the secret's username `postgres` as a
 * substring.
 * covers: AWS::SecretsManager::Secret, AWS::SSM::Parameter, AWS::Events::Rule,
 * AWS::StepFunctions::StateMachine, AWS::Lambda::Function
 */
export class SecretSubstringLiteralStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const secret = new secretsmanager.Secret(this, 'DbSecret', {
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'postgres' }),
        generateStringKey: 'password',
        excludePunctuation: true,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new ssm.CfnParameter(this, 'Param', {
      type: 'String',
      value: secret.secretValueFromJson('username').unsafeUnwrap(),
      description: 'engine aurora-postgresql',
    });

    const pieces = cdk.Fn.split('"', secret.secretValue.unsafeUnwrap());
    new ssm.CfnParameter(this, 'SplitParam', {
      type: 'String',
      value: cdk.Fn.join(':', pieces),
    });
    new ssm.CfnParameter(this, 'PieceParam', {
      type: 'String',
      value: cdk.Fn.select(7, pieces),
    });

    // A parameter's default cannot read a generated name, so this secret has a fixed one.
    const pointedSecret = new secretsmanager.Secret(this, 'PointedSecret', {
      secretName: 'cdkd-secret-substring-literal-pointed',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ first: 'pointed-at-first', beside: 'beside-pointed' }),
        generateStringKey: 'second',
        excludePunctuation: true,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const pointed = new cdk.CfnParameter(this, 'Pointed', {
      default: `{{resolve:secretsmanager:cdkd-secret-substring-literal-pointed:SecretString:${process.env['POINTED_KEY'] ?? 'first'}}}`,
    });
    // State holds `***` only where a reference the template spells out follows the parameter. One
    // built from a generated name leaves both references readable, so its row differs by value.
    const besideParameter = {
      PointedParam:
        '{{resolve:secretsmanager:cdkd-secret-substring-literal-pointed:SecretString:beside}}',
      PointedNamedParam: secret.secretValueFromJson('password').unsafeUnwrap(),
    };
    for (const [id, second] of Object.entries(besideParameter)) {
      const param = new ssm.CfnParameter(this, id, {
        type: 'String',
        value: cdk.Fn.join('/', [pointed.valueAsString, second]),
      });
      param.node.addDependency(pointedSecret);
    }

    const queue = new sqs.CfnQueue(this, 'TargetQueue');
    new events.CfnRule(this, 'PieceRule', {
      state: 'DISABLED',
      scheduleExpression: 'rate(1 day)',
      targets: ['one', 'two'].map((id, i) => ({
        id,
        arn: queue.attrArn,
        input: cdk.Fn.join('', ['{"p":"', cdk.Fn.select(7, pieces), `${i}"}`]),
        retryPolicy: { maximumRetryAttempts: 5 },
      })),
    });
    new stepfunctions.CfnStateMachine(this, 'PieceMachine', {
      roleArn: new iam.Role(this, 'MachineRole', {
        assumedBy: new iam.ServicePrincipal('states.amazonaws.com'),
      }).roleArn,
      definitionString: cdk.Fn.join('', [
        '{"StartAt":"S","States":{"S":{"Type":"Pass","End":true,"Result":"',
        cdk.Fn.select(7, pieces),
        '"}}}',
      ]),
    });

    if (process.env.CDKD_TEST_PIECE_FUNCTION === 'true') this.addPieceFunction(secret);
  }

  /** Pieces of the secret beside a NoEcho parameter, all in one property. */
  private addPieceFunction(secret: secretsmanager.Secret): void {
    const password = new cdk.CfnParameter(this, 'Password', {
      type: 'String',
      noEcho: true,
      default: 'cdkd-integ-hidden-value',
    });
    // Part of the username: two pieces in either key order, and no text of the reference itself.
    const parts = cdk.Fn.split('post', secret.secretValue.unsafeUnwrap());
    const last = process.env.CDKD_TEST_PIECE_CHANGED === 'true' ? 0 : 1;
    new lambda.CfnFunction(this, 'PieceFunction', {
      runtime: 'nodejs22.x',
      handler: 'index.handler',
      code: { zipFile: 'exports.handler = async () => {};' },
      role: new iam.Role(this, 'FunctionRole', {
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      }).roleArn,
      environment: {
        variables: {
          PASSWORD: password.valueAsString,
          FIRST: cdk.Fn.select(0, parts),
          LAST: cdk.Fn.select(last, parts),
        },
      },
    });
  }
}
