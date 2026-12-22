import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * A log stream, not a metric filter: the Infrequent Access log class supports no metric or
 * subscription filters.
 * covers: AWS::Logs::LogGroup
 * covers: AWS::Logs::LogStream
 * covers: AWS::SSM::Parameter
 */
export class FallbackRecreateChildrenStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const reclass = process.env.CDKD_TEST_PHASE === 'reclass';

    const group = new logs.CfnLogGroup(this, 'ParentLogGroup', {
      logGroupName: `/cdkd-integ/${this.stackName}/parent`,
      logGroupClass: reclass ? 'INFREQUENT_ACCESS' : 'STANDARD',
      retentionInDays: 1,
    });
    group.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new logs.CfnLogStream(this, 'ChildStream', {
      logGroupName: group.ref,
      logStreamName: 'child-stream',
    });

    const generated = new logs.CfnLogGroup(this, 'GeneratedLogGroup', {
      logGroupClass: reclass ? 'INFREQUENT_ACCESS' : 'STANDARD',
      retentionInDays: 1,
    });
    generated.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new logs.CfnLogStream(this, 'GeneratedChildStream', {
      logGroupName: generated.ref,
      logStreamName: 'child-stream',
    });

    new ssm.StringParameter(this, 'GeneratedNameParam', {
      parameterName: `/cdkd-integ/${this.stackName}/generated-name`,
      stringValue: generated.ref,
    });
  }
}
