import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as codecommit from 'aws-cdk-lib/aws-codecommit';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';

// The app runs as ESM, so `__dirname` is undefined.
const thisDir = path.dirname(fileURLToPath(import.meta.url));

// covers: AWS::CodeCommit::Repository
export class CodeCommitStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isForeignProbe = process.env.CDKD_TEST_FOREIGN_PROBE === 'true';
    const isFreshName = process.env.CDKD_TEST_FRESH_NAME === 'true';

    // The topic policy must be applied before the trigger: CodeCommit validates the SNS
    // destination at PutRepositoryTriggers.
    const topic = new sns.Topic(this, 'TriggerTopic', {
      topicName: `${this.stackName.toLowerCase()}-triggers`,
    });
    const topicPolicy = new sns.TopicPolicy(this, 'TriggerTopicPolicy', {
      topics: [topic],
    });
    topicPolicy.document.addStatements(
      new iam.PolicyStatement({
        sid: 'AllowCodeCommitPublish',
        actions: ['sns:Publish'],
        principals: [new iam.ServicePrincipal('codecommit.amazonaws.com')],
        resources: [topic.topicArn],
      })
    );

    const repo = new codecommit.Repository(this, 'Repo', {
      repositoryName: isFreshName
        ? `${this.stackName.toLowerCase()}-repo-fresh`
        : isUpdate
          ? `${this.stackName.toLowerCase()}-repo-renamed`
          : `${this.stackName.toLowerCase()}-repo`,
      description: isForeignProbe
        ? 'probe description'
        : isUpdate
          ? 'updated description'
          : 'initial description',
      code: codecommit.Code.fromDirectory(path.join(thisDir, '..', 'seed'), 'main'),
    });

    repo.notify(topic.topicArn, {
      name: 'commit-notify',
      events: [codecommit.RepositoryEventTrigger.ALL],
    });
    if (isUpdate) {
      repo.notify(topic.topicArn, {
        name: 'branch-notify',
        events: [codecommit.RepositoryEventTrigger.CREATE_REF],
        branches: ['main'],
      });
    }
    repo.node.addDependency(topicPolicy);

    cdk.Tags.of(repo).add('env', isUpdate ? 'prod' : 'dev');
    if (!isUpdate) {
      cdk.Tags.of(repo).add('team', 'platform');
    }

    // Must be a resource, not an Output: Outputs re-resolve every deploy, a resource only when the
    // diff promotes it.
    new ssm.StringParameter(this, 'CloneUrlReader', {
      parameterName: `/${this.stackName.toLowerCase()}/clone-url-http`,
      stringValue: repo.repositoryCloneUrlHttp,
    });

    new cdk.CfnOutput(this, 'RepositoryId', {
      value: (repo.node.defaultChild as codecommit.CfnRepository).ref,
    });
    new cdk.CfnOutput(this, 'RepositoryArn', { value: repo.repositoryArn });
    new cdk.CfnOutput(this, 'RepositoryCloneUrlHttp', { value: repo.repositoryCloneUrlHttp });
    new cdk.CfnOutput(this, 'RepositoryName', { value: repo.repositoryName });
  }
}
