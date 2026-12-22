import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * The rows are chained so a deploy that refuses Subject reaches neither of the others.
 * covers: AWS::SSM::Parameter
 * covers: AWS::SNS::Topic
 * covers: AWS::Logs::LogGroup
 */
export class TypeChangeReplacementStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const variant = process.env.TYPE_VARIANT ?? 'v1';
    if (variant !== 'v1' && variant !== 'v2') {
      throw new Error(`TYPE_VARIANT must be v1 or v2 (got ${variant})`);
    }
    const typeChanged = variant === 'v2';

    const subject: cdk.CfnResource = typeChanged
      ? new cdk.aws_sns.CfnTopic(this, 'SubjectTopic', {
          topicName: `${this.stackName}-subject`,
        })
      : new cdk.aws_ssm.CfnParameter(this, 'SubjectParameter', {
          name: `/cdkd-integ/${this.stackName}/subject`,
          type: 'String',
          value: 'type-change-subject',
        });
    subject.overrideLogicalId('Subject');

    // ONE name for both types on purpose, so the two physical ids are equal.
    const overlapName = `/cdkd-integ/${this.stackName}/overlap`;
    const overlap: cdk.CfnResource = typeChanged
      ? new cdk.aws_logs.CfnLogGroup(this, 'OverlapLogGroup', { logGroupName: overlapName })
      : new cdk.aws_ssm.CfnParameter(this, 'OverlapParameter', {
          name: overlapName,
          type: 'String',
          value: 'type-change-overlap',
        });
    overlap.overrideLogicalId('Overlap');
    overlap.addDependency(subject);

    // ONE property bag for both types on purpose.
    const equalBagTags = [{ key: 'cdkd-integ-fixture', value: this.stackName }];
    const equalBags: cdk.CfnResource = typeChanged
      ? new cdk.aws_logs.CfnLogGroup(this, 'EqualBagsLogGroup', { tags: equalBagTags })
      : new cdk.aws_sns.CfnTopic(this, 'EqualBagsTopic', { tags: equalBagTags });
    equalBags.overrideLogicalId('EqualBags');
    equalBags.addDependency(overlap);

    if (process.env.INJECT_FAIL === 'true') {
      // Deliberately out of range: CreateQueue rejects it, so nothing is created and there is no
      // name cooldown.
      const failing = new cdk.aws_sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.overrideLogicalId('FailingQueue');
      failing.addDependency(equalBags);
    }
  }
}
