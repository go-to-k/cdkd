import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Integ probe for ECR ImageScanningConfiguration / EncryptionConfiguration
 * CFn(PascalCase) -> SDK(camelCase) mapping.
 *
 * The ECR CFn property `ImageScanningConfiguration: { ScanOnPush: true }` and
 * `EncryptionConfiguration: { EncryptionType, KmsKey }` were forwarded to the
 * AWS SDK verbatim (cast `as ImageScanningConfiguration`), but the SDK input is
 * camelCase — so the unknown `ScanOnPush` key was ignored and scanOnPush
 * silently reset to false (and a KMS repo's KmsKey was dropped). `imageScanOnPush:
 * true` never reached AWS. This fixture asserts scanOnPush actually reaches AWS
 * on create AND that toggling it off via UPDATE reaches AWS.
 *
 * ALSO covers issue #1392: `ImageTagMutabilityExclusionFilters` was declared in
 * `handledProperties` but never sent — absent from `CreateRepository` and from
 * update's `PutImageTagMutability` — so a repository's exclusions silently
 * vanished, and a filters-only edit never reached AWS at all (the update fired
 * on `ImageTagMutability` alone). The member names diverge too (CFn
 * `ImageTagMutabilityExclusionFilterType` / `...Value` vs SDK `filterType` /
 * `filter`), so the blob cannot be forwarded verbatim.
 *
 * Phase 1 (no env): scanOnPush true + a lifecycle rule + two Tags
 *   (`env=dev`, `team=platform`) + IMMUTABLE_WITH_EXCLUSION with one
 *   exclusion filter (`dev-*`).
 * Phase 2 (CDKD_TEST_UPDATE=true): scanOnPush false; the `env` tag value is
 *   CHANGED to `prod` and the `team` tag is REMOVED. This exercises the
 *   update() tag-diff: `ECRProvider.update()` used to call `TagResourceCommand`
 *   only (additive), so a removed tag survived on AWS (issue #981). The fix
 *   untags the removed key(s) via `UntagResourceCommand` before re-tagging.
 *   The exclusion filters change to two DIFFERENT patterns while
 *   `imageTagMutability` stays IMMUTABLE_WITH_EXCLUSION — a filters-ONLY edit,
 *   which is precisely the case the pre-#1392 update() gate skipped.
 *
 * Both phases: one repository policy statement (`CdkdIntegPull`, the account
 * root allowed two pull actions), the drift arm of issue #6631 —
 * `readCurrentState` never read `RepositoryPolicyText` back, so an
 * out-of-band policy change was never reported, and a template-only baseline
 * reported the policy (and `EmptyOnDelete`) as drift on an untouched repo.
 *
 * `KeepRepo`, go-to-k/cdkd#7538: CloudFormation KEEPS a removed
 * `ImageScanningConfiguration` and `ImageTagMutability` (measured A/B), and
 * its update handler calls PutImageTagMutability only when the mode is
 * declared, so removing the mode with its exclusion filters keeps both.
 *   Phase 1: scanOnPush true, IMMUTABLE_WITH_EXCLUSION with filter `keep-*`,
 *     tag `keep=v1`.
 *   Phase 2 (CDKD_TEST_UPDATE=true): all three scan / mutability / filter
 *     properties removed; the companion change `keep=v2` makes the update run.
 *     Pre-fix cdkd sent scanOnPush false and MUTABLE.
 *   Phase 2r (also CDKD_TEST_KEEP_ROLLBACK=true): scanOnPush false and MUTABLE
 *     declared beside a queue SQS refuses (created after the repository), so
 *     the deploy rolls back; the rollback must put back scanOnPush true and
 *     IMMUTABLE_WITH_EXCLUSION + `keep-*` from the restored record's observed
 *     snapshot, which the record itself no longer names.
 */
export class EcrScanningStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    // A KMS key to exercise the EncryptionConfiguration { EncryptionType: KMS,
    // KmsKey } CFn->SDK casing path (the KmsKey was silently dropped pre-fix,
    // falling back to AES256). EncryptionConfiguration is immutable so it is
    // identical across both phases.
    const key = new kms.Key(this, 'Key', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });

    // Phase 1: one exclusion filter. Phase 2: two DIFFERENT patterns, with
    // imageTagMutability unchanged — the filters-only update that pre-#1392
    // never reached AWS, because both members ride the same
    // PutImageTagMutability call and only a mutability change could fire it.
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

    // Identical in both phases: the drift arm edits it out of band only.
    repo.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'CdkdIntegPull',
        effect: iam.Effect.ALLOW,
        principals: [new iam.AccountRootPrincipal()],
        actions: ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'],
      })
    );

    // go-to-k/cdkd#7538 (see the class comment).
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
      // Created after the repository's update and refused by SQS (the minimum
      // retention is 60 s), so the deploy rolls the repository back.
      const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
      doomed.node.addDependency(keepRepo);
    }

    // Phase 1: env=dev, team=platform. Phase 2: env changed to prod, team
    // removed entirely (untag path).
    cdk.Tags.of(repo).add('env', isUpdate ? 'prod' : 'dev');
    if (!isUpdate) {
      cdk.Tags.of(repo).add('team', 'platform');
    }
  }
}
