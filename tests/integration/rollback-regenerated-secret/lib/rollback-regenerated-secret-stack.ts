import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#6591: a rollback that regenerates a secret restores a reader of
 * that secret with the value the secret holds after its revert.
 *
 * v1 (default): a generated secret (`passwordLength: 20`) and a Lambda whose
 * `PW` environment variable reads the secret's `password` through a
 * `{{resolve:secretsmanager:...}}` dynamic reference (a `Ref` to the secret,
 * so the function depends on it).
 *
 * v2 (`ROLLBACK_SECRET_FAIL=true`): `passwordLength: 24` (AWS generates a new
 * password), `PLAIN` changes so the function updates too, and an
 * `AWS::SQS::Queue` with an out-of-range `MessageRetentionPeriod` (valid range
 * [60, 1209600]) depends on the function, so both updates complete before the
 * queue's create fails. The rollback restores the secret, which generates yet
 * another password, as CloudFormation's rollback does. Before the fix the
 * function was restored first, with the password from before the deploy.
 *
 * v3 (`ROLLBACK_SECRET_FAIL=reader`, go-to-k/cdkd#6597): the same secret and
 * `PLAIN` changes, with no failing queue; the function's own update fails
 * (`MemorySize: 20000`). The rollback must revert the failed function after
 * the secret, at the secret's regenerated value.
 *
 * v3b (`ROLLBACK_SECRET_FAIL=reader-only`): only `PLAIN` changes and the queue
 * fails, after two rollbacks that regenerated the secret. The function must keep
 * the secret's current password, not the version its record named before them.
 *
 * v4 (`ROLLBACK_SECRET_FAIL=into-ref`, go-to-k/cdkd#7441): the `Hold`
 * parameter's value moves from a plain value into the secret's reference, and
 * the failing queue depends on it. The rollback puts the plain value back in
 * AWS, and state must record that value, not the reference: before the fix the
 * save spelled the new reference over it, so `into-ref-ok` (the same change
 * without the queue) was NO_CHANGE and the value never reached AWS.
 *
 * v5 (`ROLLBACK_SECRET_FAIL=nested`, go-to-k/cdkd#9124): the nested stack's
 * secret changes, then the update of `NestedReader`, which reads it from the
 * parent, fails. The reader is reverted before the nested stack, so the rollback
 * must name it and `cdkd drift --revert`.
 */
export class RollbackRegeneratedSecretStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env.ROLLBACK_SECRET_FAIL;
    const fail = mode === 'true' || mode === 'reader';

    const secret = new secretsmanager.Secret(this, 'Sec', {
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'app' }),
        generateStringKey: 'password',
        excludePunctuation: true,
        passwordLength: fail ? 24 : 20,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const fn = new lambda.Function(this, 'Fn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => "ok";'),
      environment: {
        PW: secret.secretValueFromJson('password').unsafeUnwrap(),
        PLAIN: fail ? 'two' : mode === 'reader-only' ? 'three' : 'one',
      },
    });

    // A NAMED secret read by name: the parameter's template value is then the
    // whole `{{resolve:secretsmanager:<name>:...}}` string, the shape #7441's
    // save spelled over the restored value (a `Ref`-built `Fn::Join` is not).
    // Created in every mode, so it exists before the parameter moves to it.
    new secretsmanager.Secret(this, 'HoldSec', {
      secretName: 'CdkdRollbackRegeneratedSecret-hold',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'hold' }),
        generateStringKey: 'password',
        excludePunctuation: true,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const intoRef = mode === 'into-ref' || mode === 'into-ref-ok';
    const hold = new ssm.StringParameter(this, 'Hold', {
      parameterName: '/CdkdRollbackRegeneratedSecret/hold',
      stringValue: intoRef
        ? cdk.SecretValue.secretsManager('CdkdRollbackRegeneratedSecret-hold', {
            jsonField: 'password',
          }).unsafeUnwrap()
        : 'plain-v1',
    });

    if (mode === 'reader') {
      // go-to-k/cdkd#6597: the reader's own update fails (Lambda's MemorySize
      // range is [128, 10240]) after the secret's update regenerated it.
      (fn.node.defaultChild as lambda.CfnFunction).addPropertyOverride('MemorySize', 20000);
    }

    const nested = new cdk.NestedStack(this, 'Nested');
    const nestedSecret = new secretsmanager.Secret(nested, 'NestedSec', {
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'nested' }),
        generateStringKey: 'password',
        excludePunctuation: true,
        passwordLength: mode === 'nested' ? 24 : 20,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const nestedReader = new lambda.Function(this, 'NestedReader', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => "ok";'),
      environment: {
        PW: nestedSecret.secretValueFromJson('password').unsafeUnwrap(),
        PLAIN: mode === 'nested' ? 'two' : 'one',
      },
    });
    if (mode === 'nested') {
      (nestedReader.node.defaultChild as lambda.CfnFunction).addPropertyOverride('MemorySize', 20000);
    }
    new cdk.CfnOutput(this, 'NestedSecretArn', { value: nestedSecret.secretArn });
    new cdk.CfnOutput(this, 'NestedReaderName', { value: nestedReader.functionName });

    new cdk.CfnOutput(this, 'SecretArn', { value: secret.secretArn });
    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });

    if (mode === 'true' || mode === 'into-ref' || mode === 'reader-only') {
      // L1, so CDK does not reject the out-of-range value at synth.
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: 'CdkdRollbackRegeneratedSecret-failing',
        messageRetentionPeriod: 10,
      });
      failing.node.addDependency(mode === 'into-ref' ? hold : fn);
    }
  }
}
