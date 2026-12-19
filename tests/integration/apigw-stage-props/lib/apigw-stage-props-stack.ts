import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

/**
 * AWS::ApiGateway::Stage SDK-unwired property backfill fixture (issue #609).
 *
 * covers: AWS::ApiGateway::RestApi
 * covers: AWS::ApiGateway::Method
 * covers: AWS::ApiGateway::Deployment
 * covers: AWS::ApiGateway::Stage
 * covers: AWS::ApiGateway::ClientCertificate
 * covers: AWS::SecretsManager::Secret
 * covers: AWS::Logs::LogGroup
 * covers: AWS::ApiGateway::Account
 *
 * Exercises the formerly SDK-unwired Stage properties end to end via L1s
 * (the L2 RestApi's deployOptions cannot express ClientCertificateId or a
 * canary block directly):
 *
 * - Phase 1: AccessLogSetting (post-create UpdateStage patch delivery),
 *   CanarySetting (PercentTraffic + DeploymentId + StageVariableOverrides +
 *   UseStageCache), ClientCertificateId (post-create patch).
 * - Phase 1 also sets TracingEnabled and Description.
 * - Phase 2 (CDKD_TEST_UPDATE=true): AccessLogSetting, ClientCertificateId,
 *   TracingEnabled and Description REMOVED. CloudFormation keeps all four
 *   (go-to-k/cdkd#7538, real A/B), so cdkd sends nothing for them. The
 *   companion change: CanarySetting kept with PercentTraffic 10 -> 25 and
 *   the StageVariableOverrides key dropped, which CloudFormation keeps
 *   (go-to-k/cdkd#7869), as it keeps a method-setting member dropped while
 *   its entry stays (MetricsEnabled, ThrottlingBurstLimit). The block also
 *   drops DeploymentId and UseStageCache (true); CloudFormation keeps both
 *   (go-to-k/cdkd#7776), where cdkd used to send `false` and an empty
 *   deployment id that API Gateway refuses.
 * - Phase 2c (CDKD_TEST_REMOVAL=true, with CDKD_TEST_UPDATE): CanarySetting
 *   REMOVED as a whole, which CloudFormation keeps too (#7538); the
 *   companion change moves the `flag` stage variable main -> removal.
 *
 * CacheClusterEnabled / CacheClusterSize are NOT exercised live: a stage
 * cache cluster takes ~20-30 minutes to provision and bills per hour; the
 * wire shape is pinned by unit tests (see the PR body's recorded decision).
 * DocumentationVersion needs a DocumentationPart/Version resource pair and
 * stays unit-only for the same fixture-scope reason.
 *
 * - Phase 2d (CDKD_TEST_REFERENT_REMOVAL=true, with the two above):
 *   `UnnamedStage` drops its ClientCertificateId AND the certificate
 *   resource, and its CanarySetting AND the canary's own Deployment, in ONE
 *   deploy. API Gateway refuses to delete a certificate or deployment a stage
 *   still references, so cdkd detaches both before the deletes
 *   (go-to-k/cdkd#7538; CloudFormation leaves both live outside the stack).
 *
 * - Phase 2e (CDKD_TEST_CERT_REMOVAL=true, with all of the above): the
 *   `ClientCert` resource leaves the stack while the stage still holds it
 *   (its reference was removed, and kept, in phase 2). The certificate's
 *   delete is refused while the stage references it; cdkd detaches the stage
 *   and deletes again (go-to-k/cdkd#7538).
 *
 * - Phase 2f (CDKD_TEST_MEMBER_CANARY_REMOVAL=true, with all of the above):
 *   `MemberCanaryStage` keeps its CanarySetting block but drops DeploymentId,
 *   and `MemberCanaryDeployment` leaves the stack. CloudFormation reports the
 *   delete done and leaves the deployment serving the canary; cdkd refuses
 *   it with a working remedy (go-to-k/cdkd#7784).
 *   The same stage's AccessLogSetting drops Format in phase 2, then
 *   DestinationArn in phase 2c (`{}`): CloudFormation keeps both live, where
 *   cdkd sent an empty value API Gateway refuses (go-to-k/cdkd#7943).
 * - Phase 2g (CDKD_TEST_MEMBER_CANARY_BLOCK_REMOVAL=true, with 2f): the remedy,
 *   `MemberCanaryStage`'s CanarySetting block removed; cdkd detaches the canary
 *   (read live: the record names no deployment) and deletes the deployment.
 *
 * go-to-k/cdkd#7602: the phase-1 Description embeds a
 * `{{resolve:secretsmanager:...}}` reference to a generated secret. Phase 2
 * removes it and AWS keeps the resolved text, so every later readback holds
 * the plaintext under a key the template no longer sets; verify.sh asserts no
 * version of `state.json` ever holds it.
 *
 * go-to-k/cdkd#7366: a second stage, `UnnamedStage`, declares no StageName.
 * CloudFormation generates one; cdkd refused the create before the fix.
 */
export class ApigwStagePropsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = isUpdate && process.env.CDKD_TEST_REMOVAL === 'true';
    const referentsGone = isRemoval && process.env.CDKD_TEST_REFERENT_REMOVAL === 'true';
    const certGone = referentsGone && process.env.CDKD_TEST_CERT_REMOVAL === 'true';
    // go-to-k/cdkd#7784 (phase 2f): the member stage drops its canary
    // DeploymentId AND that deployment leaves the stack.
    const memberCanaryGone = certGone && process.env.CDKD_TEST_MEMBER_CANARY_REMOVAL === 'true';
    // Phase 2g: the remedy — the member stage's CanarySetting block removed.
    const memberCanaryBlockGone =
      memberCanaryGone && process.env.CDKD_TEST_MEMBER_CANARY_BLOCK_REMOVAL === 'true';

    const api = new apigateway.CfnRestApi(this, 'Api', {
      name: 'cdkd-stage-props-api',
    });

    const method = new apigateway.CfnMethod(this, 'RootGet', {
      restApiId: api.ref,
      resourceId: api.attrRootResourceId,
      httpMethod: 'GET',
      authorizationType: 'NONE',
      integration: {
        type: 'MOCK',
        requestTemplates: { 'application/json': '{"statusCode": 200}' },
        integrationResponses: [{ statusCode: '200' }],
      },
      methodResponses: [{ statusCode: '200' }],
    });

    const deployment = new apigateway.CfnDeployment(this, 'Deployment', {
      restApiId: api.ref,
    });
    deployment.addDependency(method);

    // Phase 2e (go-to-k/cdkd#7538): the certificate the stage still holds,
    // kept since phase 2 removed the reference, leaves the stack.
    const clientCert = certGone
      ? undefined
      : new apigateway.CfnClientCertificate(this, 'ClientCert', {
      description: 'cdkd-stage-props-cert',
    });

    const logGroup = new logs.CfnLogGroup(this, 'AccessLogs', {
      logGroupName: 'cdkd-stage-props-logs',
      retentionInDays: 1,
    });
    logGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // API Gateway rejects the CloudWatch `:*`-suffixed log-group ARN that
    // Fn::GetAtt returns — build the bare log-group ARN instead.
    const accessLogArn = this.formatArn({
      service: 'logs',
      resource: 'log-group',
      resourceName: 'cdkd-stage-props-logs',
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    });

    // Access logging needs the account-level CloudWatch role, so the fixture
    // sets its own instead of depending on whatever an earlier run left there.
    // The role is DESTROYed with the stack: the account setting then points
    // at a deleted role, which the next run's Account resource overwrites.
    const cloudWatchRole = new iam.Role(this, 'ApiGatewayCloudWatchRole', {
      assumedBy: new iam.ServicePrincipal('apigateway.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'service-role/AmazonAPIGatewayPushToCloudWatchLogs'
        ),
      ],
    });
    cloudWatchRole.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const account = new apigateway.CfnAccount(this, 'Account', {
      cloudWatchRoleArn: cloudWatchRole.roleArn,
    });

    // go-to-k/cdkd#7602: a generated value nothing in the template spells.
    const descriptionSecret = new secretsmanager.CfnSecret(this, 'DescriptionSecret', {
      // Named so verify.sh's cleanup can find it after a failed run.
      name: 'cdkd-stage-props-desc-secret',
      generateSecretString: { passwordLength: 24, excludePunctuation: true },
    });
    descriptionSecret.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const stage = new apigateway.CfnStage(this, 'Stage', {
      restApiId: api.ref,
      stageName: 'live',
      deploymentId: deployment.ref,
      variables: { flag: isRemoval ? 'removal' : 'main' },
      // go-to-k/cdkd#6696: a declared tag, so verify.sh can change it out of
      // band and expect Tags drift (an undeclared, empty-captured key is not
      // compared by design).
      tags: [{ key: 'cdkdIntegStage', value: 'original' }],
      // go-to-k/cdkd#7869: phase 2 drops MetricsEnabled and
      // ThrottlingBurstLimit while the entry stays (its rate limit changes);
      // CloudFormation keeps both live values.
      methodSettings: [
        {
          resourcePath: '/*',
          httpMethod: '*',
          throttlingRateLimit: isUpdate ? 11 : 10,
          ...(isUpdate ? {} : { metricsEnabled: true, throttlingBurstLimit: 20 }),
        },
      ],
      ...(isRemoval
        ? {}
        : {
            // go-to-k/cdkd#7776: phase 2 drops DeploymentId and UseStageCache
            // while the block stays; CloudFormation keeps both live values.
            canarySetting: {
              percentTraffic: isUpdate ? 25 : 10,
              ...(isUpdate
                ? {}
                : {
                    deploymentId: deployment.ref,
                    useStageCache: true,
                    stageVariableOverrides: { flag: 'canary' },
                  }),
            },
          }),
      ...(isUpdate
        ? {}
        : {
            accessLogSetting: {
              destinationArn: accessLogArn,
              format: '{"requestId":"$context.requestId","status":"$context.status"}',
            },
            clientCertificateId: clientCert!.ref,
            tracingEnabled: true,
            description: cdk.Fn.join('', [
              'cdkd-7538-stage-description-',
              cdk.SecretValue.secretsManager(descriptionSecret.ref).unsafeUnwrap(),
            ]),
          }),
    });
    stage.addDependency(logGroup);
    stage.addDependency(account);
    // #7538: the removed ClientCertificateId stays attached, so the stage
    // must go before the certificate on destroy (no Ref orders it any more).
    if (clientCert) stage.addDependency(clientCert);

    // go-to-k/cdkd#7366: a stage WITHOUT a name, on the same deployment.
    // go-to-k/cdkd#7538: the unnamed stage's own certificate and canary
    // deployment, both removed WITH the stage's reference in phase 2d.
    const unnamedCert = referentsGone
      ? undefined
      : new apigateway.CfnClientCertificate(this, 'UnnamedStageCert', {
          description: 'cdkd-stage-props-cert-2',
        });
    let canaryDeployment: apigateway.CfnDeployment | undefined;
    if (!referentsGone) {
      canaryDeployment = new apigateway.CfnDeployment(this, 'CanaryDeployment', {
        restApiId: api.ref,
        description: 'cdkd-7538-canary',
      });
      canaryDeployment.addDependency(method);
    }
    const unnamedStage = new apigateway.CfnStage(this, 'UnnamedStage', {
      restApiId: api.ref,
      deploymentId: deployment.ref,
      description: 'cdkd #7366: no stage name declared',
      ...(unnamedCert && { clientCertificateId: unnamedCert.ref }),
      ...(canaryDeployment && {
        canarySetting: { percentTraffic: 5, deploymentId: canaryDeployment.ref },
      }),
    });

    // go-to-k/cdkd#7784: a third stage whose canary keeps its block while its
    // DeploymentId and that deployment leave the stack in phase 2f.
    let memberCanaryDeployment: apigateway.CfnDeployment | undefined;
    if (!memberCanaryGone) {
      memberCanaryDeployment = new apigateway.CfnDeployment(this, 'MemberCanaryDeployment', {
        restApiId: api.ref,
        description: 'cdkd-7784-member-canary',
      });
      memberCanaryDeployment.addDependency(method);
    }
    const memberStage = new apigateway.CfnStage(this, 'MemberCanaryStage', {
      restApiId: api.ref,
      stageName: 'member',
      deploymentId: deployment.ref,
      ...(!memberCanaryBlockGone && {
        canarySetting: {
          percentTraffic: 10,
          ...(memberCanaryDeployment && { deploymentId: memberCanaryDeployment.ref }),
        },
      }),
      // go-to-k/cdkd#7943: phase 2 drops Format while the block stays, phase
      // 2c DestinationArn too (an empty block, below). CloudFormation keeps
      // both live; cdkd sent an empty value API Gateway refuses.
      accessLogSetting: {
        ...(!isRemoval && { destinationArn: accessLogArn }),
        ...(!isUpdate && { format: '{"requestId":"$context.requestId"}' }),
      },
    });
    // An L1 may drop an empty nested block from the template: spell `{}` out.
    if (isRemoval) memberStage.addPropertyOverride('AccessLogSetting', {});
    memberStage.addDependency(logGroup);
    memberStage.addDependency(account);

    // go-to-k/cdkd#8647: a canary declaring no DeploymentId takes the stage's
    // own deployment, as CloudFormation fills it; cdkd's CreateStage was
    // refused ("Deployment id must be non-empty") before the fix.
    new apigateway.CfnStage(this, 'CanaryFillStage', {
      restApiId: api.ref,
      stageName: 'canaryfill',
      deploymentId: deployment.ref,
      canarySetting: { percentTraffic: 10 },
    });

    new cdk.CfnOutput(this, 'RestApiId', { value: api.ref });
    new cdk.CfnOutput(this, 'StageName', { value: stage.ref });
    new cdk.CfnOutput(this, 'UnnamedStageName', { value: unnamedStage.ref });
  }
}
