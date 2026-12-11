/**
 * Two members of the IAM-propagation class, kept beside `patterns.ts` (which
 * composes both into `IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS`) because that
 * file is at the source-size cap. Same contract as the rest of that table: a
 * wording here means "wait a moment and ask again", polled on the dense
 * IAM-propagation grid, and a genuinely wrong role or target only burns the
 * bounded retries before surfacing.
 */

/**
 * A resource-policy write refusing a principal IAM has not propagated yet
 * (issue #7428): the same race as the SNS / SQS (#839), S3 and KMS entries of
 * `IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS`, which composes this list in.
 * Measured 2026-12-01 against a role created seconds earlier: each refusal
 * cleared within 12 s, and CloudFormation deploys every one. Each anchor is the
 * service's own sentence, so a typo'd or deleted principal only burns the
 * bounded retries before surfacing.
 *
 * Kept separate because a provider that writes the policy AFTER its main
 * create call retries that one call itself (`isResourcePolicyPrincipalError`):
 * a replayed create() would collide with the resource its attempt made, and
 * retrying only these wordings leaves every other refusal (an access denial)
 * failing as fast as before.
 */
export const RESOURCE_POLICY_PRINCIPAL_PATTERNS: readonly string[] = [
  // Secrets Manager `PutResourcePolicy` (`AWS::SecretsManager::ResourcePolicy`).
  'This resource policy contains an unsupported principal',
  // ECR `SetRepositoryPolicy` (`RepositoryPolicyText`), retried in the provider.
  "failed to satisfy constraint: 'Principal not found'",
  // Backup `PutBackupVaultAccessPolicy` (`AccessPolicy`, via Cloud Control,
  // which deletes the vault it made before the engine's retry re-creates it).
  'Provided principal is not valid',
  // EFS `PutFileSystemPolicy` (`FileSystemPolicy`), retried in the provider's
  // own control-plane loop (`efs/core.ts`).
  'Policy contains invalid Principal block',
  // EventBridge `PutPermission` (`AWS::Events::EventBus` `Policy`), retried in
  // the provider.
  'Policy contains an invalid principal',
  // DynamoDB `PutResourcePolicy`. A table's own policy rides on CreateTable
  // (S3's `Invalid principal in policy` already matched it); a stream's, or a
  // global table replica's, is written after the table exists and is retried
  // in the provider.
  'Invalid principal in policy document',
];

/**
 * A create that validates a same-stack role by ACTING THROUGH it -- assuming
 * it and delivering a test message to the target it names -- refused because
 * the role has not propagated to the service yet (issue #8049).
 *
 * Auto Scaling `PutLifecycleHook` (`AWS::AutoScaling::LifecycleHook`, via
 * Cloud Control) and `CreateAutoScalingGroup` with a
 * `LifecycleHookSpecificationList` entry (the SDK provider) both publish a test
 * notification to `NotificationTargetARN` as `RoleARN`. Seconds after the
 * role's create, each is refused with "Unable to publish test message to
 * notification target <arn> using IAM role <arn>. Please check your target and
 * role configuration and try to put lifecycle hook again." (ValidationError,
 * HTTP 400). Measured 2026-12-11, us-east-1: an SQS and an SNS target on each
 * of the two routes, all four failing on the first deploy where CloudFormation
 * creates the same template. The SDK route's refused call creates no group,
 * and the Cloud Control route deletes the remnant its failed create
 * materialized, so a replayed create cannot collide. Anchored on the sentence up to
 * "notification target", before the ARNs: a deleted target or a role whose
 * policy genuinely lacks `sqs:SendMessage` / `sns:Publish` only burns the
 * bounded retries before surfacing.
 */
export const TEST_DELIVERY_ROLE_PATTERNS: readonly string[] = [
  'Unable to publish test message to notification target',
];
