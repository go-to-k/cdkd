import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';

// cdkd `--role-arn` with the region only in AWS_DEFAULT_REGION (issue #7374).
//
// The stack only needs to exist: what is under test is the AssumeRole call at
// command entry, which failed with "Region is missing" when no `--region`,
// `AWS_REGION` or profile region was set. One topic, so the deploy and destroy
// run as the role in the region that variable names.
export class RoleArnDefaultRegionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const topic = new sns.Topic(this, 'Topic');

    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
  }
}
