import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as assets from 'aws-cdk-lib/aws-s3-assets';
import * as sqs from 'aws-cdk-lib/aws-sqs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class AppSyncStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updateMode = process.env['CDKD_TEST_UPDATE'] === 'true';
    const removalMode = process.env['CDKD_TEST_REMOVAL'] === 'true';
    const envMalformed = updateMode && process.env['CDKD_TEST_ENV_MALFORMED'] === 'true';
    const envRevert = updateMode && process.env['CDKD_TEST_ENV_REVERT'] === 'true';
    // A literal ApiId is enough: the move is refused before any AWS call.
    const schemaMove = updateMode && process.env['CDKD_TEST_SCHEMA_MOVE'] === 'true';

    const userPool = new cognito.CfnUserPool(this, 'AppSyncUserPool', {
      userPoolName: 'cdkd-appsync-example-pool',
    });

    const authorizerRole = new iam.CfnRole(this, 'AppSyncAuthorizerRole', {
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
      managedPolicyArns: ['arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole'],
    });

    const authorizerFn = new lambda.CfnFunction(this, 'AppSyncAuthorizerFunction', {
      runtime: 'nodejs22.x',
      handler: 'index.handler',
      role: authorizerRole.attrArn,
      code: {
        zipFile: 'exports.handler = async () => ({ isAuthorized: true });',
      },
    });

    new lambda.CfnPermission(this, 'AppSyncAuthorizerPermission', {
      action: 'lambda:InvokeFunction',
      functionName: authorizerFn.attrArn,
      principal: 'appsync.amazonaws.com',
    });

    const logsRole = new iam.CfnRole(this, 'AppSyncLogsRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'appsync.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
      managedPolicyArns: [
        'arn:aws:iam::aws:policy/service-role/AWSAppSyncPushToCloudWatchLogs',
      ],
    });

    const authGap = updateMode && process.env['CDKD_TEST_AUTH_GAP'] === 'true';
    new appsync.CfnGraphQLApi(this, 'AuthGapApi', {
      name: 'cdkd-appsync-example-authgap',
      authenticationType: 'OPENID_CONNECT',
      ...(authGap
        ? { ownerContact: 'cdkd-integ-authgap-changed' }
        : {
            ownerContact: 'cdkd-integ-authgap',
            openIdConnectConfig: { issuer: 'https://accounts.google.com' },
          }),
    });

    const graphqlApi = new appsync.CfnGraphQLApi(this, 'GraphQLApi', {
      name: updateMode ? 'cdkd-appsync-example-renamed' : 'cdkd-appsync-example',
      authenticationType: 'API_KEY',
      // apiType and visibility are create-only (a change replaces the API): keep them constant
      // across phases.
      apiType: 'GRAPHQL',
      visibility: 'GLOBAL',
      ...(removalMode
        ? {}
        : {
            xrayEnabled: true,
            logConfig: {
              cloudWatchLogsRoleArn: logsRole.attrArn,
              fieldLogLevel: updateMode ? 'ALL' : 'ERROR',
            },
            introspectionConfig: updateMode ? 'ENABLED' : 'DISABLED',
            queryDepthLimit: updateMode ? 8 : 5,
            resolverCountLimit: updateMode ? 200 : 100,
            ownerContact: envMalformed
              ? 'cdkd-integ-malformed'
              : updateMode
                ? 'cdkd-integ-updated'
                : 'cdkd-integ',
            environmentVariables: envRevert
              ? { CdkdStage: 'reverting', CdkdExtra: 'added' }
              : updateMode
                ? { CdkdStage: 'updated', CdkdExtra: 'added' }
                : { CdkdStage: 'baseline' },
            additionalAuthenticationProviders: [
              {
                authenticationType: 'AWS_IAM',
              },
              {
                authenticationType: 'OPENID_CONNECT',
                openIdConnectConfig: {
                  issuer: 'https://accounts.google.com',
                  clientId: updateMode ? 'cdkd-updated-client' : 'cdkd-client',
                  iatTtl: 60000,
                  authTtl: 120000,
                },
              },
              {
                authenticationType: 'AMAZON_COGNITO_USER_POOLS',
                userPoolConfig: {
                  userPoolId: userPool.ref,
                  awsRegion: this.region,
                },
              },
              {
                authenticationType: 'AWS_LAMBDA',
                lambdaAuthorizerConfig: {
                  authorizerUri: authorizerFn.attrArn,
                  authorizerResultTtlInSeconds: updateMode ? 60 : 30,
                },
              },
            ],
          }),
      // RETAINED in the removal phase, so a reset of the whole config cannot pass.
      enhancedMetricsConfig: {
        resolverLevelMetricsBehavior: 'PER_RESOLVER_METRICS',
        dataSourceLevelMetricsBehavior: 'PER_DATA_SOURCE_METRICS',
        operationLevelMetricsConfig: 'DISABLED',
      },
    });

    // addPropertyOverride on purpose: the L1 validator refuses an object value.
    if (envMalformed) {
      graphqlApi.addPropertyOverride('EnvironmentVariables.CdkdExtra', {
        nested: 'cdkd-integ-not-a-string',
      });
    }

    // allow-mode-gated-drop: failure-injection queue that never succeeds at CREATE; the rollback and every later step correctly omit it.
    if (envRevert) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${cdk.Stack.of(this).stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      // Must follow the API's env-var update, so the rollback journal holds it.
      failing.addDependency(graphqlApi);
    }

    const apiKey = new appsync.CfnApiKey(this, 'ApiKey', {
      apiId: graphqlApi.attrApiId,
    });

    // No `schema {}` block on purpose (drift must stay clean though AWS's SDL adds one);
    // `getItemV2` stays in all phases.
    const schema = new appsync.CfnGraphQLSchema(this, 'GraphQLSchema', {
      apiId: schemaMove ? 'cdkdintegnosuchapi5359' : graphqlApi.attrApiId,
      definition: `
type Item {
  id: ID!
  name: String
}

type Query {
  getItem(id: ID!): Item
  getItemV2(id: ID!): Item
}
`,
    });

    const table = new dynamodb.Table(this, 'AppSyncDataTable', {
      partitionKey: {
        name: 'id',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const appsyncRole = new iam.Role(this, 'AppSyncDynamoDBRole', {
      assumedBy: new iam.ServicePrincipal('appsync.amazonaws.com'),
    });

    table.grantReadWriteData(appsyncRole);

    const dataSource = new appsync.CfnDataSource(this, 'DynamoDBDataSource', {
      apiId: graphqlApi.attrApiId,
      name: 'ItemsTableDataSource',
      type: 'AMAZON_DYNAMODB',
      dynamoDbConfig: {
        awsRegion: this.region,
        tableName: table.tableName,
      },
      serviceRoleArn: appsyncRole.roleArn,
    });

    const resolver = new appsync.CfnResolver(this, 'GetItemResolver', {
      apiId: graphqlApi.attrApiId,
      typeName: 'Query',
      fieldName: 'getItem',
      dataSourceName: dataSource.attrName,
      requestMappingTemplate: `{
  "version": "2017-02-28",
  "operation": "GetItem",
  "key": {
    "id": $util.dynamodb.toDynamoDBJson($ctx.args.id)
  }
}`,
      responseMappingTemplate: '$util.toJson($ctx.result)',
      ...(removalMode ? {} : { metricsConfig: 'ENABLED' }),
    });

    resolver.addDependency(schema);
    resolver.addDependency(dataSource);

    const requestTemplateAsset = new assets.Asset(this, 'GetItemV2RequestTemplate', {
      path: path.join(
        __dirname,
        'templates',
        updateMode ? 'get-item-request-v2.vtl' : 'get-item-request-v1.vtl'
      ),
    });
    const responseTemplateAsset = new assets.Asset(this, 'GetItemV2ResponseTemplate', {
      path: path.join(__dirname, 'templates', 'get-item-response.vtl'),
    });
    const s3TemplateResolver = new appsync.CfnResolver(this, 'GetItemV2Resolver', {
      apiId: graphqlApi.attrApiId,
      typeName: 'Query',
      fieldName: 'getItemV2',
      dataSourceName: dataSource.attrName,
      requestMappingTemplateS3Location: requestTemplateAsset.s3ObjectUrl,
      responseMappingTemplateS3Location: responseTemplateAsset.s3ObjectUrl,
    });
    s3TemplateResolver.addDependency(schema);
    s3TemplateResolver.addDependency(dataSource);

    // The EventBridge data source keeps its MetricsConfig in the removal phase, proving the
    // resolver's MetricsConfig removal is not a blanket wipe.
    const eventBus = new events.CfnEventBus(this, 'AppSyncEventBus', {
      name: 'cdkd-appsync-example-bus',
    });
    const eventBridgeRole = new iam.Role(this, 'AppSyncEventBridgeRole', {
      assumedBy: new iam.ServicePrincipal('appsync.amazonaws.com'),
    });
    eventBridgeRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['events:PutEvents'],
        resources: [eventBus.attrArn],
      })
    );
    new appsync.CfnDataSource(this, 'EventBridgeDataSource', {
      apiId: graphqlApi.attrApiId,
      name: 'EventBridgeDataSource',
      type: 'AMAZON_EVENTBRIDGE',
      description: updateMode ? 'cdkd-integ-updated' : 'cdkd-integ',
      serviceRoleArn: eventBridgeRole.roleArn,
      eventBridgeConfig: { eventBusArn: eventBus.attrArn },
      metricsConfig: 'ENABLED',
    });

    const httpRole = new iam.Role(this, 'AppSyncHttpRole', {
      assumedBy: new iam.ServicePrincipal('appsync.amazonaws.com'),
    });
    httpRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['states:StartExecution'],
        resources: ['*'],
      })
    );
    new appsync.CfnDataSource(this, 'HttpDataSource', {
      apiId: graphqlApi.attrApiId,
      name: 'HttpDataSource',
      type: 'HTTP',
      serviceRoleArn: httpRole.roleArn,
      httpConfig: {
        // Endpoint stays constant: removal must drop AuthorizationConfig without wiping the whole
        // HttpConfig.
        endpoint: `https://states.${this.region}.amazonaws.com`,
        ...(removalMode
          ? {}
          : {
              authorizationConfig: {
                authorizationType: 'AWS_IAM',
                awsIamConfig: {
                  // Derived from the deploy region: a literal could equal the baseline and make
                  // the update assertion vacuous.
                  signingRegion:
                    updateMode === false
                      ? this.region
                      : this.region === 'us-west-2'
                        ? 'us-east-2'
                        : 'us-west-2',
                  signingServiceName: 'states',
                },
              },
            }),
      },
    });

    const deltaSyncTable = new dynamodb.Table(this, 'AppSyncDeltaSyncTable', {
      partitionKey: { name: 'ds_pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'ds_sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const versionedRole = new iam.Role(this, 'AppSyncVersionedRole', {
      assumedBy: new iam.ServicePrincipal('appsync.amazonaws.com'),
    });
    table.grantReadWriteData(versionedRole);
    deltaSyncTable.grantReadWriteData(versionedRole);
    new appsync.CfnDataSource(this, 'VersionedDynamoDBDataSource', {
      apiId: graphqlApi.attrApiId,
      name: 'VersionedItemsDataSource',
      type: 'AMAZON_DYNAMODB',
      serviceRoleArn: versionedRole.roleArn,
      dynamoDbConfig: {
        awsRegion: this.region,
        tableName: table.tableName,
        // `versioned` stays true in the removal phase, so a reset of the whole DynamoDBConfig
        // cannot pass.
        versioned: true,
        ...(removalMode
          ? {}
          : {
              deltaSyncConfig: {
                baseTableTtl: updateMode ? '86400' : '43200',
                deltaSyncTableName: deltaSyncTable.tableName,
                deltaSyncTableTtl: updateMode ? '2880' : '1440',
              },
            }),
      },
    });

    new appsync.CfnDataSource(this, 'TypeSwitchDataSource', {
      apiId: graphqlApi.attrApiId,
      name: 'TypeSwitchDataSource',
      type: updateMode ? 'HTTP' : 'NONE',
      ...(updateMode ? { httpConfig: { endpoint: 'https://example.com' } } : {}),
    });

    new cdk.CfnOutput(this, 'GraphQLApiUrl', {
      value: graphqlApi.attrGraphQlUrl,
      description: 'AppSync GraphQL API URL',
    });

    new cdk.CfnOutput(this, 'GraphQLApiId', {
      value: graphqlApi.attrApiId,
      description: 'AppSync GraphQL API ID',
    });

    new cdk.CfnOutput(this, 'ApiKeyValue', {
      value: apiKey.attrApiKey,
      description: 'AppSync API Key',
    });

    new cdk.CfnOutput(this, 'TableName', {
      value: table.tableName,
      description: 'DynamoDB table name',
    });

    new cdk.CfnOutput(this, 'DataSourceRef', {
      value: dataSource.ref,
      description: 'Ref of the DynamoDB DataSource — must be its real ARN',
    });

    new cdk.CfnOutput(this, 'ResolverRef', {
      value: resolver.ref,
      description: 'Ref of the GetItem Resolver — must be its real ARN',
    });

    new cdk.CfnOutput(this, 'ApiKeyRef', {
      value: apiKey.ref,
      description: 'Ref of the ApiKey — must be its real ARN (singular apikey segment)',
    });
  }
}
