import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Physical names carry the stack letter, not the region, so verify.sh can check each one in both
 * regions.
 * covers: AWS::SNS::Topic
 * covers: AWS::SNS::TopicPolicy
 * covers: AWS::SQS::Queue
 * covers: AWS::SSM::Parameter
 * covers: AWS::ECR::Repository
 * covers: AWS::Logs::LogGroup
 * covers: AWS::Logs::MetricFilter
 */
export interface CrossRegionConcurrentStackProps extends cdk.StackProps {
  readonly letter: string;
  readonly sourceParameterName: string;
}

export class CrossRegionConcurrentStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: CrossRegionConcurrentStackProps) {
    super(scope, id, props);
    const { letter } = props;
    const updated = process.env['CDKD_TEST_UPDATE'] === 'true';
    const prefix = `cdkd-xrc-${letter}`;

    const topic = new sns.Topic(this, 'Topic', { topicName: `${prefix}-topic` });
    const policy = new sns.TopicPolicy(this, 'TopicPolicy', { topics: [topic] });
    policy.document.addStatements(
      new iam.PolicyStatement({
        sid: `CdkdXrc${letter.toUpperCase()}${updated ? 'Updated' : 'Created'}`,
        principals: [new iam.AccountRootPrincipal()],
        actions: ['sns:Publish'],
        resources: [topic.topicArn],
      })
    );

    new sqs.Queue(this, 'Queue', {
      queueName: `${prefix}-queue`,
      visibilityTimeout: cdk.Duration.seconds(updated ? 45 : 30),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    for (const n of [1, 2, 3]) {
      new ssm.StringParameter(this, `Param${n}`, {
        parameterName: `/cdkd-xrc/${letter}/p${n}`,
        stringValue: `${letter}-${this.region}-${updated ? 'updated' : 'created'}`,
      });
    }

    new ssm.StringParameter(this, 'Echo', {
      parameterName: `/cdkd-xrc/${letter}/echo`,
      stringValue: `{{resolve:ssm:${props.sourceParameterName}}}`,
    });

    new ecr.Repository(this, 'Repo', {
      repositoryName: `${prefix}-repo`,
      emptyOnDelete: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: `/cdkd-xrc/${letter}`,
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new logs.MetricFilter(this, 'MetricFilter', {
      logGroup,
      filterName: `${prefix}-filter`,
      metricNamespace: 'CdkdXrc',
      metricName: `${prefix}-errors`,
      filterPattern: logs.FilterPattern.literal('ERROR'),
    });

    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
  }
}
