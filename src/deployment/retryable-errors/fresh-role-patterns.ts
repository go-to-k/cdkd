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

/**
 * The SHAPES a service's refusal of a seconds-old role takes (issue #8059), as
 * patterns over the sentence rather than one literal per service. The
 * substring table above grew one wording at a time, and each wording it
 * lacked failed a first deploy that CloudFormation's own latency hides: the
 * #8059 audit created each role-bearing registry type against a role made in
 * the same deploy and found more than a dozen services, each with its own
 * sentence, refusing with one of these three shapes. Each refusal cleared
 * once the role was about a minute old.
 *
 * 1. The service says it could not ASSUME the role: a negation, then
 *    `assume`, then the word `role` within a few words, in one sentence.
 *    AppConfig "Error trying to assume role", Bedrock "was unable to assume
 *    the given role", DataZone and MediaConnect "Unable to assume role",
 *    DAX "No permission to assume role", ECS "Cannot assume role" and "was
 *    unable to assume the configured ECS Infrastructure Role", IoT TwinMaker
 *    "Could not assume the role provided", Kinesis Analytics "doesn't have
 *    sufficient privileges to assume the role", Clean Rooms ML "was not able
 *    to assume role", Deadline "Could not sts:AssumeRole"; and the same
 *    shape with `invoke` / `use` / `pass` for `assume` (Chime SDK "does not
 *    have permission to invoke role").
 * 2. The service calls the ROLE ITSELF invalid or misconfigured: the word
 *    `role` (or a `...Role` parameter), then, with nothing between but the
 *    role's ARN, a quoted name or a participle (`provided`), "is invalid" / "isn't valid" / "is not
 *    configured properly" / "is unable to be assumed". Spot Fleet
 *    "SpotFleetRequestConfig.IamFleetRole is invalid", Elastic Beanstalk
 *    "Operations role ARN '<arn>' isn't valid", DMS "The IAM Role <arn> is
 *    not configured properly", RDS "IAM role provided is not valid" (#8732),
 *    Comprehend "The provided data access role
 *    does not have proper access to the input data", EKS "Misconfigured PodExecutionRole Trust
 *    Policy" (a trust policy that already named the principal).
 * 3. The service could not reach a resource THROUGH the role: MediaPackage
 *    "The secret could not be accessed using the given role".
 *
 * Same contract as the table: a role that is genuinely wrong (a trust policy
 * naming the wrong principal, a missing permission) only burns the bounded
 * IAM-propagation retries before surfacing. What these shapes never match is
 * a refusal that names no role -- a KMS key policy lacking a service
 * principal, a caller's own explicit `Deny` (refused before any pattern), a
 * quota or availability refusal -- so those fail as fast as before. Every
 * clause is bounded by `[^.\n]`, so a match never spans two sentences.
 */
export const FRESH_ROLE_REFUSAL_SHAPES: readonly RegExp[] = [
  // 1. A negation, then assume / invoke / use / pass, then `role`.
  /\b(?:unable|cannot|can ?not|can't|could ?not|couldn't|failed|no permission|not able|error trying|exception in|permission denied|must be allowed|insufficient \w+|(?:doesn't|does not|don't|do not) have (?:the |sufficient |enough )?(?:privileges|permissions?))\b[^.\n]{0,20}?\b(?:to )?(?:sts:)?(?:assum(?:e|ing)|invoke|use|pass)(?=role|\b)\s?(?:(?:the|an?|this|that)\s+)?(?:[\w-]+\s+){0,4}?role\b/i,
  // 2. The role, then a verdict on it: nothing between them but the role's
  //    ARN or a quoted name (or a participle, #8732), so a verdict on another
  //    noun never matches.
  /role(?:\s*arn)?(?:\s+(?:provided|given|specified|supplied|passed))?\b:?\s*(?:'[^'\n]{1,200}'\s*|arn:[^\s'"]{1,200}\s*)?(?:is invalid|isn't valid|is not valid|is not configured properly|(?:is )?(?:unable to|could not|can ?not|can't) be assumed|should be given (?:sts:)?assume\s?role permissions|(?:does not|doesn't) have the correct trust polic(?:y|ies)|(?:does not|doesn't) have (?:the )?(?:proper |sufficient |required )?(?:access|permissions?) to (?:it\b|(?:the )?(?:input|output|data)))/i,
  /\bmisconfigured \w*role trust policy\b/i,
  // 3. A negation, then reaching something through, or reaching, the role
  //    (DataSync spells it "can not", #8732's sweep).
  /\b(?:could not|can ?not|can't|unable to)\b[^.\n]{0,80}?\b(?:(?:using|with|through) the|access(?: the)?) (?:given|provided|specified|configured|passed) (?:IAM )?role\b/i,
];

/**
 * Fresh-role refusals whose refusing sentence names NO role, so no shape in
 * {@link FRESH_ROLE_REFUSAL_SHAPES} can take them: the service reads a
 * resource as the role and reports only the read. Each is anchored on the
 * service's own sentence, so a missing object or bucket only burns the bounded
 * retries.
 */
export const FRESH_ROLE_UNNAMED_REFUSALS: readonly string[] = [
  // Transcribe `CreateVocabulary` / `CreateVocabularyFilter` read the S3 file
  // they name as `DataAccessRoleArn` and, seconds after the role's create,
  // refuse with "The S3 URI that you provided can't be accessed. Make sure
  // that you have read permission and try your request again."
  // (BadRequestException, issue #8059: 2 of 2 fresh deploys failed, an
  // immediate re-deploy and a 45-second-old role both succeeded). The sentence
  // names no role, so no shape in `FRESH_ROLE_REFUSAL_SHAPES` can take it;
  // anchored on Transcribe's own two sentences, so a missing object only burns
  // the bounded retries.
  "The S3 URI that you provided can't be accessed. Make sure that you have read permission",
  // Ground Station `CreateConfig` with an `S3RecordingConfig` reads the
  // bucket's location as `RoleArn` and, seconds after the role's create,
  // refuses with "Unable to create new S3 endpoint config - unable to get
  // location of bucket. Ensure that Ground Station has s3:GetBucketLocation
  // permissions on the bucket." (HTTP 431, issue #8059: 2 of 2 fresh deploys
  // failed; the same bucket, bucket policy and role policy with a role about 75
  // seconds old succeeded). Names no role either.
  'Unable to create new S3 endpoint config - unable to get location of bucket',
  // The same type's `TelemetrySinkConfig` validates its Kinesis stream as
  // `KinesisRoleArn` and, seconds after the role's create, refuses with
  // "Unable to validate provided Kinesis Data Stream." (HTTP 431, issue
  // #8803: 3 of 3 fresh-role deploys failed; a fresh stream beside an older
  // role succeeded, and CloudFormation, whose role handler completes about
  // 16 s after the create, deploys the same template). A deploy retries it on
  // provenance whatever its wording (`fresh-principal-provenance.ts`); the row
  // serves what carries none: the rollback replay re-creating the role, and a
  // role an earlier stack of the same run created.
  'Unable to validate provided Kinesis Data Stream',
  // Personalize `CreateDatasetImportJob` (`AWS::Personalize::Dataset`) and
  // `CreateMetricAttribution` refuse a seconds-old role with "Insufficient
  // privileges for accessing data in S3. Please look at <doc url> and ensure
  // your role is configured correctly." and "Insufficient privileges for put
  // metric to cloudwatch. Please ensure that the supplied role is configured
  // correctly." (InvalidInputException, issue #8059: 3 fresh failures each;
  // roles 100 s to 7 min old succeeded). The role is named only in the
  // second sentence, which no single-sentence shape spans.
  'Insufficient privileges for accessing data in S3',
  'Insufficient privileges for put metric to cloudwatch',
  // CodeBuild `CreateProject` with a `VpcConfig` checks the role's EC2
  // permissions once the role itself is assumable, and refuses a policy written
  // seconds earlier with "Not authorized to perform DescribeSecurityGroups"
  // (InvalidInputException, issue #8534). The table's lowercase
  // `not authorized to perform` misses the sentence-initial capital, so the
  // retry ended on this wording mid-propagation. A role that genuinely lacks
  // the permission only burns the bounded retries.
  'Not authorized to perform ',
];

/**
 * Whether a message is a fresh-role refusal ({@link FRESH_ROLE_REFUSAL_SHAPES}
 * or {@link FRESH_ROLE_UNNAMED_REFUSALS}). A refusal naming an explicit deny
 * ("with an explicit deny", "because of an explicit deny", "is explicitly
 * denied") never is: a `Deny` statement does not lift with time. Nor is an
 * `ExternalId` mismatch.
 */
export function hasFreshRoleRefusalShape(message: string): boolean {
  if (isNeverClearingRoleRefusal(message)) return false;
  return (
    FRESH_ROLE_REFUSAL_SHAPES.some((shape) => shape.test(message)) ||
    FRESH_ROLE_UNNAMED_REFUSALS.some((anchor) => message.includes(anchor))
  );
}

/**
 * A role refusal time does not lift: an explicit `Deny` statement, or an
 * `ExternalId` the trust policy requires and the caller did not send (refused
 * in the same "unable to assume" words). Never retried as propagation, by
 * wording or by provenance (#8803).
 */
export function isNeverClearingRoleRefusal(message: string): boolean {
  return /\bexplicit(?:ly)?\s+den(?:y|ied)\b/i.test(message) || /\bExternalId\b/i.test(message);
}
