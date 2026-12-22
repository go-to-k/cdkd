import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import {
  AuthenticationMethod,
  ConfluentSchemaRegistry,
  SelfManagedKafkaEventSource,
} from 'aws-cdk-lib/aws-lambda-event-sources';

/**
 * covers: AWS::Lambda::EventSourceMapping
 * covers: AWS::Lambda::Function
 * covers: AWS::SecretsManager::Secret
 * covers: AWS::IAM::Role
 */
export class LambdaEsmSelfManagedKafkaStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = isUpdate && process.env.CDKD_TEST_REMOVAL === 'true';
    const isDefaults = isRemoval && process.env.CDKD_TEST_ESM_DEFAULTS === 'true';
    const isTopicChange = isDefaults && process.env.CDKD_TEST_ESM_TOPIC === 'true';
    const modeChange = isDefaults ? process.env.CDKD_TEST_ESM_MODE : undefined;

    const secret = new secretsmanager.Secret(this, 'KafkaAuth', {
      secretName: `${this.stackName}-kafka-auth`,
      description: 'cdkd integ placeholder SASL/SCRAM credentials (never used)',
      secretObjectValue: {
        username: cdk.SecretValue.unsafePlainText('cdkd-integ'),
        password: cdk.SecretValue.unsafePlainText('cdkd-integ-placeholder'),
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const fn = new lambda.Function(this, 'Fn', {
      functionName: `${this.stackName}-fn`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler=async()=>({});'),
    });

    fn.addEventSource(
      new SelfManagedKafkaEventSource({
        bootstrapServers: ['b-1.cdkd-integ.example.com:9092', 'b-2.cdkd-integ.example.com:9092'],
        topic: 'cdkd-integ-topic',
        secret,
        authenticationMethod: AuthenticationMethod.SASL_SCRAM_512_AUTH,
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        batchSize: isUpdate ? 20 : 10,
        ...(isUpdate &&
          !isDefaults && { provisionedPollerConfig: { minimumPollers: 1, maximumPollers: 2 } }),
        ...(isUpdate &&
          !isRemoval && {
            schemaRegistryConfig: new ConfluentSchemaRegistry({
              schemaRegistryUri: 'https://schema-registry.cdkd-integ.example.com',
              eventRecordFormat: lambda.EventRecordFormat.JSON,
              authenticationType: lambda.KafkaSchemaRegistryAccessConfigType.BASIC_AUTH,
              secret,
              schemaValidationConfigs: [
                { attribute: lambda.KafkaSchemaValidationAttribute.VALUE },
              ],
            }),
          }),
        enabled: false,
      })
    );

    // The L2 fills an omitted batchSize with 100, so only a deletion override drops it.
    const cfnEsm = fn.node
      .findAll()
      .find((c): c is lambda.CfnEventSourceMapping => c instanceof lambda.CfnEventSourceMapping);
    if (cfnEsm === undefined) throw new Error('no CfnEventSourceMapping under the function');
    cfnEsm.addPropertyOverride('MaximumBatchingWindowInSeconds', 0);
    cfnEsm.addPropertyOverride('Tags', [{ Key: 'cdkd-5356-novalue' }]);
    // On the L1: the L2 puts the topic in the construct id, so changing it there creates a new
    // logical ID, not an update.
    if (isTopicChange) cfnEsm.addPropertyOverride('Topics', ['cdkd-integ-topic-5356']);
    if (isDefaults) cfnEsm.addPropertyDeletionOverride('BatchSize');
    else if (isUpdate) cfnEsm.addPropertyOverride('LoggingConfig', { SystemLogLevel: 'WARN' });
    if (isUpdate && !isRemoval) {
      cfnEsm.addPropertyOverride('MaximumRetryAttempts', 3);
      cfnEsm.addPropertyOverride('MaximumRecordAgeInSeconds', 3600);
    }
    if (isUpdate && !isDefaults) cfnEsm.addPropertyOverride('BisectBatchOnFunctionError', true);
    if (isDefaults && process.env.CDKD_TEST_ESM_LEAVE_8006 === 'declared') {
      cfnEsm.addPropertyOverride('BisectBatchOnFunctionError', true);
      cfnEsm.addPropertyOverride('MaximumRetryAttempts', 3);
    }
    if (!isUpdate && process.env.CDKD_TEST_ESM_ROLLBACK_7727 === 'true') {
      cfnEsm.addPropertyOverride('ProvisionedPollerConfig', { MinimumPollers: 1, MaximumPollers: 2 });
      cfnEsm.addPropertyOverride('BisectBatchOnFunctionError', true);
      cfnEsm.addPropertyOverride('MaximumRetryAttempts', 3);
      cfnEsm.addPropertyOverride('MaximumRecordAgeInSeconds', 3600);
      const fail = new sqs.CfnQueue(this, 'Fail7727', { messageRetentionPeriod: 10 });
      fail.addDependency(cfnEsm);
    }

    const queueEsm = new lambda.CfnEventSourceMapping(this, 'QueueEsm', {
      functionName: fn.functionName,
      topics: ['cdkd-integ-queue-topic'],
      enabled: false,
      batchSize: isUpdate ? 20 : 10,
      selfManagedEventSource: {
        endpoints: { kafkaBootstrapServers: ['b-1.cdkd-integ.example.com:9092'] },
      },
      sourceAccessConfigurations: [{ type: 'SASL_SCRAM_512_AUTH', uri: secret.secretArn }],
    });
    // ConsumerGroupId keeps the config block in the template when CDKD_TEST_ESM_MODE=removed drops
    // only the mode.
    queueEsm.addPropertyOverride('SelfManagedKafkaEventSourceConfig.ConsumerGroupId', 'cdkd-7910-group');
    if (modeChange !== 'removed')
      queueEsm.addPropertyOverride(
        'SelfManagedKafkaEventSourceConfig.ConsumptionMode',
        modeChange === undefined || modeChange === 'queue' ? 'Queue' : 'Stream'
      );
    if (modeChange === 'stream-sp') queueEsm.addPropertyOverride('StartingPosition', 'TRIM_HORIZON');
    if (fn.role !== undefined) queueEsm.node.addDependency(fn.role);

    const accessEsm = new lambda.CfnEventSourceMapping(this, 'AccessEsm', {
      functionName: fn.functionName,
      topics: ['cdkd-integ-access-topic'],
      enabled: false,
      startingPosition: 'TRIM_HORIZON',
      selfManagedEventSource: {
        endpoints: { kafkaBootstrapServers: ['b-1.cdkd-integ.example.com:9092'] },
      },
      ...(process.env.CDKD_TEST_ESM_SAC_7538 !== 'true' && {
        sourceAccessConfigurations: [{ type: 'SASL_SCRAM_512_AUTH', uri: secret.secretArn }],
      }),
    });
    if (process.env.CDKD_TEST_ESM_CG_7538 !== 'true') {
      accessEsm.addPropertyOverride('SelfManagedKafkaEventSourceConfig.ConsumerGroupId', 'cdkd-7538-group');
    }
    if (fn.role !== undefined) accessEsm.node.addDependency(fn.role);
  }
}
