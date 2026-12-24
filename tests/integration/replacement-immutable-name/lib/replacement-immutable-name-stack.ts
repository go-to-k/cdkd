import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as secrets from 'aws-cdk-lib/aws-secretsmanager';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as events from 'aws-cdk-lib/aws-events';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as cw from 'aws-cdk-lib/aws-cloudwatch';

/**
 * removalPolicy DESTROY makes replacement delete the old resource; CDK's default may Retain it.
 *   covers: AWS::Kinesis::Stream, AWS::SecretsManager::Secret,
 *           AWS::StepFunctions::StateMachine, AWS::Events::Rule,
 *           AWS::SSM::Parameter, AWS::CloudWatch::Alarm
 */
export class ReplacementImmutableNameStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const suffix = process.env.CDKD_TEST_UPDATE === 'true' ? 'v2' : 'v1';

    const stream = new kinesis.Stream(this, 'Stream', {
      streamName: `${this.stackName}-stream-${suffix}`,
      shardCount: 1,
      streamMode: kinesis.StreamMode.PROVISIONED,
    });
    stream.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new secrets.Secret(this, 'Secret', {
      secretName: `${this.stackName}-secret-${suffix}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // CDKD_TEST_MIXED changes the state machine and a parameter in place, and two create-only
    // properties of the repository: a literal, and one the plan cannot read yet.
    const mixed = process.env.CDKD_TEST_MIXED === 'true';
    const newDefinition = mixed || process.env.CDKD_TEST_VERSION === 'true';
    const encryption = new ssm.CfnParameter(this, 'Encryption', {
      type: 'String',
      value: mixed ? 'KMS' : 'AES256',
    });
    new ecr.CfnRepository(this, 'Repo', {
      repositoryName: `${this.stackName}-repo-${mixed ? 'mixed' : 'base'}`.toLowerCase(),
      encryptionConfiguration: { encryptionType: encryption.attrValue },
    }).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const machine = new sfn.StateMachine(this, 'SM', {
      stateMachineName: `${this.stackName}-sm-${suffix}`,
      definitionBody: sfn.DefinitionBody.fromChainable(
        new sfn.Pass(this, 'Pass', { comment: newDefinition ? 'changed' : 'base' })
      ),
    });
    const version = new sfn.CfnStateMachineVersion(this, 'SMVersion', {
      stateMachineArn: machine.stateMachineArn,
      stateMachineRevisionId: machine.stateMachineRevisionId,
    });
    version.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    new sfn.CfnStateMachineAlias(this, 'SMAlias', {
      name: `live-${suffix}`,
      routingConfiguration: [{ stateMachineVersionArn: version.attrArn, weight: 100 }],
    });

    new events.Rule(this, 'Rule', {
      ruleName: `${this.stackName}-rule-${suffix}`,
      schedule: events.Schedule.rate(cdk.Duration.hours(1)),
    });

    new ssm.StringParameter(this, 'Param', {
      parameterName: `/${this.stackName}/param-${suffix}`,
      stringValue: 'hello',
    });

    new cw.Alarm(this, 'Alarm', {
      alarmName: `${this.stackName}-alarm-${suffix}`,
      metric: new cw.Metric({
        namespace: 'AWS/SQS',
        metricName: 'NumberOfMessagesSent',
        period: cdk.Duration.minutes(5),
        statistic: 'Sum',
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD,
    });

    new cdk.CfnOutput(this, 'StreamName', { value: stream.streamName });
  }
}
