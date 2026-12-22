import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**
 * CompositeAlarm must stay a type with no SDK provider, so its Arn exercises the Cloud Control
 * attribute path.
 */
export class DeepGetAttChainsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const FIXTURE_TAG_KEY = 'cdkd:integ-fixture';
    const FIXTURE_TAG_VALUE = 'deep-getatt-chains';
    cdk.Tags.of(this).add(FIXTURE_TAG_KEY, FIXTURE_TAG_VALUE);

    const TOPIC_NAME = 'cdkd-getatt-chain-topic';
    const ALARM_NAME = 'cdkd-getatt-chain-alarm';
    const MATH_ALARM_NAME = 'cdkd-getatt-chain-math-alarm';
    const COMPOSITE_ALARM_NAME = 'cdkd-getatt-chain-composite';
    const PARAM_NAME = '/cdkd/getatt-chain/composite-and-alarm-arns';
    const FUNCTION_NAME = 'cdkd-getatt-chain-fn';

    const topic = new sns.CfnTopic(this, 'ChainTopic', {
      topicName: TOPIC_NAME,
    });

    const alarm = new cloudwatch.CfnAlarm(this, 'ChainAlarm', {
      alarmName: ALARM_NAME,
      alarmDescription: 'GetAtt-chain link B (consumes SNS TopicArn)',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      threshold: 1,
      namespace: 'AWS/SNS',
      metricName: 'NumberOfMessagesPublished',
      period: 300,
      statistic: 'Sum',
      treatMissingData: 'notBreaching',
      dimensions: [
        {
          name: 'TopicName',
          value: topic.attrTopicName,
        },
      ],
      alarmActions: [topic.ref],
    });

    new cloudwatch.CfnAlarm(this, 'ChainMathAlarm', {
      alarmName: MATH_ALARM_NAME,
      alarmDescription: 'Metrics[].AccountId reaches PutMetricAlarm (go-to-k/cdkd#3723)',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      threshold: 1,
      treatMissingData: 'notBreaching',
      metrics: [
        {
          id: 'm1',
          accountId: cdk.Aws.ACCOUNT_ID,
          metricStat: {
            metric: {
              namespace: 'AWS/SNS',
              metricName: 'NumberOfMessagesPublished',
              dimensions: [{ name: 'TopicName', value: topic.attrTopicName }],
            },
            period: 300,
            stat: 'Sum',
          },
          returnData: false,
        },
        { id: 'e1', expression: 'm1 * 2', label: 'doubled', returnData: true },
      ],
    });

    const composite = new cloudwatch.CfnCompositeAlarm(this, 'ChainComposite', {
      alarmName: COMPOSITE_ALARM_NAME,
      alarmDescription: 'GetAtt-chain link C (CC-API; references alarm B by name)',
      alarmRule: cdk.Fn.sub('ALARM(${AlarmName})', {
        AlarmName: alarm.ref,
      }),
    });

    const param = new ssm.CfnParameter(this, 'ChainParam', {
      name: PARAM_NAME,
      type: 'String',
      description: 'GetAtt-chain link D (joins composite-alarm Arn + alarm Arn)',
      value: cdk.Fn.sub('composite=${CompositeArn};alarm=${AlarmArn}', {
        CompositeArn: composite.attrArn,
        AlarmArn: alarm.attrArn,
      }),
    });

    const fnRole = new iam.CfnRole(this, 'ChainFnRole', {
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
      managedPolicyArns: [
        cdk.Fn.sub('arn:${AWS::Partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    const fn = new lambda.CfnFunction(this, 'ChainFn', {
      functionName: FUNCTION_NAME,
      runtime: 'nodejs20.x',
      handler: 'index.handler',
      role: fnRole.attrArn,
      code: {
        zipFile: [
          'exports.handler = async () => {',
          '  return {',
          '    statusCode: 200,',
          '    body: JSON.stringify({',
          '      topicArn: process.env.UPSTREAM_TOPIC_ARN,',
          '      compositeArn: process.env.UPSTREAM_COMPOSITE_ARN,',
          '      paramName: process.env.UPSTREAM_PARAM_NAME,',
          '      joined: process.env.UPSTREAM_JOINED,',
          '    }),',
          '  };',
          '};',
        ].join('\n'),
      },
      environment: {
        variables: {
          UPSTREAM_TOPIC_ARN: topic.ref,
          UPSTREAM_COMPOSITE_ARN: composite.attrArn,
          UPSTREAM_PARAM_NAME: param.ref,
          UPSTREAM_JOINED: cdk.Fn.sub('topic=${TopicArn}|composite=${CompositeArn}|param=${ParamName}', {
            TopicArn: topic.ref,
            CompositeArn: composite.attrArn,
            ParamName: param.ref,
          }),
        },
      },
    });

    new cdk.CfnOutput(this, 'TopicArnOut', { value: topic.ref });
    new cdk.CfnOutput(this, 'AlarmArnOut', { value: alarm.attrArn });
    new cdk.CfnOutput(this, 'CompositeArnOut', { value: composite.attrArn });
    new cdk.CfnOutput(this, 'ParamNameOut', { value: param.ref });
    new cdk.CfnOutput(this, 'FunctionNameOut', { value: fn.ref });
  }
}
