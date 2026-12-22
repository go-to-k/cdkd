import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sqs from 'aws-cdk-lib/aws-sqs';

export class EcrScanningStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    // EncryptionConfiguration is immutable: keep the key identical across phases.
    const key = new kms.Key(this, 'Key', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });

    // imageTagMutability must not change between phases: this tests a filters-only update.
    const exclusionFilters = isUpdate
      ? [
          ecr.ImageTagMutabilityExclusionFilter.wildcard('release-v*'),
          ecr.ImageTagMutabilityExclusionFilter.wildcard('hotfix-*'),
        ]
      : [ecr.ImageTagMutabilityExclusionFilter.wildcard('dev-*')];

    const repo = new ecr.Repository(this, 'Repo', {
      repositoryName: `${this.stackName.toLowerCase()}-repo`,
      imageScanOnPush: !isUpdate,
      imageTagMutability: ecr.TagMutability.IMMUTABLE_WITH_EXCLUSION,
      imageTagMutabilityExclusionFilters: exclusionFilters,
      encryption: ecr.RepositoryEncryption.KMS,
      encryptionKey: key,
      lifecycleRules: [{ description: 'keep last 5', maxImageCount: 5 }],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });

    repo.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'CdkdIntegPull',
        effect: iam.Effect.ALLOW,
        principals: [new iam.AccountRootPrincipal()],
        actions: ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'],
      })
    );

    const keepRollback = isUpdate && process.env.CDKD_TEST_KEEP_ROLLBACK === 'true';
    const keepRepo = new ecr.Repository(this, 'KeepRepo', {
      repositoryName: `${this.stackName.toLowerCase()}-keep`,
      ...(keepRollback
        ? { imageScanOnPush: false, imageTagMutability: ecr.TagMutability.MUTABLE }
        : isUpdate
          ? {}
          : {
              imageScanOnPush: true,
              imageTagMutability: ecr.TagMutability.IMMUTABLE_WITH_EXCLUSION,
              imageTagMutabilityExclusionFilters: [
                ecr.ImageTagMutabilityExclusionFilter.wildcard('keep-*'),
              ],
            }),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });
    cdk.Tags.of(keepRepo).add('keep', isUpdate ? 'v2' : 'v1');
    if (keepRollback) {
      // SQS refuses retention under 60 s; created after the repository, so its update lands before
      // the rollback.
      const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
      doomed.node.addDependency(keepRepo);
    }

    cdk.Tags.of(repo).add('env', isUpdate ? 'prod' : 'dev');
    if (!isUpdate) {
      cdk.Tags.of(repo).add('team', 'platform');
    }
  }
}
