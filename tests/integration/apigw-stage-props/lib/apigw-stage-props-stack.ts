import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

/**
 * covers: AWS::ApiGateway::RestApi
 * covers: AWS::ApiGateway::Method
 * covers: AWS::ApiGateway::Deployment
 * covers: AWS::ApiGateway::Stage
 * covers: AWS::ApiGateway::ClientCertificate
 * covers: AWS::ApiGateway::DocumentationPart
 * covers: AWS::ApiGateway::DocumentationVersion
 * covers: AWS::SecretsManager::Secret
 * covers: AWS::Logs::LogGroup
 * covers: AWS::ApiGateway::Account
 */
export class ApigwStagePropsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = isUpdate && process.env.CDKD_TEST_REMOVAL === 'true';
    const referentsGone = isRemoval && process.env.CDKD_TEST_REFERENT_REMOVAL === 'true';
    const certGone = referentsGone && process.env.CDKD_TEST_CERT_REMOVAL === 'true';
    const memberCanaryGone = certGone && process.env.CDKD_TEST_MEMBER_CANARY_REMOVAL === 'true';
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

    const clientCert = certGone
      ? undefined
      : new apigateway.CfnClientCertificate(this, 'ClientCert', {
      description: 'cdkd-stage-props-cert',
    });

    const docPart = new apigateway.CfnDocumentationPart(this, 'ApiDoc', {
      restApiId: api.ref,
      location: { type: 'API' },
      properties: JSON.stringify({ info: { description: 'cdkd-10009' } }),
    });
    const docVersion = (id: string, documentationVersion: string): apigateway.CfnDocumentationVersion => {
      const version = new apigateway.CfnDocumentationVersion(this, id, {
        restApiId: api.ref,
        documentationVersion,
      });
      version.addDependency(docPart);
      return version;
    };
    const mainDocs = certGone ? undefined : docVersion('MainDocs', 'docs-main');
    const unnamedDocs = referentsGone ? undefined : docVersion('UnnamedDocs', 'docs-unnamed');

    const logGroup = new logs.CfnLogGroup(this, 'AccessLogs', {
      logGroupName: 'cdkd-stage-props-logs',
      retentionInDays: 1,
    });
    logGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // API Gateway rejects the `:*`-suffixed log-group ARN from Fn::GetAtt, so build the bare one.
    const accessLogArn = this.formatArn({
      service: 'logs',
      resource: 'log-group',
      resourceName: 'cdkd-stage-props-logs',
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    });

    // Access logging needs the account-level CloudWatch role; set our own, as one left by an
    // earlier run may be gone.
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

    const descriptionSecret = new secretsmanager.CfnSecret(this, 'DescriptionSecret', {
      // Fixed name: verify.sh's cleanup finds the secret by it.
      name: 'cdkd-stage-props-desc-secret',
      generateSecretString: { passwordLength: 24, excludePunctuation: true },
    });
    descriptionSecret.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const stage = new apigateway.CfnStage(this, 'Stage', {
      restApiId: api.ref,
      stageName: 'live',
      deploymentId: deployment.ref,
      variables: { flag: isRemoval ? 'removal' : 'main' },
      // Keep the tag declared: drift does not compare an undeclared key captured empty.
      tags: [{ key: 'cdkdIntegStage', value: 'original' }],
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
            documentationVersion: 'docs-main',
            tracingEnabled: true,
            description: cdk.Fn.join('', [
              'cdkd-7538-stage-description-',
              cdk.SecretValue.secretsManager(descriptionSecret.ref).unsafeUnwrap(),
            ]),
          }),
    });
    stage.addDependency(logGroup);
    stage.addDependency(account);
    // The certificate stays attached without a Ref, so this dependency makes destroy delete the
    // stage first.
    if (clientCert) stage.addDependency(clientCert);
    if (mainDocs) stage.addDependency(mainDocs);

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
      ...(unnamedDocs && { documentationVersion: 'docs-unnamed' }),
      ...(canaryDeployment && {
        canarySetting: { percentTraffic: 5, deploymentId: canaryDeployment.ref },
      }),
    });

    if (unnamedDocs) unnamedStage.addDependency(unnamedDocs);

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
      accessLogSetting: {
        ...(!isRemoval && { destinationArn: accessLogArn }),
        ...(!isUpdate && { format: '{"requestId":"$context.requestId"}' }),
      },
    });
    // An L1 may drop an empty nested block from the template: spell `{}` out.
    if (isRemoval) memberStage.addPropertyOverride('AccessLogSetting', {});
    memberStage.addDependency(logGroup);
    memberStage.addDependency(account);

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
