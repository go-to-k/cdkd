import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export class SecretsDynamicRefStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const account = cdk.Stack.of(this).account;

    const secretName = `cdkd-test-dynref-secret-${account}`;
    // Keep the name non-hierarchical: a leading slash plus an account token breaks CDK's
    // ARN-separator derivation.
    const paramName = `cdkd-test-dynref-param-${account}`;
    // Concrete account so leaves using these stay plain strings, not Fn::Join; verify.sh asserts
    // that.
    const literalSecretName = `cdkd-test-dynref-secret-${process.env['CDK_DEFAULT_ACCOUNT'] ?? account}`;
    const literalParamName = `cdkd-test-dynref-param-${process.env['CDK_DEFAULT_ACCOUNT'] ?? account}`;
    // CloudFormation cannot create a SecureString parameter, so verify.sh creates it out of band.
    const secureParamName = `cdkd-test-dynref-secure-${account}`;

    // `pin` must stay under 4 chars (the redaction scan's needle floor); letters avoid matching
    // numeric Lambda fields.
    const secret = new secretsmanager.Secret(this, 'DynRefSecret', {
      secretName,
      secretStringValue: cdk.SecretValue.unsafePlainText(
        JSON.stringify({ username: 'cdkd-user', password: 'cdkd-known-pw-123', pin: 'q7' })
      ),
    });
    secret.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // CloudFormation keeps the live Description and KmsKeyId when they are removed from the
    // template.
    if (process.env.CDKD_TEST_REMOVAL !== 'true') {
      const cfnSecret = secret.node.defaultChild as secretsmanager.CfnSecret;
      cfnSecret.description = 'cdkd f1160 removal-reset probe';
      cfnSecret.kmsKeyId = 'alias/aws/secretsmanager';
    }

    const param = new ssm.StringParameter(this, 'DynRefParam', {
      parameterName: paramName,
      simpleName: true,
      stringValue: 'cdkd-known-ssm-value',
    });

    const rollbackProbe = process.env.CDKD_TEST_ROLLBACK === 'true';
    const fn = new lambda.Function(this, 'ConsumerFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'exports.handler = async () => ({ statusCode: 200 });'
      ),
      timeout: cdk.Duration.seconds(10),
      environment: {
        SECRET_PASSWORD: `{{resolve:secretsmanager:${secretName}:SecretString:password}}`,
        SECRET_FULL: `{{resolve:secretsmanager:${secretName}:SecretString}}`,
        // Must stay a plain literal and stay above SECRET_PASSWORD_STAGED: env key order decides
        // whether the test can fail.
        DB_DSN_LITERAL: `postgres://app-svc:{{resolve:secretsmanager:${literalSecretName}:SecretString:password}}@db.internal:5432/app`,
        // Deliberately the same JSON key as SECRET_PASSWORD: the two references must resolve to
        // one plaintext.
        SECRET_PASSWORD_STAGED: `{{resolve:secretsmanager:${secretName}:SecretString:password:AWSCURRENT}}`,
        // Keep above SECRET_PIN_STAGED: the order is load-bearing.
        DB_PORT_LITERAL: `port:{{resolve:secretsmanager:${literalSecretName}:SecretString:pin}}`,
        // Fn.sub with no placeholder stays an Fn::Sub object (an all-literal Fn.join folds). Keep
        // this and the next key above SECRET_PIN_STAGED.
        DB_PORT_SUB: cdk.Fn.sub(`port:{{resolve:secretsmanager:${literalSecretName}:SecretString:pin}}`),
        DB_PORT_JOIN: `port:${secret.secretValueFromJson('pin').unsafeUnwrap()}`,
        // Keep above SECRET_PIN_STAGED, which must be the last key resolving the pin.
        DB_PIN_BESIDE_PUBLIC: `{{resolve:ssm:${literalParamName}}}/pin={{resolve:secretsmanager:${literalSecretName}:SecretString:pin}}`,
        SECRET_PIN_STAGED: `{{resolve:secretsmanager:${secretName}:SecretString:pin:AWSCURRENT}}`,
        SSM_VALUE: `{{resolve:ssm:${paramName}}}`,
        SSM_SECURE_VALUE: `{{resolve:ssm:${secureParamName}}}`,
        // The REGION token forces Fn::Join. The user must not be `cdkd-user`: verify.sh greps for
        // that secret username.
        DB_URL: `postgres://app-svc:{{resolve:ssm:${secureParamName}}}@db.${cdk.Aws.REGION}.internal:5432/app`,
        // Must be the SAME expression as SSM_SECURE_VALUE: two expressions resolving to one
        // plaintext are poisoned by design.
        SSM_SECURE_COPY: `{{resolve:ssm:${secureParamName}}}`,
        PUBLIC_URL: `https://{{resolve:ssm:${paramName}}}.${cdk.Aws.REGION}.example.internal`,
        ...(rollbackProbe ? { ROLLBACK_EXTRA: 'v2' } : {}),
      },
    });

    // Depends on the Lambda so its UPDATE is journaled before this CREATE fails.
    if (rollbackProbe) {
      // allow-mode-gated-drop: failure-injection queue that never succeeds at CREATE; the rollback and every later phase correctly omit it.
      const failing = new sqs.CfnQueue(this, 'RollbackFailQueue', {
        messageRetentionPeriod: 30,
      });
      failing.addDependency(fn.node.defaultChild as lambda.CfnFunction);
    }

    fn.node.addDependency(secret);
    fn.node.addDependency(param);

    // `ALL` makes the Kinesis provider return effectiveProperties. Kinesis tag values cannot
    // contain `:`, hence `=`.
    const pinStream = new kinesis.CfnStream(this, 'PinTagStream', {
      shardCount: 1,
      streamModeDetails: { streamMode: 'PROVISIONED' },
      desiredShardLevelMetrics: ['ALL'],
      tags: [
        {
          key: 'pin',
          value: `kpin={{resolve:secretsmanager:${literalSecretName}:SecretString:pin}}`,
        },
      ],
    });
    pinStream.node.addDependency(secret);

    // Must carry no secret reference: the test needs this resource's resolved-secrets map to stay
    // empty.
    const publicMixed = new ssm.StringParameter(this, 'PublicMixedParam', {
      parameterName: `${paramName}-mixed`,
      simpleName: true,
      stringValue: `cfg-{{resolve:ssm:${paramName}}}-${cdk.Aws.REGION}`,
    });
    publicMixed.node.addDependency(param);

    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
    new cdk.CfnOutput(this, 'SecretName', { value: secretName });
    new cdk.CfnOutput(this, 'ParamName', { value: paramName });
    new cdk.CfnOutput(this, 'FunctionNameExport', {
      value: fn.functionName,
      exportName: cdk.Fn.sub('${AWS::StackName}-function-name'),
    });
    // Declare only for one probe deploy, or later `diff --fail` shows a phantom ADD. Fn.sub bodies
    // need the concrete account.
    if (process.env.CDKD_TEST_OUTPUT_LEAK === 'true') {
      new cdk.CfnOutput(this, 'OutputFailureLeak', {
        value: cdk.Fn.sub(`{{resolve:secretsmanager:${literalSecretName}:SecretString:\${Pw}}}`, {
          Pw: `{{resolve:secretsmanager:${literalSecretName}:SecretString:password}}`,
        }),
      });
    }

    const serviceSpan = cdk.Fn.sub('{{resolve:${Pw}}}', {
      Pw: `{{resolve:secretsmanager:${literalSecretName}:SecretString:password}}`,
    });
    if (process.env.CDKD_TEST_SERVICE_SPAN === 'output') {
      new cdk.CfnOutput(this, 'ServiceSpanLeak', { value: serviceSpan });
    }
    if (process.env.CDKD_TEST_SERVICE_SPAN === 'resource') {
      // An IAM role Description because AWS accepts `{{` there (not in SSM values), so the role's
      // absence proves the refusal.
      new iam.CfnRole(this, 'ServiceSpanRole', {
        roleName: `cdkd-test-dynref-service-span-${process.env['CDK_DEFAULT_ACCOUNT'] ?? account}`,
        description: serviceSpan,
        assumeRolePolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'lambda.amazonaws.com' },
              Action: 'sts:AssumeRole',
            },
          ],
        },
      });
    }

    if (process.env.CDKD_TEST_SECRET_NAMED_REF === 'output') {
      new cdk.CfnOutput(this, 'SecretNamedRef', {
        value: cdk.Fn.sub(
          `{{resolve:ssm:cdkd-test-dynref-named-${process.env['CDK_DEFAULT_ACCOUNT'] ?? account}-\${Pw}}}`,
          { Pw: `{{resolve:secretsmanager:${literalSecretName}:SecretString:password}}` }
        ),
      });
      new cdk.CfnOutput(this, 'SecretNamedSecureRef', {
        value: cdk.Fn.sub(
          `{{resolve:ssm-secure:cdkd-test-dynref-named-${process.env['CDK_DEFAULT_ACCOUNT'] ?? account}-\${Pw}}}`,
          { Pw: `{{resolve:secretsmanager:${literalSecretName}:SecretString:password}}` }
        ),
      });
    }

    // Needs its own gate: a failing output such as OutputFailureLeak makes the deploy keep the old
    // outputs wholesale.
    if (process.env.CDKD_TEST_BASE64_LEAK === 'true') {
      new cdk.CfnOutput(this, 'Base64Secret', {
        value: cdk.Fn.base64(
          `{{resolve:secretsmanager:${literalSecretName}:SecretString:password}}`
        ),
      });
      new cdk.CfnOutput(this, 'Base64Pin', {
        value: cdk.Fn.base64(
          `port:{{resolve:secretsmanager:${literalSecretName}:SecretString:pin}}`
        ),
      });
      const scriptHead =
        process.env.CDKD_TEST_BASE64_EDIT === 'true'
          ? '#!/bin/bash\n# edited (issue 4451)\n'
          : '#!/bin/bash\n';
      new ssm.CfnParameter(this, 'Base64UserDataParam', {
        // Fixed name so verify.sh can sweep it: it holds the base64 of a script carrying the
        // password.
        name: `cdkd-test-dynref-b64-ud-${account}`,
        type: 'String',
        value: cdk.Fn.base64(
          `${scriptHead}PW={{resolve:secretsmanager:${literalSecretName}:SecretString:password}}\n`
        ),
      });
      const udInput = new cdk.CfnParameter(this, 'UdInput', {
        type: 'String',
        default: process.env.CDKD_TEST_UD_INPUT ?? 'one',
      });
      new ssm.CfnParameter(this, 'B64InputUdParam', {
        name: `cdkd-test-dynref-b64-in-${account}`,
        type: 'String',
        value: cdk.Fn.base64(
          `#!/bin/bash\nINPUT=${udInput.valueAsString}\nPW={{resolve:secretsmanager:${literalSecretName}:SecretString:password}}\n`
        ),
      });
    }
    // The end of `head` must overlap the start of `tail`, so one leaf holds both plaintexts
    // sharing those characters.
    if (process.env.CDKD_TEST_OVERLAP === 'true') {
      const overlapSecretName = `cdkd-test-dynref-overlap-${process.env['CDK_DEFAULT_ACCOUNT'] ?? account}`;
      const overlapSecret = new secretsmanager.Secret(this, 'OverlapSecret', {
        secretName: overlapSecretName,
        secretStringValue: cdk.SecretValue.unsafePlainText(
          JSON.stringify({ head: 'cdkd-ovl-head-shr4d', tail: 'shr4d-tail-cdkd-ovl' })
        ),
      });
      overlapSecret.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      // Stable logical id: verify.sh drops this record by name, and an L2 hash suffix would make
      // that a silent no-op.
      (overlapSecret.node.defaultChild as secretsmanager.CfnSecret).overrideLogicalId(
        'OverlapSecret'
      );
      const overlapParam = new ssm.CfnParameter(this, 'OverlapParam', {
        name: `cdkd-test-dynref-overlap-${account}`,
        type: 'String',
        value: `cdkd-ovl-head-{{resolve:secretsmanager:${overlapSecretName}:SecretString:tail}}`,
        description: `{{resolve:secretsmanager:${overlapSecretName}:SecretString:head}}`,
      });
      overlapParam.addDependency(overlapSecret.node.defaultChild as cdk.CfnResource);
    }
    // Each reader takes the secret from another resource's attribute, so only the producers name it.
    const echo = process.env.CDKD_TEST_ATTR_ECHO;
    if (echo !== undefined) {
      const echoSecretName = `cdkd-test-dynref-echo-${process.env['CDK_DEFAULT_ACCOUNT'] ?? account}`;
      const echoParam = (id: string, suffix: string, value: string, description?: string) =>
        new ssm.CfnParameter(this, id, {
          name: `cdkd-test-dynref-echo-${suffix}-${account}`,
          type: 'String',
          value,
          description,
        });
      const whole = echoParam(
        'EchoSource',
        'source',
        `{{resolve:secretsmanager:${echoSecretName}:SecretString:token}}`
      );
      // A token, because CDK splits a plain string at synthesis.
      const token = cdk.SecretValue.secretsManager(echoSecretName, {
        jsonField: 'token',
      }).unsafeUnwrap();
      const piece = echoParam(
        'EchoPieceSource',
        'piece-source',
        cdk.Fn.select(1, cdk.Fn.split(':', token))
      );
      const wholeRead = whole.getAtt('Value').toString();
      const pieceRead = piece.getAtt('Value').toString();
      const wholeReader = echoParam(
        'EchoWhole',
        'whole',
        wholeRead,
        echo === 'fail' ? 'failed' : 'steady'
      );
      const pieceReader = echoParam(
        'EchoPiece',
        'piece',
        pieceRead,
        echo === 'fail-piece' ? 'failed' : echo === 'true' ? undefined : 'edited'
      );
      echoParam('EchoJoined', 'joined', cdk.Fn.join('-', ['app', pieceRead]));
      // The reader itself cuts the piece, out of an attribute that repeats the whole secret.
      echoParam('EchoSplit', 'split', cdk.Fn.select(1, cdk.Fn.split(':', wholeRead)));
      if (echo === 'fail' || echo === 'fail-piece') {
        // allow-mode-gated-drop: failure-injection queue that never succeeds at CREATE; the rollback and every later phase correctly omit it.
        const failing = new sqs.CfnQueue(this, 'EchoFailQueue', { messageRetentionPeriod: 30 });
        failing.addDependency(echo === 'fail' ? wholeReader : pieceReader);
      }
      new cdk.CfnOutput(this, 'EchoWholeOut', {
        value: wholeRead,
        exportName: `${this.stackName}-echo-whole`,
      });
      new cdk.CfnOutput(this, 'EchoPieceOut', { value: pieceRead });
    }
    // Must be Fn::Sub: CDK rejects a literal export name with characters outside [A-Za-z0-9:-].
    // Keep U+09BC escaped (ASCII-only files).
    if (process.env.CDKD_TEST_MARK_SPLIT_EXPORT === 'true') {
      new cdk.CfnOutput(this, 'MarkSplitExport', {
        value: `{{resolve:secretsmanager:${literalSecretName}:SecretString:password}}`,
        exportName: cdk.Fn.sub('cdkd-dynref-mark-split-${Head}${Mark}${Tail}', {
          Head: 'cdkd-known-pw',
          Mark: '\u09bc',
          Tail: '-123',
        }),
      });
    }
    if (process.env.CDKD_TEST_FULLWIDTH_EXPORT === 'true') {
      new cdk.CfnOutput(this, 'FullWidthExport', {
        value: `{{resolve:secretsmanager:${literalSecretName}:SecretString:password}}`,
        exportName: cdk.Fn.sub('cdkd-dynref-fw-split-${Head}${Wide}', {
          Head: 'cdkd-known-pw',
          Wide: '\uff0d\uff11\uff12\uff13',
        }),
      });
    }
    new cdk.CfnOutput(this, 'PortLiteral', {
      value: `port:{{resolve:secretsmanager:${literalSecretName}:SecretString:pin}}`,
    });
    new cdk.CfnOutput(this, 'PortJoin', {
      value: `port:${secret.secretValueFromJson('pin').unsafeUnwrap()}`,
    });
  }
}
