import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * The invalid `tagStatus` and 9000-hour retention are deliberate: the follow-up must fail after
 * the create.
 * covers: AWS::ECR::Repository
 * covers: AWS::Kinesis::Stream
 * covers: AWS::SQS::Queue
 */
export class SecretDerivedOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const secretName = process.env.SDIN_SECRET_NAME ?? 'cdkd-integ-sdin-unset';
    const queue = new sqs.CfnQueue(this, 'SecretRollbackQueue', {
      queueName: cdk.SecretValue.secretsManager(secretName, {
        jsonField: 'rbqueue',
      }).unsafeUnwrap(),
    });
    queue.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (process.env.SDIN_ORPHAN_STREAM === 'true') {
      const stream = new kinesis.CfnStream(this, 'SecretOrphanStream', {
        name: cdk.SecretValue.secretsManager(secretName, { jsonField: 'stream' }).unsafeUnwrap(),
        shardCount: 1,
        retentionPeriodHours: 9000,
      });
      stream.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      stream.addDependency(queue);
      return;
    }
    const repo = new ecr.CfnRepository(this, 'SecretOrphanRepo', {
      repositoryName: cdk.SecretValue.secretsManager(secretName, {
        jsonField: 'repo',
      }).unsafeUnwrap(),
      lifecyclePolicy: {
        lifecyclePolicyText: JSON.stringify({
          rules: [
            {
              rulePriority: 1,
              selection: {
                tagStatus: 'cdkd-not-a-tag-status',
                countType: 'imageCountMoreThan',
                countNumber: 1,
              },
              action: { type: 'expire' },
            },
          ],
        }),
      },
    });
    repo.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    repo.addDependency(queue);
  }
}
