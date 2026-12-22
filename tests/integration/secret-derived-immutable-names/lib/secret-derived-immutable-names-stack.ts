import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as ssm from 'aws-cdk-lib/aws-ssm';

class QueueReaderChild extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps & { update: boolean }) {
    super(scope, id, props);
    // Logical id pinned: the child's cdkd state key is `<parent>~QueueReaderChild`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('QueueReaderChild');
    const queueArn = new cdk.CfnParameter(this, 'QueueArn', { type: 'String' });
    queueArn.overrideLogicalId('QueueArn');
    const queueUrl = new cdk.CfnParameter(this, 'QueueUrl', { type: 'String' });
    queueUrl.overrideLogicalId('QueueUrl');
    const childPolicy = new sqs.CfnQueuePolicy(this, 'ChildQueuePolicy', {
      queues: [queueUrl.valueAsString],
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'SdinChildReader',
            Effect: 'Allow',
            Principal: { AWS: cdk.Stack.of(this).account },
            Action: 'sqs:GetQueueAttributes',
            Resource: queueArn.valueAsString,
          },
        ],
      },
    });
    childPolicy.overrideLogicalId('ChildQueuePolicy');
    new ssm.CfnParameter(this, 'ChildQueueArn', {
      name: process.env.SDIN_CHILD_PARAM_NAME ?? '/cdkd-integ/sdin-unset/child-queue-arn',
      type: 'String',
      value: queueArn.valueAsString,
      description:
        process.env.SDIN_READER_EDIT === 'true'
          ? 'cdkd integ: reader edited'
          : props.update
            ? 'cdkd integ: updated'
            : 'cdkd integ: initial',
    });
  }
}

const NEVER_MATCHES = '^cdkd-integ-never-matches$';

class PromoReaderChild extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps & { secretName: string }) {
    super(scope, id, props);
    // Logical id pinned: the child's cdkd state key is `<parent>~PromoChild`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('PromoChild');
    const queueArn = new cdk.CfnParameter(this, 'QueueArn', { type: 'String' });
    queueArn.overrideLogicalId('QueueArn');
    const reader = new ssm.CfnParameter(this, 'PromoChildReader', {
      name: process.env.SDIN_PI_PARAM_NAME ?? '/cdkd-integ/sdin-unset/promo-child-reader',
      type: 'String',
      value: queueArn.valueAsString,
      description:
        process.env.SDIN_PI_SETTLE === 'true' ? 'cdkd integ: promo child settled' : 'cdkd integ: promo child initial',
      tags: {
        NqName: cdk.SecretValue.secretsManager(props.secretName, { jsonField: 'nqueue' }).unsafeUnwrap(),
      },
      ...(process.env.SDIN_PI_FAULT === 'true' && { allowedPattern: NEVER_MATCHES }),
    });
    reader.overrideLogicalId('PromoChildReader');
  }
}

/**
 * covers: AWS::ApiGatewayV2::Api
 * covers: AWS::ApiGatewayV2::Stage
 * covers: AWS::ECS::Cluster
 * covers: AWS::ECS::TaskDefinition
 * covers: AWS::ECS::Service
 * covers: AWS::IAM::ManagedPolicy
 * covers: AWS::AppSync::GraphQLApi
 * covers: AWS::AppSync::DataSource
 * covers: AWS::SQS::Queue
 * covers: AWS::SQS::QueuePolicy
 * covers: AWS::Logs::LogGroup
 * covers: AWS::Logs::MetricFilter
 * covers: AWS::Scheduler::ScheduleGroup
 * covers: AWS::Scheduler::Schedule
 * covers: AWS::IAM::Role
 * covers: AWS::CloudFormation::Stack
 * covers: AWS::SSM::Parameter
 * covers: AWS::SNS::Topic
 * covers: AWS::SNS::Subscription
 */
export class SecretDerivedImmutableNamesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const rollbackArm = process.env.SDIN_ROLLBACK === 'true';
    const description = update ? 'cdkd integ: updated' : 'cdkd integ: initial';
    const secretName = process.env.SDIN_SECRET_NAME ?? 'cdkd-integ-sdin-unset';
    const fromSecret = (jsonField: string): string =>
      cdk.SecretValue.secretsManager(secretName, { jsonField }).unsafeUnwrap();

    const api = new apigwv2.CfnApi(this, 'Api', {
      name: 'CdkdSecretDerivedImmutableNamesApi',
      protocolType: 'HTTP',
    });
    new apigwv2.CfnStage(this, 'SecretStage', {
      apiId: api.ref,
      stageName: fromSecret('stage'),
      description,
    });
    new apigwv2.CfnStage(this, 'PlainStage', {
      apiId: api.ref,
      stageName: 'plain',
      description,
    });

    const cluster = new ecs.CfnCluster(this, 'Cluster');
    const taskDefinition = new ecs.CfnTaskDefinition(this, 'TaskDef', {
      requiresCompatibilities: ['EC2'],
      networkMode: 'bridge',
      containerDefinitions: [
        { name: 'app', image: 'public.ecr.aws/docker/library/busybox:latest', memory: 32 },
      ],
    });
    new ecs.CfnService(this, 'SecretService', {
      cluster: cluster.ref,
      serviceName: fromSecret('service'),
      taskDefinition: taskDefinition.ref,
      launchType: 'EC2',
      desiredCount: 0,
      enableEcsManagedTags: update,
    });

    const secretPolicy = new iam.CfnManagedPolicy(this, 'SecretPolicy', {
      path: fromSecret('path'),
      description: fromSecret('policydesc'),
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Action: update ? ['sts:GetCallerIdentity', 'sts:GetSessionToken'] : 'sts:GetCallerIdentity',
            Resource: '*',
          },
        ],
      },
    });

    const graphqlApi = new appsync.CfnGraphQLApi(this, 'SecretApi', {
      name: fromSecret(process.env.SDIN_API_RENAME === 'true' ? 'api2' : 'api'),
      authenticationType: 'API_KEY',
      xrayEnabled: update && process.env.SDIN_API_XRAY_OFF !== 'true',
    });
    new appsync.CfnDataSource(this, 'SecretDataSource', {
      apiId: graphqlApi.attrApiId,
      name: fromSecret('datasource'),
      type: 'NONE',
      description,
    });

    const secretQueue = new sqs.CfnQueue(this, 'SecretQueue', {
      queueName: fromSecret('queue'),
      // Timeout values are per step: they decide whether the queue is updated or NO_CHANGE in each
      // verify.sh deploy.
      visibilityTimeout: rollbackArm
        ? 50
        : process.env.SDIN_MOVE_FILTER === 'true'
          ? 45
          : update
            ? 60
            : 30,
    });
    const secretRef = new cdk.CfnParameter(this, 'SdinStoreName', {
      type: 'String',
      default: secretName,
    });
    const aqueueToken = (suffix: string): string =>
      cdk.Fn.join('', ['{{resolve:secretsmanager:', secretRef.valueAsString, suffix]);
    const assembledQueue = new sqs.CfnQueue(this, 'AssembledNameQueue', {
      queueName: aqueueToken(
        process.env.SDIN_AQ_RESPELL === 'true'
          ? ':SecretString:aqueue:AWSCURRENT}}'
          : ':SecretString:aqueue::}}'
      ),
    });
    new ssm.CfnParameter(this, 'AssembledQueueReader', {
      name: process.env.SDIN_AQ_PARAM_NAME ?? '/cdkd-integ/sdin-unset/assembled-queue-arn',
      type: 'String',
      value: assembledQueue.attrArn,
      description:
        process.env.SDIN_READER_EDIT === 'true' ? 'cdkd integ: reader edited' : 'cdkd integ: initial',
      // Add this tag only from step 5f: earlier, the create must store the plaintext ARN.
      ...(process.env.SDIN_READER_EDIT === 'true' && {
        tags: { AqName: aqueueToken(':SecretString:aqueue::}}') },
      }),
    });
    const aqTopic = new sns.CfnTopic(this, 'AqTopic', {
      topicName: process.env.SDIN_AQ_TOPIC_NAME ?? 'cdkd-integ-sdin-unset-aq-topic',
    });
    new sns.CfnSubscription(this, 'AqSubscription', {
      topicArn: aqTopic.ref,
      protocol: 'sqs',
      endpoint: assembledQueue.attrArn,
      filterPolicy: { aq: [aqueueToken(':SecretString:aqueue::}}')] },
    });

    const readerPolicy = new sqs.CfnQueuePolicy(this, 'SecretQueueReaderPolicy', {
      queues: [secretQueue.ref],
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: rollbackArm ? 'SdinReaderRollback' : update ? 'SdinReaderUpdated' : 'SdinReaderInitial',
            Effect: 'Allow',
            Principal: { AWS: cdk.Stack.of(this).account },
            Action: 'sqs:SendMessage',
            Resource: secretQueue.attrArn,
          },
          // Spell the secret reference literally: it puts the queue name into this policy's own
          // secrets bag.
          {
            Sid: 'SdinLiteralReference',
            Effect: 'Allow',
            Principal: { AWS: cdk.Stack.of(this).account },
            Action: 'sqs:GetQueueAttributes',
            Resource: cdk.Fn.join('', [
              'arn:',
              cdk.Aws.PARTITION,
              ':sqs:',
              cdk.Aws.REGION,
              ':',
              cdk.Aws.ACCOUNT_ID,
              ':',
              fromSecret('queue'),
            ]),
          },
        ],
      },
    });

    // Must be created after the policy update and be refused by SSM (over 4096 chars) to force a
    // rollback.
    if (rollbackArm) {
      const breaker = new ssm.CfnParameter(this, 'RollbackBreaker', {
        type: 'String',
        tier: 'Standard',
        value: 'x'.repeat(5000),
      });
      breaker.addDependency(readerPolicy);
    }

    // Keep this queue name non-secret: the identity match needs a readable target ARN, leaving
    // only roles to differ.
    const plainTargetQueue = new sqs.CfnQueue(this, 'PlainTargetQueue', {});
    const scheduleRole = new iam.CfnRole(this, 'ScheduleRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'scheduler.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
      policies: [
        {
          policyName: 'send',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [
              { Effect: 'Allow', Action: 'sqs:SendMessage', Resource: plainTargetQueue.attrArn },
            ],
          },
        },
      ],
    });
    const scheduleGroup = new scheduler.CfnScheduleGroup(this, 'SecretScheduleGroup', {
      name: fromSecret('group'),
    });
    const schedule = new scheduler.CfnSchedule(this, 'SecretSchedule', {
      name: 'CdkdSdinSchedule',
      // Use the secret reference, not `scheduleGroup.ref`, so the recorded GroupName is the
      // reference.
      groupName: fromSecret('group'),
      description,
      state: 'DISABLED',
      flexibleTimeWindow: { mode: 'OFF' },
      scheduleExpression: 'rate(1 day)',
      target: { arn: plainTargetQueue.attrArn, roleArn: scheduleRole.attrArn },
    });
    schedule.addDependency(scheduleGroup);

    const plainScheduleRole = new iam.CfnRole(this, 'PlainScheduleRole', {
      managedPolicyArns: [secretPolicy.ref],
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'scheduler.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
      policies: [
        {
          policyName: 'send',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [
              { Effect: 'Allow', Action: 'sqs:SendMessage', Resource: plainTargetQueue.attrArn },
            ],
          },
        },
      ],
    });
    const plainTargetSchedule = new scheduler.CfnSchedule(this, 'PlainTargetSchedule', {
      name: 'CdkdSdinSchedulePlainTarget',
      groupName: fromSecret('group'),
      description,
      state: 'DISABLED',
      flexibleTimeWindow: { mode: 'OFF' },
      scheduleExpression: 'rate(1 day)',
      target: { arn: plainTargetQueue.attrArn, roleArn: plainScheduleRole.attrArn },
    });
    plainTargetSchedule.addDependency(scheduleGroup);

    new QueueReaderChild(this, 'QueueReaderChild', {
      parameters: { QueueArn: secretQueue.attrArn, QueueUrl: secretQueue.ref },
      update,
    });

    const logGroup = new logs.CfnLogGroup(this, 'FilterLogGroup', { retentionInDays: 1 });
    new logs.CfnMetricFilter(this, 'SecretFilter', {
      filterName: fromSecret('filter'),
      logGroupName: logGroup.ref,
      filterPattern: update ? 'ERROR' : 'WARN',
      metricTransformations: [
        { metricName: 'SdinFilterHits', metricNamespace: 'CdkdIntegSdin', metricValue: '1' },
      ],
    });

    const secretNamedGroup = new logs.CfnLogGroup(this, 'SecretNamedGroup', {
      logGroupName: fromSecret('loggroup'),
      retentionInDays: 1,
    });
    new logs.CfnMetricFilter(this, 'MovingFilter', {
      logGroupName: process.env.SDIN_MOVE_FILTER === 'true' ? logGroup.ref : secretNamedGroup.ref,
      filterPattern: 'WARN',
      metricTransformations: [
        { metricName: 'SdinMovingFilterHits', metricNamespace: 'CdkdIntegSdin', metricValue: '1' },
      ],
    });

    if (process.env.SDIN_PH === 'true') {
      const promoQueue = new sqs.CfnQueue(this, 'PromoQueue', {
        queueName: fromSecret('pqueue'),
        ...(process.env.SDIN_PH_FIFO === 'true' && { fifoQueue: true }),
      });
      promoQueue.overrideLogicalId('PromoQueue');
      const promoReader = new ssm.CfnParameter(this, 'PromoReader', {
        name: process.env.SDIN_PH_PARAM_NAME ?? '/cdkd-integ/sdin-unset/promo-reader',
        type: 'String',
        value: promoQueue.attrArn,
        description:
          process.env.SDIN_PH_SETTLE === 'true' ? 'cdkd integ: promo reader settled' : 'cdkd integ: promo reader initial',
        tags: { PqName: fromSecret('pqueue') },
        ...(process.env.SDIN_PH_FAULT === 'true' && { allowedPattern: NEVER_MATCHES }),
      });
      promoReader.overrideLogicalId('PromoReader');
    }

    if (process.env.SDIN_PI === 'true') {
      const nestQueue = new sqs.CfnQueue(this, 'NestQueue', {
        queueName: fromSecret('nqueue'),
        ...(process.env.SDIN_PI_FIFO === 'true' && { fifoQueue: true }),
      });
      nestQueue.overrideLogicalId('NestQueue');
      new PromoReaderChild(this, 'PromoChild', {
        parameters: { QueueArn: nestQueue.attrArn },
        secretName,
      });
    }

    if (process.env.SDIN_PJ === 'true') {
      const producer = new ssm.CfnParameter(this, 'PromoValueProducer', {
        name: process.env.SDIN_PJ_PRODUCER_NAME ?? '/cdkd-integ/sdin-unset/promo-value-producer',
        type: 'String',
        value: fromSecret('pjvalue'),
        description:
          process.env.SDIN_PJ_EDIT === 'true' ? 'cdkd integ: producer edited' : 'cdkd integ: producer initial',
      });
      producer.overrideLogicalId('PromoValueProducer');
      const valueReader = new ssm.CfnParameter(this, 'PromoValueReader', {
        name: process.env.SDIN_PJ_READER_NAME ?? '/cdkd-integ/sdin-unset/promo-value-reader',
        type: 'String',
        value: producer.attrValue,
        description:
          process.env.SDIN_PJ_SETTLE === 'true' ? 'cdkd integ: value reader settled' : 'cdkd integ: value reader initial',
        tags: { PjValue: fromSecret('pjvalue') },
      });
      valueReader.overrideLogicalId('PromoValueReader');
    }
  }
}
