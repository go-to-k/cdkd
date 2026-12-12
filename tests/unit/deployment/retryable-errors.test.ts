import { describe, it, expect, vi } from 'vite-plus/test';
import {
  IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS,
  NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS,
  RETRYABLE_ERROR_MESSAGE_PATTERNS,
  RESOURCE_POLICY_PRINCIPAL_PATTERNS,
  isIamPropagationError,
  isResourcePolicyPrincipalError,
  isMarkedNonRetryable,
  isNameCollisionError,
  isNameCollisionErrorFrom,
  NAME_COLLISION_ERROR_NAMES,
  isNameCooldownError,
  isRecreateRetryableError,
  isRetryableTransientError,
  isUpdateUnsupportedError,
  markNonRetryable,
  markRedactedCause,
  hasRedactedCause,
  retryClassificationText,
  markNameCollision,
  wrapMaskedAwsError,
} from '../../../src/deployment/retryable-errors.js';
import { ccUnsupportedActionError, handleErrorWrapper } from '../_cc-unsupported-action.js';
import {
  CdkdError,
  IntrinsicResolutionRefusalError,
  PartialFailureError,
  ProvisioningError,
  ResourceUpdateNotSupportedError,
  StackTerminationProtectionError,
} from '../../../src/utils/error-handler.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control-provider.js';
import { awsSdkError } from '../_aws-sdk-error.js';
import { IAM_PROPAGATION_MAX_RETRIES, withRetry } from '../../../src/deployment/retry.js';
import { maskSecretsInError } from '../../../src/deployment/secret-redaction.js';

describe('isRetryableTransientError', () => {
  describe('HTTP status code based retries', () => {
    it('retries on 429 (throttle) directly on the error', () => {
      const err = Object.assign(new Error('Throttled'), {
        $metadata: { httpStatusCode: 429 },
      });
      expect(isRetryableTransientError(err, 'Throttled')).toBe(true);
    });

    it('retries on 503 (service unavailable) directly on the error', () => {
      const err = Object.assign(new Error('Unavailable'), {
        $metadata: { httpStatusCode: 503 },
      });
      expect(isRetryableTransientError(err, 'Unavailable')).toBe(true);
    });

    it('retries on a wrapped cause carrying a 429', () => {
      const err = Object.assign(new Error('outer'), {
        cause: { $metadata: { httpStatusCode: 429 } },
      });
      expect(isRetryableTransientError(err, 'outer')).toBe(true);
    });

    it('does not retry on 400 (bad request) without a known message pattern', () => {
      const err = Object.assign(new Error('Bad input'), {
        $metadata: { httpStatusCode: 400 },
      });
      expect(isRetryableTransientError(err, 'Bad input')).toBe(false);
    });

    // Issue #2026 INVERTED this case. 500 was never asserted as terminal for a
    // reason of its own -- it was standing in for "a status outside the set" --
    // and it turned out to be the defect: SQS answered a mid-propagation
    // `SetQueueAttributes` with a 500 whose body had no message, so no message
    // pattern could match either and a healthy retry sequence died at 12% of
    // its budget. Measured against real AWS on 2026-08-19 (us-east-1,
    // requestId ebf581cc-6072-5ffc-943a-e33312488615).
    it('retries on 500 (internal error) even with no known message pattern', () => {
      const err = Object.assign(new Error('Internal'), {
        $metadata: { httpStatusCode: 500 },
      });
      expect(isRetryableTransientError(err, 'Internal')).toBe(true);
    });

    // The fence the case above used to provide, re-pinned on a status that is
    // genuinely outside the widened set. 501 rather than 400 so the boundary
    // being tested is inside the 5xx range: "server error" is NOT the rule --
    // the rule is the SDK's four transient statuses, and 501 Not Implemented is
    // a permanent answer that no amount of retrying changes.
    it('does not retry on 501 (not implemented) without a known message pattern', () => {
      const err = Object.assign(new Error('Not implemented'), {
        $metadata: { httpStatusCode: 501 },
      });
      expect(isRetryableTransientError(err, 'Not implemented')).toBe(false);
    });
  });

  describe('message pattern based retries', () => {
    it.each([
      // IAM propagation
      ['cannot be assumed by Lambda', 'IAM propagation'],
      // Firehose-specific IAM propagation phrasing (surfaced by
      // log-pipeline integ on a fresh FirehoseDeliveryRole CREATE)
      [
        'Firehose is unable to assume role arn:aws:iam::111:role/FirehoseDeliveryRole. Please check the role provided.',
        'Firehose IAM propagation',
      ],
      // Firehose's second wording (issue #7918); AWS's sentence is verbatim from
      // the failed CreateDeliveryStream.
      [
        'InvalidArgumentException: The security token included in the request is invalid. Ensure that the provided IAM role associated with firehose is not deleted.',
        'Firehose IAM propagation (security-token wording)',
      ],
      // IoT topic rule created through Cloud Control seconds after its action
      // role (issue #6559); AWS's sentence is verbatim from the failed deploy.
      [
        'CREATE failed for Rule: AWS IoT (iot.amazonaws.com) is unable to assume role (sts:AssumeRole) on resource: arn:aws:iam::111122223333:role/Stack-RuleRole85A02A56-f2fd560c1d1b.  If the role was just created or updated, please try again in a few seconds. (Service: Iot, Status Code: 400, Request ID: 1b3a151b-ff73-4914-81fb-aa175db27ff2) (SDK Attempt Count: 1)',
        'IoT topic rule IAM propagation',
      ],
      // DataSync S3 location created through Cloud Control seconds after its
      // bucket access role (issue #6573); AWS's sentence is verbatim from the
      // failed deploy.
      [
        'CREATE failed for LocSrc: Invalid request provided: Invalid IAM role, arn:aws:iam::111122223333:role/Stack-Role1ABCC5F0-542ae8bc0a1b. DataSync service was unable to perform sts:AssumeRole. (Service: DataSync, Status Code: 400, Request ID: 56209a0d-eb08-44cc-b6c5-5bec992e71af) (SDK Attempt Count: 1)',
        'DataSync S3 location IAM propagation',
      ],
      [
        'CREATE failed for LocSrc: Invalid request provided: DataSync location access test failed: could not perform s3:ListObjectsV2 on bucket cdkddatasynclocationrole-srcbucket613e28a1-3f120b676f56. Access denied. Ensure bucket access role has s3:ListBucket permission. (Service: DataSync, Status Code: 400, Request ID: 71019c4f-1504-4663-b17e-c184801938e5) (SDK Attempt Count: 1)',
        'DataSync S3 location access test IAM propagation',
      ],
      // Glue Crawler / Job / Trigger same-stack role IAM-propagation race:
      // the Glue create is issued before the just-created role's trust policy
      // propagates to Glue's assume layer (surfaced by glue-update-hardening
      // integ on a fresh Crawler role CREATE). Note the capital-T "TrustPolicy"
      // is NOT matched by the lower-case 'trust policy' pattern.
      [
        'Service is unable to assume provided role. Please verify role\'s TrustPolicy.',
        'Glue assume-role IAM propagation',
      ],
      // Second AWS wording of the SAME Glue race, observed 2026-08-09 on the
      // same fixture: `the role <arn>` instead of `provided role`, which the
      // anchor above does not match.
      [
        "Failed to create Glue Crawler EventsCrawler: com.amazonaws.services.glue.model.AccessDeniedException: You need to enable AWS Security Token Service for this region. Service is unable to assume the role arn:aws:iam::111122223333:role/Stack-GlueRole to access null. Please verify the role's TrustPolicy.",
        'Glue assume-role IAM propagation (the-role wording)',
      ],
      // Third wording: Glue assumed the fresh role and the resulting session's
      // token is not valid yet. Anchored on the Java-SDK `(Service:` trailer so
      // only a SERVICE-wrapped error matches.
      [
        'Failed to create Glue Crawler EventsCrawler: The security token included in the request is invalid. (Service: AmazonDynamoDBv2; Status Code: 400; Error Code: UnrecognizedClientException; Request ID: abc; Proxy: null)',
        'Glue assumed-session token propagation',
      ],
      // Lambda's wording of the same race on a stream-source ESM create
      // (issue #3853, observed on the dynamodb-stream-filter integ): no
      // `(Service:` trailer, anchored on Lambda's own prefix instead.
      [
        'Failed to create event source mapping ConsumerDynamoDBEventSource: Received Exception while reading from provided stream. The security token included in the request is invalid.',
        'Lambda ESM stream-read token propagation',
      ],
      // Step Functions same-stack role IAM-propagation race: CreateStateMachine
      // is issued before the just-created role's trust policy propagates to
      // Step Functions' assume layer (surfaced by a bug-hunt sweep on an
      // Express state machine with LoggingConfiguration; pinned by the
      // stepfunctions-logging integ).
      [
        'Failed to create Step Functions state machine ExpressEE4D4F3B: Neither the global service principal states.amazonaws.com, nor the regional one is authorized to assume the provided role.',
        'Step Functions assume-role IAM propagation',
      ],
      ['The execution role you provided does not have permission', 'execution role'],
      ['Role validation failed', 'Role validation failed'],
      // CW Logs SubscriptionFilter (the bug we are fixing)
      [
        'AWS::Logs::SubscriptionFilter. Could not deliver test message to specified Kinesis stream. Check if the given Kinesis stream is in ACTIVE state.',
        'CW Logs SubscriptionFilter probe',
      ],
      // SQS same-name 60s recreation cooldown (rapid destroy/redeploy loops)
      [
        'You must wait 60 seconds after deleting a queue before you can create another with the same name.',
        'SQS 60s recreation cooldown',
      ],
      // DELETE race conditions
      ['DependencyViolation: resource has dependencies', 'DependencyViolation'],
      // KMS role propagation
      ['KMS key is invalid for CreateGrant', 'KMS CreateGrant'],
      // Eventual consistency
      ['Resource does not exist', 'eventual consistency'],
      // Lambda AddPermission concurrent update (multiple
      // Lambda::Permission for the same function dispatching in parallel)
      [
        'The function could not be updated due to a concurrent update operation. Please try again later.',
        'Lambda AddPermission concurrent update',
      ],
      // Lambda EventSourceMapping transient teardown lock (ResourceInUseException
      // on DeleteEventSourceMapping). Surfaced by the multi-resource real-AWS
      // sweep (2026-06-02); cleared on a manual destroy re-run.
      [
        'Failed to delete event source mapping abc-123: Cannot delete the event source mapping because it is in use.',
        'Lambda EventSourceMapping in-use teardown lock',
      ],
      // RDS Enhanced Monitoring same-stack role IAM-propagation race (#794):
      // CreateDBCluster/CreateDBInstance issued before the just-created
      // monitoring role propagates for the RDS monitoring service to assume.
      [
        'IAM role ARN value is invalid or does not include the required permissions for: ENHANCED_MONITORING',
        'RDS Enhanced Monitoring role IAM propagation',
      ],
      // ECS CapacityProvider same-stack infrastructure-role IAM-propagation
      // race (#805): Cloud Control CreateResource issued before the
      // just-created infrastructure role propagates for ECS to assume; the
      // handler surfaces it as a terminal InvalidRequest.
      [
        'Invalid request provided: CreateCapacityProvider error: Caught ServiceAccessDeniedException for ECSInfrastructureRole[arn:aws:iam::123456789012:role/RunnerStack-InfraRole] (Service: Ecs, Status Code: 400, Request ID: 00000000-0000-0000-0000-000000000000) (SDK Attempt Count: 1)',
        'ECS CapacityProvider infrastructure-role IAM propagation',
      ],
      // CodeDeploy DeploymentGroup same-stack service-role IAM-propagation
      // race: Cloud Control CreateResource issued before the just-created
      // service role's trust policy propagates for CodeDeploy to assume.
      // Exact wire message from a /hunt-bugs live deploy — note the word
      // order ("the permissions required") differs from the existing
      // 'does not have required permissions' pattern, which does NOT match.
      [
        'CREATE failed for DeploymentGroup6D277AF0: AWS CodeDeploy does not have the permissions required to assume the role arn:aws:iam::123456789012:role/MyStack-DeploymentGroupServiceRole. (Service: CodeDeploy, Status Code: 400, Request ID: 00000000-0000-0000-0000-000000000000) (SDK Attempt Count: 1)',
        'CodeDeploy DeploymentGroup service-role IAM propagation',
      ],
      // SNS TopicPolicy fresh-principal IAM-propagation race (#839):
      // SetTopicAttributes rejects a policy naming a just-created role as
      // Principal.AWS before IAM propagates it. Exact wire message wrapped in
      // SNSTopicPolicyProvider.create's thrown shape.
      [
        'Failed to create SNS topic policy StressTopicPolicy: Invalid parameter: Policy Error: PrincipalNotFound',
        'SNS TopicPolicy fresh-principal IAM propagation',
      ],
      // SQS QueuePolicy fresh-principal IAM-propagation race (#839): same
      // fresh-principal document as the SNS case, but SQS surfaces the race as
      // the less specific "Invalid value for the parameter Policy." Exact wire
      // message wrapped in SQSQueuePolicyProvider.create's thrown shape.
      [
        'Failed to create SQS queue policy StressQueuePolicy: Invalid value for the parameter Policy.',
        'SQS QueuePolicy fresh-principal IAM propagation',
      ],
      // KMS CreateKey fresh-principal IAM-propagation race (propagation-races-2):
      // the key policy names a just-created same-stack IAM role as a principal,
      // and KMS rejects CreateKey with MalformedPolicyDocumentException before
      // IAM propagates the role. A DIFFERENT consumer than the SNS/SQS policy
      // PUTs above (#839).
      [
        'MalformedPolicyDocumentException: Policy contains a statement with one or more invalid principals.',
        'KMS key-policy fresh-principal IAM propagation',
      ],
      // EC2 RunInstances / AssociateIamInstanceProfile fresh-instance-profile
      // propagation race (propagation-races-2): the instance references an
      // IAM instance profile created ~1s earlier in the same deploy, and EC2
      // rejects the launch/associate with "Invalid IAM Instance Profile name"
      // before the profile propagates to EC2's view.
      [
        "Invalid IAM Instance Profile name 'MyStack-InstanceProfile'",
        'EC2 fresh-instance-profile name propagation',
      ],
      [
        'Value (arn:aws:iam::123456789012:instance-profile/MyStack-InstanceProfile) for parameter Invalid IAM Instance Profile ARN is invalid',
        'EC2 fresh-instance-profile ARN propagation',
      ],
      // EMR RunJobFlow fresh-instance-profile propagation race (emr-cluster):
      // the cluster's JobFlowRole instance profile was created ~1s earlier in
      // the same deploy, and EMR rejects RunJobFlow with the ONE-WORD
      // "Invalid InstanceProfile: <name>." (no "IAM") before the profile
      // propagates to EMR's validation layer.
      [
        'Failed to create EMR Cluster Cluster: Invalid InstanceProfile: MyStack-EmrEc2InstanceProfile.',
        'EMR fresh-instance-profile propagation',
      ],
      // go-to-k/cdkd#6740: Auto Scaling's spelling, on a launch configuration
      // created right after its instance profile (Cloud Control route).
      [
        'CREATE failed for AsgLaunchConfig6D4F96BB: Invalid IamInstanceProfile: MyStack-AsgInstanceProfile-3d868a09fc9f (Service: AutoScaling, Status Code: 400, SDK Attempt Count: 1)',
        'Auto Scaling fresh-instance-profile propagation',
      ],
      // EMR AddInstanceGroups / RunJobFlow surfaces the SAME fresh-instance-
      // profile race with a different sentence when the profile exists but its
      // role membership has not propagated to EMR's authorization layer
      // (emr-instance-configs): "Failed to authorize instance profile <arn>."
      [
        'Failed to create EMR Cluster Cluster: Failed to authorize instance profile arn:aws:iam::123456789012:instance-profile/MyStack-EmrEc2InstanceProfile',
        'EMR fresh-instance-profile authorization propagation',
      ],
    ])('retries on %j (%s)', (message) => {
      expect(isRetryableTransientError(new Error(message), message)).toBe(true);
    });

    it('does not retry on a generic non-matching message', () => {
      const message = 'InvalidParameterValue: BucketName must be globally unique';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });

    it('does not retry a plain CloudTrail authorization denial (#1160 anchor fence)', () => {
      // The CloudTrail IAM-propagation pattern is anchored on the full
      // "Verify in IAM that the role has adequate trust relationships"
      // sentence, NOT the bare "Access denied" prefix. This pins that
      // choice: broadening the anchor would make every CloudTrail
      // authorization failure burn the ~48s dense-retry budget before
      // surfacing, and no other test would notice.
      // Deliberately NOT the "not authorized to perform" phrasing — that
      // matches a pre-existing, broader propagation pattern, so it would
      // pass this fence for the wrong reason.
      const message = 'Access denied. Check the S3 bucket policy for the trail destination.';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
      expect(isIamPropagationError(message)).toBe(false);
    });

    it('does not retry on cdkd OWN expired credentials (no service-wrapped trailer)', () => {
      // The load-bearing guard for the assumed-session-token pattern: the JS
      // SDK reports the developer's own expired SSO session with the SAME
      // sentence but NO Java-SDK `(Service: ...)` trailer. Retrying it would
      // burn ~48s before surfacing a condition that will never resolve.
      const message =
        'UnrecognizedClientException: The security token included in the request is invalid.';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });

    it('does not retry on a non-transient EventSourceMapping not-found error', () => {
      // Guard against over-broadening: NotFound must NOT become retryable.
      const message = 'Failed to delete event source mapping abc-123: ResourceNotFoundException';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });

    it('does not retry on a plain AccessDeniedException without the CC handler wording', () => {
      // Guard against over-broadening: a permanent permission error that lacks
      // the Cloud Control handler's "Caught ServiceAccessDeniedException"
      // anchor must NOT become retryable.
      const message =
        'AccessDeniedException: User: arn:aws:iam::123456789012:user/dev is missing permission ecs:CreateCapacityProvider';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });

    it('does not retry on a syntactically wrong CloudFormation template error', () => {
      const message = 'Template format error: Unresolved resource dependencies';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });

    it('does not retry on a permanently malformed resource policy without the #839 race anchor', () => {
      // Guard against over-broadening the #839 SNS/SQS patterns: a genuinely
      // malformed policy document (e.g. a JSON / structural validation error
      // that is NOT the fresh-principal propagation race) must NOT become
      // retryable just because it mentions a policy.
      const message =
        'Failed to create SNS topic policy MyTopicPolicy: Invalid parameter: Policy statement action out of service scope!';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });

    it('retries a structurally-malformed SQS QueuePolicy carrying the #839 Policy-parameter phrase (accepted bounded-retry-then-surface tradeoff)', () => {
      // The #839 SQS pattern `Invalid value for the parameter Policy` is
      // intentionally BROAD: AWS emits that EXACT phrase for ANY malformed SQS
      // QueuePolicy, not just the fresh-principal IAM-propagation race. We
      // accept that a permanently-malformed QueuePolicy (e.g. a structurally
      // broken statement) is ALSO classified retryable here — it only burns the
      // bounded retries before surfacing the same error. This test PINS that
      // accepted tradeoff so a future narrowing of the pattern is a deliberate,
      // reviewed change rather than an accident. See issue #839.
      const message =
        'Failed to create SQS queue policy MyQueuePolicy: Invalid value for the parameter Policy.';
      expect(isRetryableTransientError(new Error(message), message)).toBe(true);
    });

    it('does not retry an SQS error that lacks the #839 Policy-parameter phrase', () => {
      // Guard the SQS boundary the other way: the broad `Invalid value for the
      // parameter Policy` substring must NOT over-broaden into other SQS
      // SetQueueAttributes validation errors. A generic attribute-validation
      // failure that does not contain the Policy-parameter phrase stays
      // non-retryable so a permanent misconfiguration fails fast.
      const message =
        'InvalidAttributeValue: Unknown attribute Foo for SetQueueAttributes';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });

    it('does not retry an EC2 error that lacks the Invalid-IAM-Instance-Profile phrase', () => {
      // Guard the EC2 boundary: the fresh-instance-profile pattern is anchored
      // on "Invalid IAM Instance Profile", so an unrelated EC2 launch failure
      // (e.g. an insufficient-capacity error) stays non-retryable here and is
      // handled by the generic HTTP-status path instead of this message match.
      const capacity =
        'InsufficientInstanceCapacity: We currently do not have sufficient m5.large capacity in the AZ you requested';
      expect(isRetryableTransientError(new Error(capacity), capacity)).toBe(false);
    });

    it('does not retry a KMS error that lacks the invalid-principals propagation phrase', () => {
      // Guard the KMS boundary: the fresh-principal pattern is anchored on the
      // full "Policy contains a statement with one or more invalid principals"
      // phrase, so a clearly-different KMS error (a disabled key, a generic
      // validation failure) stays non-retryable and fails fast.
      const disabledKey = 'KMSInvalidStateException: KMS key is disabled';
      expect(isRetryableTransientError(new Error(disabledKey), disabledKey)).toBe(false);

      const genericValidation =
        'ValidationException: 1 validation error detected: value at keyUsage failed to satisfy constraint';
      expect(
        isRetryableTransientError(new Error(genericValidation), genericValidation)
      ).toBe(false);
    });

    it('does not retry a Glue error that lacks the assume-role propagation phrase', () => {
      // Guard the Glue boundary: the just-created-role propagation pattern is
      // anchored on "is unable to assume provided role", so an unrelated Glue
      // failure (a genuinely malformed job, a missing database) stays
      // non-retryable and fails fast rather than burning the bounded retries.
      const malformedJob =
        'InvalidInputException: Command name should be glueetl or pythonshell';
      expect(isRetryableTransientError(new Error(malformedJob), malformedJob)).toBe(false);

      const missingDb =
        'EntityNotFoundException: Database glueupdatehardeningstack-db not found';
      expect(isRetryableTransientError(new Error(missingDb), missingDb)).toBe(false);
    });

    // Shared by the three #2783 cases below: the positive, the controls, and
    // the computed no-unfenced-truncation ladder. ONE definition, so the
    // ladder can never be measured against a control set the assertions do
    // not use.
    const SFN_LOG_DESTINATION_ANCHOR = 'not authorized to access the Log Destination';
    // Verbatim from the live A/B run (name=AccessDeniedException, http=400, no
    // `(Service: ...)` trailer -- this is the JS SDK, not the Java-wrapped
    // shape), with the prefix StepFunctionsProvider.create wraps it in, which
    // is the string the retry classifier actually reads.
    const SFN_LOG_DESTINATION_WIRE_MESSAGE =
      'Failed to create Step Functions state machine Express: The state machine IAM Role is not authorized to access the Log Destination';
    // Each must stay NON-retryable. Between them they fence every truncation
    // of the anchor -- the computed case below is what establishes that, over
    // the set; it says nothing about which control carries which truncation.
    const SFN_ANCHOR_CONTROLS = [
      // An ordinary permanent SFN failure, sharing no phrase with either
      // anchor.
      'InvalidDefinition: Invalid State Machine Definition: SCHEMA_VALIDATION_FAILED at /States/PassIt',
      // Shares the prefix up to "access the", fencing back-truncations from
      // there inward.
      'AccessDeniedException: The state machine IAM Role is not authorized to access the KMS key',
      // ...but not the FIRST back-truncation step: dropping only "Destination"
      // leaves "not authorized to access the Log", which the KMS control does
      // not contain. Constructed rather than captured: AWS's real explicit-deny
      // sentence says "not authorized to PERFORM", which an existing pattern
      // already classifies retryable, so a captured one could not serve as a
      // control here. What it pins is the SHAPE -- a denial naming the Log
      // Group rather than the Log Destination -- not a claim about how AWS
      // words it.
      'AccessDeniedException: User: arn:aws:iam::111122223333:user/dev is not authorized to access the Log Group with an explicit deny in an identity-based policy',
      // The truncation that drops the NEGATION: "authorized to access the Log
      // Destination" is a substring of the anchor, so a pattern shortened to
      // it would match an affirmative sentence -- not an error at all.
      // Constructed, like the one above.
      'The state machine IAM Role is authorized to access the Log Destination',
      // A real front-truncation shape: "Log Destination" is a phrase several
      // services use, so a tail-only anchor would admit unrelated delivery
      // failures. Lower-case "the" because matching is case-SENSITIVE.
      'ValidationException: Delivery to the Log Destination is disabled for this account',
    ];

    it('retries the SFN log-destination rejection as IAM propagation (#2783)', () => {
      // This case asserted the OPPOSITE until issue #2783: the phrase was
      // classified permanent when the assume-role pattern landed, on the
      // reasoning that "authorized to ACCESS" is a different problem from
      // "authorized to ASSUME". A live A/B (us-east-1, 2026-09-08) falsified
      // that — with the vended-logs grants PUT 1s before the create, AWS
      // rejects with this exact sentence five times and then the IDENTICAL
      // call succeeds at t+7.8s. AWS's own sentence is verbatim from that run
      // (name=AccessDeniedException, http=400, no `(Service: ...)` trailer —
      // this is the JS SDK, not the Java-wrapped shape); the prefix is what
      // StepFunctionsProvider.create wraps it in, which is the string the
      // retry classifier actually reads.
      const logAccess = SFN_LOG_DESTINATION_WIRE_MESSAGE;
      expect(isRetryableTransientError(new Error(logAccess), logAccess)).toBe(true);
      // ...and on the DENSE cadence, which is what makes the ~8s window fit:
      // the generic 1s/2s/4s/8s grid would overshoot it.
      expect(isIamPropagationError(logAccess)).toBe(true);
    });

    it('retries the SFN .sync managed-rule rejection as IAM propagation (#6081)', () => {
      // A live A/B (us-east-1, 2026-11-10) against an absent
      // `StepFunctionsGetEventsForBatchJobsRule`: with the events grants
      // ABSENT this sentence never clears; with them PUT it clears after ~11s
      // and the IDENTICAL call succeeds. AWS's sentence is verbatim from the
      // failed `cdkd deploy`; the prefix is StepFunctionsProvider.create's.
      const managedRule =
        "Failed to create Step Functions state machine Parent8B210403: 'arn:aws:iam::111122223333:role/MyStack-ParentRole5F0C366C-f5bd44602564' is not authorized to create managed-rule.";
      expect(isRetryableTransientError(new Error(managedRule), managedRule)).toBe(true);
      expect(isIamPropagationError(managedRule)).toBe(true);
      // The negation is part of the anchor: an affirmative sentence is no error.
      const affirmative = "'arn:aws:iam::111122223333:role/r' is authorized to create managed-rule.";
      expect(isRetryableTransientError(new Error(affirmative), affirmative)).toBe(false);
      expect(isIamPropagationError(affirmative)).toBe(false);
    });

    it('retries the Logs subscription filter Lambda-permission rejection on the dense cadence (#6989)', () => {
      // Verbatim from a failed `cdkd deploy` (Cloud Control route) that
      // replaced the filter's destination function; a re-run succeeded.
      const lambdaDest =
        'UPDATE failed for LgSubD4ECBAA9: Invalid request provided: AWS::Logs::SubscriptionFilter. Could not execute the lambda function. Make sure you have given CloudWatch Logs permission to execute your function. (Service: CloudWatchLogs, Status Code: 400, Request ID: ab38a6b0-cca6-4b4d-b161-14a8ab4370f2) (SDK Attempt Count: 1)';
      expect(isRetryableTransientError(new Error(lambdaDest), lambdaDest)).toBe(true);
      expect(isIamPropagationError(lambdaDest)).toBe(true);
      // The CloudWatch Logs clause carries the match: the same first sentence
      // naming another service's permission stays unmatched.
      const other =
        'Could not execute the lambda function. Make sure you have given Kinesis Firehose permission to execute your function.';
      expect(isRetryableTransientError(new Error(other), other)).toBe(false);
    });

    it('retries the IoT topic rule assume-role rejection on the dense cadence (#6559)', () => {
      const iot =
        'CREATE failed for Rule: AWS IoT (iot.amazonaws.com) is unable to assume role (sts:AssumeRole) on resource: arn:aws:iam::111122223333:role/Stack-RuleRole. If the role was just created or updated, please try again in a few seconds. (Service: Iot, Status Code: 400)';
      expect(isRetryableTransientError(new Error(iot), iot)).toBe(true);
      expect(isIamPropagationError(iot)).toBe(true);
      // The service name is the anchor: another principal's assume-role
      // refusal in the same shape stays permanent.
      const other =
        'User: arn:aws:iam::111122223333:user/u is unable to assume role (sts:AssumeRole) on resource: arn:aws:iam::111122223333:role/r because of an explicit deny';
      expect(isRetryableTransientError(new Error(other), other)).toBe(false);
      expect(isIamPropagationError(other)).toBe(false);
    });

    it('retries the DataSync S3 location assume-role rejection on the dense cadence (#6573)', () => {
      const ds =
        'CREATE failed for LocSrc: Invalid request provided: Invalid IAM role, arn:aws:iam::111122223333:role/Stack-Role1ABCC5F0-542ae8bc0a1b. DataSync service was unable to perform sts:AssumeRole. (Service: DataSync, Status Code: 400, Request ID: 56209a0d-eb08-44cc-b6c5-5bec992e71af) (SDK Attempt Count: 1)';
      expect(isRetryableTransientError(new Error(ds), ds)).toBe(true);
      expect(isIamPropagationError(ds)).toBe(true);
      // The service name is the anchor: another service's refusal that does not
      // carry DataSync's sentence stays permanent.
      const other =
        'Invalid request provided: Invalid IAM role, arn:aws:iam::111122223333:role/r. The role is malformed. (Service: DataSync, Status Code: 400)';
      expect(isRetryableTransientError(new Error(other), other)).toBe(false);
      expect(isIamPropagationError(other)).toBe(false);
    });

    it('retries the DataSync location access-test refusal on the dense cadence (#6573)', () => {
      const ds =
        'CREATE failed for LocSrc: Invalid request provided: DataSync location access test failed: could not perform s3:ListObjectsV2 on bucket cdkddatasynclocationrole-srcbucket613e28a1-3f120b676f56. Access denied. Ensure bucket access role has s3:ListBucket permission. (Service: DataSync, Status Code: 400, Request ID: 71019c4f-1504-4663-b17e-c184801938e5) (SDK Attempt Count: 1)';
      expect(isRetryableTransientError(new Error(ds), ds)).toBe(true);
      expect(isIamPropagationError(ds)).toBe(true);
      const other = 'Invalid request provided: Invalid location uri. (Service: DataSync, Status Code: 400)';
      expect(isRetryableTransientError(new Error(other), other)).toBe(false);
      expect(isIamPropagationError(other)).toBe(false);
    });

    it('retries the Budgets action execution-role assume rejection on the dense cadence (#6845)', () => {
      const budgets =
        'CREATE failed for BudgetStopAction: Budgets permission required to assume [ExecutionRole: arn:aws:iam::111122223333:role/Stack-BudgetActionRole1ABCC5F0-542ae8bc0a1b]. Please follow the instruction to grant assumeRole access to [Service Principal: budgets.amazonaws.com] or [Service Principal: actions.budgets.amazonaws.com]. (Service: Budgets, Status Code: 400)';
      expect(isRetryableTransientError(new Error(budgets), budgets)).toBe(true);
      expect(isIamPropagationError(budgets)).toBe(true);
      // The service name is the anchor: another Budgets refusal stays permanent.
      const other =
        'Invalid request provided: ActionThreshold value is invalid. (Service: Budgets, Status Code: 400)';
      expect(isRetryableTransientError(new Error(other), other)).toBe(false);
      expect(isIamPropagationError(other)).toBe(false);
    });

    it('retries the DLM lifecycle policy execution-role refusal on the dense cadence (#7808)', () => {
      const dlm =
        'Failed to create DLM Lifecycle Policy Policy: The selected IAM role does not have permission to perform one or more of the requested actions. Please refer to the user guide for more information.';
      expect(isRetryableTransientError(new Error(dlm), dlm)).toBe(true);
      expect(isIamPropagationError(dlm)).toBe(true);
      // Anchored on DLM's sentence: another DLM refusal stays permanent.
      const other =
        'Failed to create DLM Lifecycle Policy Policy: Policy details are invalid. (Service: Dlm, Status Code: 400)';
      expect(isIamPropagationError(other)).toBe(false);
    });

    it('does not retry an SFN error that carries neither propagation phrase', () => {
      // The boundary the reversed case above no longer guards. Both SFN
      // patterns are anchored on their own full sentence, so an ordinary
      // permanent SFN failure still fails fast rather than burning the
      // bounded retries.
      // Asserted as an object rather than two booleans so a failure PRINTS the
      // offending message: this is the assertion a real #2783 over-widening
      // trips, and `expected true to be false` would not say which control or
      // which widening did it.
      for (const message of SFN_ANCHOR_CONTROLS) {
        expect({
          message,
          retryable: isRetryableTransientError(new Error(message), message),
          propagation: isIamPropagationError(message),
        }).toEqual({ message, retryable: false, propagation: false });
      }
    });

    // The claim this replaces was a COMMENT asserting the controls above left
    // no truncation of the anchor unfenced. It was written by eye and it was
    // wrong -- an earlier revision said the KMS control fenced "every"
    // back-truncation while seven truncations passed the suite green. A
    // sentence cannot notice when a control is edited, so the claim is
    // computed here instead.
    //
    // Widening is the failure mode that matters: the anchor is a SUBSTRING
    // match, so shortening it silently admits messages about other resources
    // (`...access the Log Group` is a permanent CloudWatch Logs denial) or
    // even non-errors (`is authorized to access...`, the negation dropped).
    it('leaves no truncation of the log-destination anchor unfenced (#2783)', () => {
      const words = SFN_LOG_DESTINATION_ANCHOR.split(' ');
      const truncations: string[] = [];
      for (let i = 0; i < words.length; i++) {
        for (let j = i + 1; j <= words.length; j++) {
          const candidate = words.slice(i, j).join(' ');
          if (candidate !== SFN_LOG_DESTINATION_ANCHOR) truncations.push(candidate);
        }
      }
      // Non-vacuity: the ladder must actually have rungs, and every rung must
      // still match the real message (one that does not is fenced trivially).
      // The anchor is the SHIPPED pattern, not a copy of it -- otherwise this
      // ladder could fence a string production no longer uses.
      expect(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS).toContain(SFN_LOG_DESTINATION_ANCHOR);
      expect(truncations.length).toBe(27);
      for (const t of truncations) expect(SFN_LOG_DESTINATION_WIRE_MESSAGE).toContain(t);

      // A truncation is FENCED when some control message contains it, because
      // the pattern is matched by substring: a control carrying the shortened
      // anchor would be classified retryable, and its assertion above fails.
      const unfenced = truncations.filter(
        (t) => !SFN_ANCHOR_CONTROLS.some((control) => control.includes(t))
      );
      expect(unfenced).toEqual([]);
    });
  });

  describe('throttling (name-based, HTTP 400 not 429)', () => {
    it('retries an SSM ThrottlingException (HTTP 400) by its error name', () => {
      // Real shape from SSM PutParameter under a wide burst: name is
      // ThrottlingException, status is 400 (not 429), message is "Rate exceeded".
      const err = Object.assign(new Error('Rate exceeded'), {
        name: 'ThrottlingException',
        $metadata: { httpStatusCode: 400 },
      });
      expect(isRetryableTransientError(err, err.message)).toBe(true);
    });

    it('retries when the throttling name is one cause-link deep (ProvisioningError wrap)', () => {
      // cdkd wraps the SDK error in a ProvisioningError; the throttling name
      // lives on the cause, and the wrapped message no longer says "Rate exceeded".
      const cause = Object.assign(new Error('Rate exceeded'), {
        name: 'ThrottlingException',
        $metadata: { httpStatusCode: 400 },
      });
      const wrapped = Object.assign(
        new Error('Failed to create SSM parameter WideParam54: something'),
        { name: 'ProvisioningError', cause }
      );
      expect(isRetryableTransientError(wrapped, wrapped.message)).toBe(true);
    });

    it('retries on the "Rate exceeded" message even when the name is lost', () => {
      // Defense-in-depth: the wrapped message preserves "Rate exceeded" so the
      // message-pattern backstop still fires if the name is not reachable.
      const msg =
        'Failed to create SSM parameter WideParam54: Rate exceeded. Ensure you have the high-throughput setting enabled for higher limits';
      expect(isRetryableTransientError(new Error(msg), msg)).toBe(true);
    });

    it('retries other canonical throttling names (TooManyRequestsException)', () => {
      const err = Object.assign(new Error('throttled'), {
        name: 'TooManyRequestsException',
        $metadata: { httpStatusCode: 400 },
      });
      expect(isRetryableTransientError(err, err.message)).toBe(true);
    });

    it('does not retry a non-throttling 400 whose name is not in the throttling set', () => {
      const err = Object.assign(new Error('parameter already exists'), {
        name: 'ParameterAlreadyExists',
        $metadata: { httpStatusCode: 400 },
      });
      expect(isRetryableTransientError(err, err.message)).toBe(false);
    });

    it('does not loop forever on a cyclic cause chain', () => {
      const a = Object.assign(new Error('a'), { name: 'NotThrottle' }) as Error & {
        cause?: unknown;
      };
      const b = Object.assign(new Error('b'), { name: 'AlsoNot', cause: a });
      a.cause = b; // cycle
      expect(isRetryableTransientError(a, 'unrelated')).toBe(false);
    });

    // Regression for the metadata-depth gap (PR #1093): the throttling NAME was
    // walked to depth 5 but the HTTP STATUS was only checked at depths 0 and 1,
    // so a 429 two cause-links deep fell through to the message table and was
    // treated as terminal. Folding the status check into the shared cause walk
    // fixed it; without this case, reverting that fold keeps the suite green.
    it('retries a 429 nested TWO cause-links deep (no throttling name anywhere)', () => {
      // Names are deliberately NOT in THROTTLING_ERROR_NAMES and the message
      // does not say "Rate exceeded", so the status is the ONLY retryable
      // signal — this fails unless the walk checks $metadata past depth 1.
      const inner = Object.assign(new Error('upstream rejected the request'), {
        name: 'SomeServiceException',
        $metadata: { httpStatusCode: 429 },
      });
      const middle = Object.assign(new Error('handler failed'), {
        name: 'HandlerError',
        cause: inner,
      });
      const outer = Object.assign(new Error('Failed to create resource Foo'), {
        name: 'ProvisioningError',
        cause: middle,
      });
      expect(isRetryableTransientError(outer, outer.message)).toBe(true);
    });

    it('retries a 503 nested two cause-links deep', () => {
      const inner = Object.assign(new Error('service unavailable'), {
        name: 'SomeServiceException',
        $metadata: { httpStatusCode: 503 },
      });
      const middle = Object.assign(new Error('wrap'), { name: 'Wrap', cause: inner });
      const outer = Object.assign(new Error('outer'), { name: 'ProvisioningError', cause: middle });
      expect(isRetryableTransientError(outer, outer.message)).toBe(true);
    });

    it('retries a 500 nested two cause-links deep (issue #2026)', () => {
      // The production shape of the measured failure: the status sits below a
      // provider wrapper whose interpolated message says only `UnknownError`.
      const inner = Object.assign(new Error('UnknownError'), {
        name: 'InternalFailure',
        $metadata: { httpStatusCode: 500 },
      });
      const middle = Object.assign(new Error('wrap'), { name: 'Wrap', cause: inner });
      const outer = Object.assign(new Error('outer'), { name: 'ProvisioningError', cause: middle });
      expect(isRetryableTransientError(outer, 'outer')).toBe(true);
    });

    it('still does not retry a non-retryable status nested deep (501)', () => {
      // The depth fence itself is unchanged -- only its representative status
      // moved, since 500 joined the set (see the sibling case above).
      const inner = Object.assign(new Error('not implemented'), {
        name: 'SomeServiceException',
        $metadata: { httpStatusCode: 501 },
      });
      const middle = Object.assign(new Error('wrap'), { name: 'Wrap', cause: inner });
      const outer = Object.assign(new Error('outer'), { name: 'ProvisioningError', cause: middle });
      expect(isRetryableTransientError(outer, 'outer')).toBe(false);
    });
  });

  describe('name collision is NOT transient-retryable', () => {
    it('does not classify a bare "already exists" as transient (collision retries are site-scoped)', () => {
      // The collision matcher is deliberately kept OUT of the transient
      // pattern table: only the delete-then-re-create sites retry it.
      const message = 'Queue already exists: my-queue';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });
  });

  describe('robustness', () => {
    it('handles non-Error inputs (string thrown) by falling back to message matching', () => {
      expect(
        isRetryableTransientError(
          'Could not deliver test message',
          'Could not deliver test message'
        )
      ).toBe(true);
    });

    it('handles plain objects without $metadata', () => {
      expect(isRetryableTransientError({}, 'unrelated')).toBe(false);
    });
  });
});

describe('isNameCollisionError', () => {
  it.each([
    // SQS CreateQueue against a name still held by another queue
    ['A queue already exists with the same name and a different value for attribute Foo', 'SQS'],
    // Case-insensitive match ("Already Exists" / "ALREADY EXISTS" variants)
    ['Resource Already Exists', 'case-insensitive phrase'],
    // Error-code style with no spaces (Lambda / S3 / SSM shapes)
    ['ResourceAlreadyExistsException: function my-fn', 'AlreadyExists error-code style'],
    ['ParameterAlreadyExists', 'SSM parameter'],
    // Provider-wrapped message (cdkd wraps the SDK error text)
    ['Failed to create S3 bucket MyBucket: BucketAlreadyExists', 'provider-wrapped'],
    // Lambda spells it SINGULAR (issue #1625). Verified verbatim against real
    // AWS (us-east-1, 2026-08-12) by calling CreateFunction twice with one
    // name: `ResourceConflictException: Function already exist: <name>`.
    // Until this case matched, no Lambda function could take the collision
    // path at all — the create-first replacement raised the raw
    // ResourceConflictException instead of cdkd's actionable error, and
    // `--replace`'s delete-first fallback never fired.
    ['Function already exist: cdkd-probe-1625-collision', 'Lambda singular spelling'],
    [
      'Failed to create Lambda function MyFn: ResourceConflictException: Function already exist: MyStack-MyFn',
      'Lambda singular, provider-wrapped',
    ],
    // End-of-string, no trailing punctuation: a "tightening" to
    // /already exists?[\s:]/ would pass every other case here and fail this.
    ['Function already exist', 'singular at end of string'],
    // The `\b` narrowed the PLURAL arm too (it was unbounded before), so pin a
    // sentence-final plural — the exact shape the Pipes collision message and
    // the deploy-engine consumer tests use.
    ["with identifier 'my-pipe' already exists.", 'plural, sentence-final'],
  ])('matches %j (%s)', (message) => {
    expect(isNameCollisionError(message)).toBe(true);
  });

  it.each([
    // A generic conflict that is NOT a name collision
    ['OperationAborted: A conflicting conditional operation is in progress', 'S3 conflict'],
    // "exists" alone must not match
    ['The specified bucket does not exist', 'not-found'],
    // Lowercase run-on ("alreadyexists") is not an AWS shape; stay strict
    ['resource alreadyexists', 'run-on lowercase'],
    // The singular arm is bounded to the WORD: widening it to a bare prefix
    // would swallow unrelated participles ("already existed as a draft" is
    // not a create-time name collision, and crediting it at a create-first
    // site would trigger the destructive delete-first fallback).
    ['the record already existed as a draft', 'participle, not a collision'],
    // NEGATED phrase — the lookbehind's reason for existing. The bare pattern
    // matched this, and a match at the create-first site credits a collision
    // that under `--replace` DELETES the old resource.
    ['the bucket does not already exist', 'negated, not a collision'],
    // MODAL phrase — the sharper half of the same fence: a create rejected
    // for a missing PREREQUISITE would otherwise be reported as a name
    // collision, and the `--replace` advice that refusal prints would delete
    // the live old resource before failing again for the same reason.
    ['The destination bucket must already exist', 'modal "must", a missing prerequisite'],
    ['the target should already exist', 'modal "should"'],
    ['it may already exist', 'modal "may"'],
    // Error-CODE asymmetry, pinned as a decision rather than left implicit:
    // the singular `AlreadyExist` is not an AWS code spelling, so neither arm
    // matches it (the message arm needs a word boundary after `exist`, and the
    // code arm is an exact `AlreadyExists` substring test).
    ['ResourceAlreadyExistException: function my-fn', 'singular error CODE'],
  ])('does not match %j (%s)', (message) => {
    expect(isNameCollisionError(message)).toBe(false);
  });
});

describe('isNameCollisionErrorFrom — reading the ERROR, not the message (#3208)', () => {
  /**
   * VERBATIM, measured us-east-1 2026-09-16 against
   * `@aws-sdk/client-elastic-load-balancing-v2` 3.1126.0 by calling
   * CreateTargetGroup twice under one name with different ports. Pinning the
   * exact text matters because it contains NO error code and never says
   * "already exists" — which is why the message predicate cannot see it.
   */
  const ELBV2_MESSAGE =
    "A target group with the same name 'cdkd3208probe' exists, but with different settings";
  const ELBV2_NAME = 'DuplicateTargetGroupNameException';
  /** The resource under classification. */
  const LID = 'MyTargetGroup';

  function sdkError(name: string, message: string): Error {
    const e = new Error(message);
    e.name = name;
    return e;
  }
  /** An error carrying a `logicalId`, the shape `ProvisioningError` has. */
  function ownedError(logicalId: string, name: string, message: string): Error {
    return Object.assign(sdkError(name, message), { logicalId });
  }

  it('the measured ELBv2 message is NOT matched by the message predicate', () => {
    // The premise. If this flips, the prose matcher has been widened and the
    // delete-direction argument on NAME_COLLISION_ERROR_NAMES needs re-reading
    // before anything below is trusted.
    expect(isNameCollisionError(ELBV2_MESSAGE)).toBe(false);
  });

  it('matches the measured ELBv2 collision by exception NAME', () => {
    expect(isNameCollisionErrorFrom(sdkError(ELBV2_NAME, ELBV2_MESSAGE), LID)).toBe(true);
  });

  it('reaches the SDK error through a provider wrap, which is how it arrives', () => {
    // Providers render `Failed to create X: ${err.message}` and thread the
    // original as `cause`; the NAME survives only on the cause. A top-level-only
    // read reports false here.
    const wrapped = new Error(`Failed to create TargetGroup ${LID}: ${ELBV2_MESSAGE}`, {
      cause: sdkError(ELBV2_NAME, ELBV2_MESSAGE),
    });
    expect(isNameCollisionErrorFrom(wrapped, LID)).toBe(true);
  });

  it.each([
    ['DuplicateTargetGroupNameException'],
    ['DuplicateLoadBalancerNameException'],
    ['DuplicateTrustStoreNameException'],
  ])('credits %s', (name) => {
    // The message deliberately does NOT match the prose predicate, so a green
    // here is about the NAME and not about the text falling through.
    const text = 'some text with no collision phrase';
    expect(isNameCollisionError(text)).toBe(false);
    expect(isNameCollisionErrorFrom(sdkError(name, text), LID)).toBe(true);
  });

  it.each([
    // A listener already bound to that PORT — not a name, and no delete clears it.
    ['DuplicateListenerException'],
    // Repeated keys WITHIN one request — not an existence condition at all.
    ['DuplicateTagKeysException'],
  ])('does NOT credit %s by NAME', (name) => {
    // Asserts the property that is actually true: the name is not in the list,
    // so the NAME arm cannot credit it. Their real AWS messages DO contain
    // "already exists" and are matched by the prose predicate — that is
    // pre-existing and unchanged by #3208, and pinned as such below, so this
    // case must not pretend to fence it.
    expect(NAME_COLLISION_ERROR_NAMES.has(name)).toBe(false);
    expect(isNameCollisionErrorFrom(sdkError(name, 'no collision phrase here'), LID)).toBe(false);
  });

  it('the excluded names are still reachable by their MESSAGE, unchanged by #3208', () => {
    // Stated rather than left implicit: excluding a NAME does not make its
    // message stop matching. `DuplicateListenerException`'s real text says
    // "already exists", so the prose predicate credits it exactly as it did
    // before this change — the exclusion is about not adding a SECOND route.
    const real = 'A listener with the specified port already exists';
    expect(isNameCollisionError(real)).toBe(true);
    expect(
      isNameCollisionErrorFrom(awsSdkError(real, 'DuplicateListenerException'), LID)
    ).toBe(true);
  });

  it('does not credit Lambda ResourceConflictException by name', () => {
    // Why this file refuses name-based classification in general: Lambda raises
    // it for a function in a PENDING state too, so crediting the NAME would
    // delete a live function under `--replace`.
    expect(
      isNameCollisionErrorFrom(sdkError('ResourceConflictException', 'The function is in Pending'), LID)
    ).toBe(false);
    expect(
      isNameCollisionErrorFrom(awsSdkError('Function already exist: fn', 'ResourceConflictException'), LID)
    ).toBe(true);
  });

  it('the name set is exactly the three unambiguous members', () => {
    expect([...NAME_COLLISION_ERROR_NAMES].sort()).toEqual([
      'DuplicateLoadBalancerNameException',
      'DuplicateTargetGroupNameException',
      'DuplicateTrustStoreNameException',
    ]);
  });

  describe('the ANCHOR — a link naming another resource cannot classify this one', () => {
    it('refuses a child resource collision reaching a parent nested stack', () => {
      // NestedStackProvider.create runs a whole child DeployEngine.deploy()
      // inside the PARENT's provider call, so a child failure arrives as the
      // child's own ProvisioningError. Unanchored this classified the PARENT
      // and deleted an entire live child stack.
      //
      // The child failure carries a NAME in the list on purpose. With only a
      // prose message this case would pass for the WRONG reason — the SDK
      // gate already refuses a buried non-AWS message, so the anchor would be
      // untested here and the comment above would overclaim. Measured: with the
      // anchor removed this returns true.
      const childFailure = ownedError('ChildTargetGroup', ELBV2_NAME, ELBV2_MESSAGE);
      const parentWrap = new Error('Failed to create resource ChildTargetGroup', {
        cause: childFailure,
      });
      expect(isNameCollisionErrorFrom(parentWrap, 'MyNestedStack')).toBe(false);
    });

    it('refuses even a NAME match when the link names another resource', () => {
      const other = ownedError('SomeOtherTg', ELBV2_NAME, ELBV2_MESSAGE);
      expect(isNameCollisionErrorFrom(other, LID)).toBe(false);
      // ...and credits it for its OWN resource, so the anchor is not simply
      // rejecting everything.
      expect(isNameCollisionErrorFrom(other, 'SomeOtherTg')).toBe(true);
    });

    it('an error carrying no logicalId is not rejected by the anchor', () => {
      // A raw SDK error has no such field; the anchor must not make the common
      // case unreachable.
      expect(isNameCollisionErrorFrom(sdkError(ELBV2_NAME, ELBV2_MESSAGE), LID)).toBe(true);
    });
  });

  describe('the prose needs BOTH an SDK link and a top-level relay (#3816)', () => {
    it('credits AWS prose relayed by a provider wrapper, at depth 0 or down the chain', () => {
      const raw = awsSdkError('Bucket already exists');
      expect(isNameCollisionErrorFrom(raw, LID)).toBe(true);
      const wrapped = new Error(`Failed to create S3 bucket ${LID}: ${raw.message}`, {
        cause: raw,
      });
      expect(isNameCollisionErrorFrom(wrapped, LID)).toBe(true);
    });

    it('does NOT credit a cdkd refusal quoting a template value, with no SDK link', () => {
      // The issue's shape: an untyped `ProvisioningError` naming THIS resource,
      // its message quoting a property value that carries the phrase.
      const refusal = new ProvisioningError(
        'AWS::AppSync::DataSource DynamoDBConfig.DeltaSyncConfig.DeltaSyncTableTTL must be a ' +
          'number of minutes, got "x already exists" — cdkd refuses to drop it silently',
        'AWS::AppSync::DataSource',
        LID
      );
      expect(isNameCollisionError(refusal.message)).toBe(true);
      expect(isNameCollisionErrorFrom(refusal, LID)).toBe(false);
    });

    it('does NOT credit a buried SDK collision the top level does not relay', () => {
      // A provider's opt-out: one rewording a collision delete-first cannot
      // clear carries no phrase in its wrapper.
      const reworded = new Error("a table named 'taken' is present in database 'mydb'", {
        cause: awsSdkError('Table already exists.', 'AlreadyExistsException'),
      });
      expect(isNameCollisionErrorFrom(reworded, LID)).toBe(false);
    });

    it('does NOT credit a phrase in a cause without $metadata', () => {
      const buried = new Error('Failed to create resource Thing: Bucket already exists', {
        cause: new Error('Bucket already exists'),
      });
      expect(isNameCollisionErrorFrom(buried, LID)).toBe(false);
    });

    it('credits the Cloud Control AlreadyExists handler code', () => {
      const cc = new CloudControlOperationFailedError(
        `CREATE failed for ${LID}: Resource of type 'AWS::Pipes::Pipe' already exists.`,
        'AWS::Pipes::Pipe',
        LID,
        undefined,
        'AlreadyExists',
        'CREATE'
      );
      expect(isNameCollisionErrorFrom(cc, LID)).toBe(true);
      // The code, not the text: the same message under another code does not.
      const other = new CloudControlOperationFailedError(
        cc.message,
        'AWS::Pipes::Pipe',
        LID,
        undefined,
        'InvalidRequest',
        'CREATE'
      );
      expect(isNameCollisionErrorFrom(other, LID)).toBe(false);
    });

    it('anchors the SDK prose too: a link naming another resource refuses it', () => {
      const other = Object.assign(awsSdkError('Bucket already exists'), {
        logicalId: 'SomeOtherBucket',
      });
      expect(isNameCollisionErrorFrom(other, LID)).toBe(false);
      expect(isNameCollisionErrorFrom(other, 'SomeOtherBucket')).toBe(true);
    });
  });

  it('credits a provider-set markNameCollision, anchored like every other signal', () => {
    // How a provider declares a collision AWS states without "already exists"
    // (Route 53's CNAME-beside-a-record) now that cdkd-authored text is not read.
    const marked = markNameCollision(
      new ProvisioningError('Failed to create record set Rec: conflicts', 'AWS::Route53::RecordSet', LID)
    );
    expect(isNameCollisionErrorFrom(marked, LID)).toBe(true);
    expect(isNameCollisionErrorFrom(marked, 'OtherRecord')).toBe(false);
    // It survives the secret mask's clone, which is what the delete-first
    // readers receive.
    const masked = maskSecretsInError(marked, new Map([['Failed to create record set', '{{resolve:ssm:x}}']]));
    expect(masked).not.toBe(marked);
    expect(masked.message).not.toContain('Failed to create record set');
    expect(isNameCollisionErrorFrom(masked, LID)).toBe(true);
    // An unmarked twin with the same text is not.
    expect(
      isNameCollisionErrorFrom(
        new ProvisioningError(marked.message, 'AWS::Route53::RecordSet', LID),
        LID
      )
    ).toBe(false);
  });

  it('does NOT trust bare $metadata: the retry middleware stamps it on socket errors', () => {
    const socket = Object.assign(new Error('Bucket already exists'), {
      $metadata: { attempts: 3, totalRetryDelay: 900 },
    });
    const wrapped = new Error(`Failed to create resource ${LID}: ${socket.message}`, {
      cause: socket,
    });
    expect(isNameCollisionErrorFrom(wrapped, LID)).toBe(false);
  });

  it('credits a Cloud Control AlreadyExists code below a wrapper too', () => {
    const cc = new CloudControlOperationFailedError(
      `CREATE failed for ${LID}: taken`,
      'AWS::Pipes::Pipe',
      LID,
      undefined,
      'AlreadyExists',
      'CREATE'
    );
    expect(isNameCollisionErrorFrom(new Error('outer', { cause: cc }), LID)).toBe(true);
  });

  it('does NOT read an AlreadyExists code inside a logical id (#3816)', () => {
    // A CDK id like this sits in every provider wrapper and in the physical
    // name AWS echoes back — here Lambda's PENDING-state conflict, which must
    // never classify.
    const arn = 'arn:aws:lambda:us-east-1:111122223333:function:Stack-UserAlreadyExistsHandler1A2B3C4D';
    const pending = awsSdkError(`An update is in progress for resource: ${arn}`);
    const wrapped = new Error(
      `Failed to create Lambda function UserAlreadyExistsHandler1A2B3C4D: ${pending.message}`,
      { cause: pending }
    );
    expect(isNameCollisionError(wrapped.message)).toBe(false);
    expect(isNameCollisionErrorFrom(wrapped, 'UserAlreadyExistsHandler1A2B3C4D')).toBe(false);
    // ...while the code as its own token still matches.
    expect(isNameCollisionError('EntityAlreadyExists: Role with name r exists')).toBe(true);
    expect(isNameCollisionError('DBInstanceAlreadyExistsFault')).toBe(true);
    expect(isNameCollisionError('Qev2IdcApplicationAlreadyExistsFault')).toBe(true);
    // An unhashed id inside a name or ARN is refused on either side.
    expect(isNameCollisionError('function:Stack-UserAlreadyExists')).toBe(false);
    expect(isNameCollisionError('arn:aws:lambda:x:1:function:Stack-UserAlreadyExists-a1b2')).toBe(false);
  });

  it("does NOT classify S3's BucketAlreadyExists, whose message states neither form", () => {
    // Accepted narrowing: another account holds the name, so a delete-first
    // would destroy the old bucket and free nothing.
    const aws = awsSdkError(
      'The requested bucket name is not available. The bucket namespace is shared by all users of the system.',
      'BucketAlreadyExists'
    );
    const wrapped = new Error(`Failed to create S3 bucket ${LID}: BucketAlreadyExists. See details`, {
      cause: aws,
    });
    expect(isNameCollisionErrorFrom(wrapped, LID)).toBe(false);
  });

  it('does NOT classify a non-Error throw or a string, whatever its text', () => {
    // Neither can carry AWS's `$metadata`.
    expect(isNameCollisionErrorFrom({ message: 'Bucket already exists' }, LID)).toBe(false);
    expect(isNameCollisionErrorFrom({ toString: () => 'Queue already exists' }, LID)).toBe(false);
    expect(isNameCollisionErrorFrom('Queue already exists', LID)).toBe(false);
  });

  it.each([[undefined], [null], [42], [{}], [new Error('unrelated failure')]])(
    'returns false for %j rather than throwing',
    (input) => {
      expect(isNameCollisionErrorFrom(input, LID)).toBe(false);
    }
  );

  it('terminates on a cyclic cause chain', () => {
    // Termination rests on the depth bound alone — there is no `seen` set.
    const a = new Error('round') as Error & { cause?: unknown };
    a.cause = a;
    expect(isNameCollisionErrorFrom(a, LID)).toBe(false);
  });

  it('walks exactly MAX_CAUSE_CHAIN_DEPTH links', () => {
    // The TIGHT pair, matching this file's convention: depth 4 found, depth 5
    // not. A 3/6 pair stays green with the bound mutated to either 4 or 6.
    const atDepth = (n: number): Error => {
      let e: Error = sdkError(ELBV2_NAME, ELBV2_MESSAGE);
      for (let i = 0; i < n; i++) e = new Error(`wrap ${i}`, { cause: e });
      return e;
    };
    expect(isNameCollisionErrorFrom(atDepth(4), LID)).toBe(true);
    expect(isNameCollisionErrorFrom(atDepth(5), LID)).toBe(false);
  });
});

describe('isNameCooldownError', () => {
  it.each([
    // Error-code style (wrapped SDK error name)
    ['AWS.SimpleQueueService.QueueDeletedRecently: try again later', 'error-code style'],
    // Full wire message form
    [
      'You must wait 60 seconds after deleting a queue before you can create another with the same name.',
      'wire message',
    ],
    // Provider-wrapped message
    [
      'Failed to create SQS queue MyQueue: You must wait 60 seconds after deleting a queue before you can create another with the same name.',
      'provider-wrapped',
    ],
  ])('matches %j (%s)', (message) => {
    expect(isNameCooldownError(message)).toBe(true);
  });

  it.each([
    // A collision is NOT a cooldown (kept separate on purpose: deleting the
    // new resource cannot release a cooldown)
    ['Queue already exists', 'collision'],
    ['AccessDenied: not authorized', 'permanent failure'],
    // A different wait duration must not match the anchored phrase
    ['please wait a few seconds and retry', 'generic wait advice'],
  ])('does not match %j (%s)', (message) => {
    expect(isNameCooldownError(message)).toBe(false);
  });
});

describe('name cooldown — Step Functions + the sibling sweep (issue #2116)', () => {
  /**
   * The POPULATION, asserted against literals that are NOT derived from the
   * constant under test. A table driven off `NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS`
   * itself would be blind to a DELETION — removing an entry would simply stop
   * generating its case and stay green — so the membership check spells every
   * entry out and the count is written as a number.
   *
   * The count is the sweep's own result: 2 spellings before #2116 (both SQS),
   * 5 after. The three additions are the two Step Functions spellings and S3's
   * `conflicting conditional operation`, which was already retryable on the
   * ordinary-create path but invisible to the delete-then-re-create sites.
   */
  it('holds exactly the five swept spellings, and no more', () => {
    expect([...NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS].sort()).toEqual(
      [
        'QueueDeletedRecently',
        'StateMachineDeleting',
        'State Machine is being deleted',
        'conflicting conditional operation',
        'wait 60 seconds',
      ].sort()
    );
    expect(NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS).toHaveLength(5);
  });

  /**
   * The classifier TABLE. `isNameCooldownError` is a classifier, so hand-picked
   * positives cannot fence it: each row is a real message string (an AWS wire
   * sentence, or the exact shape cdkd wraps one in) with its exact expected
   * verdict on BOTH classifiers that decide its fate — the cooldown matcher and
   * `isRetryableTransientError`, the ordinary-create path #2116 item 2 changes.
   *
   * **Both columns are asserted on every row, and the second one is why.** A
   * row asserting only `cooldown === false` is not fenced against the OTHER
   * way a message can become retryable: an entry added to
   * `OTHER_TRANSIENT_ERROR_MESSAGE_PATTERNS` would hand it the same budget by a
   * different door, and this table would stay green. The negatives are the
   * load-bearing direction — a retryable verdict makes an error survivable, so
   * a classifier that swallowed a TERMINAL condition would turn a fast,
   * actionable failure into a full budget of sleep ending in the same error,
   * or, at the `--replace` sites, into retrying a create that can never succeed
   * while the old resource is already deleted.
   *
   * Every verdict below was MEASURED against the real classifiers before being
   * written down, not predicted — including the two rows that are legitimately
   * `transient: true` while `cooldown: false`, which a guessed table would have
   * got wrong in the direction that looks tidiest.
   */
  it.each([
    // message, isNameCooldownError, isRetryableTransientError, label
    // --- Step Functions: the measured #2116 failure, both spellings ---------
    [
      // Verbatim from the issue's real-AWS transcript (account id elided),
      // including cdkd's own `Failed to create ...` wrap.
      "Failed to create Providerwaiterstatemachine5D4A9DF0: Failed to create Step Functions state machine Providerwaiterstatemachine5D4A9DF0: State Machine is being deleted: 'arn:aws:states:us-east-1:111122223333:stateMachine:CustomResourceProviderStack-Providerwaiterstatemachine5D4A9DF0'",
      true,
      true,
      'SFN wire message, cdkd-wrapped — the exact string that filed the issue',
    ],
    [
      // The spelling `tests/integration/custom-resource-provider/verify.sh`
      // records, where the SDK surfaces the error CODE alongside the sentence.
      'StateMachineDeleting: State Machine is being deleted',
      true,
      true,
      'SFN error code + sentence',
    ],
    [
      // The code ALONE, i.e. an SDK error whose name survived the wrap but
      // whose sentence did not. The SQS pair proves this happens, and the
      // code-only form was the half that was unrecognised there.
      'Failed to create StateMachine Waiter: StateMachineDeleting',
      true,
      true,
      'SFN error code alone',
    ],
    // --- SQS: both spellings, now agreeing on the ordinary-create path ------
    ['AWS.SimpleQueueService.QueueDeletedRecently', true, true, 'SQS error code'],
    [
      'You must wait 60 seconds after deleting a queue before you can create another with the same name.',
      true,
      true,
      'SQS wire message',
    ],
    // --- S3: the sweep hit that was one-sided before -----------------------
    [
      'OperationAborted: A conflicting conditional operation is currently in progress against this resource. Please try again.',
      true,
      true,
      'S3 OperationAborted during an async bucket delete',
    ],
    // --- NEGATIVES: terminal conditions that must NOT read as a cooldown ---
    [
      // A plain collision. Deleting the NEW resource cannot release the OLD
      // name, so crediting a cooldown here would retry a doomed create.
      "Resource of type 'AWS::SQS::Queue' with identifier 'my-queue' already exists.",
      false,
      false,
      'name collision, not a cooldown',
    ],
    [
      // ELBv2. The sweep found this and deliberately LEFT IT OUT: AWS raises
      // `DuplicateLoadBalancerName` for a live load balancer just as readily
      // as for a deleting one, so it cannot be distinguished from terminal.
      'DuplicateLoadBalancerName: A load balancer with the same name already exists',
      false,
      false,
      'ELBv2 duplicate name — excluded, indistinguishable from a live LB',
    ],
    [
      // DynamoDB's CREATE-side refusal, which is the spelling the
      // indistinguishable-from-terminal rationale actually describes. AWS says
      // this whether the table is live or still DELETING.
      'An error occurred (ResourceInUseException) when calling the CreateTable operation: Table already exists: MyStack-Table',
      false,
      false,
      'DynamoDB create-side refusal — excluded, indistinguishable from a live table',
    ],
    [
      // DynamoDB's `Table is being deleted`, which IS distinguishable — so it
      // is excluded for a DIFFERENT reason, and the two are not merged: the
      // destroy runner's outer loop re-invokes `delete()` for anything
      // `isRetryableTransientError` accepts, and each of those invocations
      // pays a full index-settle poll, which is the arithmetic
      // `src/provisioning/dynamodb-index-busy-delete.ts` derives against the
      // 30-minute per-resource deadline.
      //
      // The exemplar is a `DeleteTable` call, matching that reason: the budget
      // this row is about is the DELETE path's. (The identical sentence also
      // arrives from `UpdateTable` — see
      // `tests/unit/scripts/integ-delete-retry-race-driver.test.ts` — and the
      // verdict is the same either way, since the classifier reads only the
      // message.)
      'An error occurred (ResourceInUseException) when calling the DeleteTable operation: Table is being deleted',
      false,
      false,
      'DynamoDB table being deleted — excluded for the delete-budget interaction',
    ],
    // --- #2226: measured live, create issued while the old holder DELETING --
    // Each string below is the verbatim refusal (account id elided) returned
    // WHILE the previous holder was still deleting. It is byte-identical to the
    // refusal for a LIVE holder, so the row asserts BOTH polarities at once:
    // the cooldown spelling and its terminal twin are one string, and it stays
    // terminal on the ordinary create path.
    [
      'An error occurred (ResourceInUseException) when calling the CreateStream operation: Stream cdkd-probe-2226-kin under account 111122223333 already exists.',
      false,
      false,
      'Kinesis stream DELETING — excluded, identical to the live-stream refusal',
    ],
    [
      'An error occurred (ResourceInUseException) when calling the CreateDeliveryStream operation: Firehose cdkd-probe-2226-fh under accountId 111122223333 already exists',
      false,
      false,
      'Firehose delivery stream DELETING — excluded, identical to the live-stream refusal',
    ],
    [
      // No cooldown exists (DeleteTargetGroup is synchronous); this is the only
      // refusal the code carries, and it names a LIVE target group.
      "An error occurred (DuplicateTargetGroupName) when calling the CreateTargetGroup operation: A target group with the same name 'cdkd-probe-2226-tg' exists, but with different settings",
      false,
      false,
      'ELBv2 target group — excluded, no cooldown window exists',
    ],
    [
      // Secrets Manager. The one-sided shape S3's entry was promoted for, and
      // deliberately NOT promoted: the same sentence covers a force-deleted
      // secret (seconds) and a 7-30 DAY recovery window. It is `transient:
      // true` today via the generic table's `scheduled for deletion`, and this
      // row pins that #2116 left that exactly as it was — the assertion is
      // about the COOLDOWN column staying false.
      'AWS Secrets Manager: You cannot create this secret because a secret with this name is already scheduled for deletion.',
      false,
      true,
      'Secrets Manager — excluded from the cooldown class, generic entry untouched',
    ],
    [
      // NOT `transient: false`. This message carries `not authorized to
      // perform`, an IAM-propagation pattern, so it is legitimately retryable
      // on the dense grid — a freshly-created role often answers exactly this.
      // Asserting `false` here would have been a guess that happened to look
      // right; the measured verdict is what fences the row.
      'AccessDenied: User is not authorized to perform states:CreateStateMachine',
      false,
      true,
      'authorization failure — retryable as IAM propagation, but never a cooldown',
    ],
    [
      // The nearest MISS to the SFN sentence: a state machine that is gone,
      // not one that is going. Retrying cannot help.
      'StateMachineDoesNotExist: State Machine Does Not Exist',
      false,
      false,
      'state machine absent, not deleting',
    ],
    [
      // Anchoring check: a generic "please wait" must not match the SQS entry.
      'ThrottlingException: please wait a few seconds and retry',
      false,
      false,
      'generic wait advice',
    ],
  ])('classifies %j as cooldown=%s transient=%s (%s)', (message, cooldown, transient) => {
    expect(isNameCooldownError(message)).toBe(cooldown);
    // The ordinary-create path. Asserted on EVERY row, positives and negatives
    // alike, so a widening through the generic table cannot slip past.
    expect(isRetryableTransientError(new Error(message), message)).toBe(transient);
    // The delete-then-re-create sites read this one; a cooldown must reach it.
    if (cooldown) expect(isRecreateRetryableError(message)).toBe(true);
  });

  /**
   * ITEM 2 of the issue, stated as its own assertion because it is a BEHAVIOUR
   * change rather than a wider matcher: a name cooldown is now retryable on the
   * ORDINARY create path, where nothing in the process knows a prior run
   * deleted anything. That is the reachable case — the measured failure was a
   * fresh `cdkd deploy` after a `cdkd destroy`, with no `--replace` and no
   * rollback involved, so item 1 alone would not have fixed it.
   */
  it.each(NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS)(
    'makes %j retryable on the ordinary create path, not only at the re-create sites',
    (pattern) => {
      const message = `Failed to create Waiter: ${pattern} (details)`;
      expect(isRetryableTransientError(new Error(message), message)).toBe(true);
      expect(RETRYABLE_ERROR_MESSAGE_PATTERNS).toContain(pattern);
    }
  );

  it('keeps the cooldown class OUT of the dense IAM-propagation cadence', () => {
    // A name cooldown is a long window (SQS's is 60s), so it wants the generic
    // exponential schedule, not the sub-second propagation probe grid.
    for (const pattern of NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS) {
      expect(isIamPropagationError(`Failed to create Waiter: ${pattern}`)).toBe(false);
    }
  });

  it('does not let a cooldown be read as a name COLLISION', () => {
    // The dangerous direction at the create-first sites: a collision verdict
    // under `--replace` DELETES the live old resource. None of these spellings
    // may reach that classifier.
    for (const pattern of NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS) {
      expect(isNameCollisionError(`Failed to create Waiter: ${pattern}`)).toBe(false);
    }
  });
});

describe('isRecreateRetryableError', () => {
  it('accepts both the collision and the cooldown signatures', () => {
    expect(isRecreateRetryableError('Queue already exists')).toBe(true);
    expect(isRecreateRetryableError('ResourceAlreadyExistsException')).toBe(true);
    expect(
      isRecreateRetryableError(
        'You must wait 60 seconds after deleting a queue before you can create another with the same name.'
      )
    ).toBe(true);
    expect(isRecreateRetryableError('QueueDeletedRecently')).toBe(true);
  });

  // #2226: the Kinesis / Firehose DELETING-window refusals are excluded from
  // the cooldown list, but they read "already exists", so the re-create sites
  // still wait them out through the COLLISION arm. Pinned so that exclusion is
  // not mistaken for "the re-create sites fail fast on these".
  it.each([
    [
      'An error occurred (ResourceInUseException) when calling the CreateStream operation: Stream s under account 111122223333 already exists.',
      true,
    ],
    [
      'An error occurred (ResourceInUseException) when calling the CreateDeliveryStream operation: Firehose f under accountId 111122223333 already exists',
      true,
    ],
    [
      "An error occurred (DuplicateTargetGroupName) when calling the CreateTargetGroup operation: A target group with the same name 't' exists, but with different settings",
      false,
    ],
  ])('re-create verdict for %j is %s, via the collision arm only', (message, expected) => {
    expect(isNameCooldownError(message)).toBe(false);
    expect(isNameCollisionError(message)).toBe(expected);
    expect(isRecreateRetryableError(message)).toBe(expected);
  });

  // The delete-then-re-create sites (the `--replace` delete-first fallback,
  // the recreate-via-* path, the rollback executor's delete-new-first) use
  // THIS as their retry filter, so the #1625 widening changed their behavior
  // too — a late name release after deleting a Lambda now retries instead of
  // failing the deploy. Pinned separately from `isNameCollisionError` because
  // the two are consumed at different sites.
  it('accepts the Lambda SINGULAR collision spelling (#1625)', () => {
    expect(isRecreateRetryableError('Function already exist: MyStack-MyFn')).toBe(true);
  });

  it('rejects unrelated failures', () => {
    expect(isRecreateRetryableError('AccessDenied: not authorized')).toBe(false);
    expect(isRecreateRetryableError('Rate exceeded')).toBe(false);
  });
});

describe('isResourcePolicyPrincipalError (#7428)', () => {
  it('is a subset of the IAM-propagation patterns, so the engine retries the same wordings', () => {
    expect(RESOURCE_POLICY_PRINCIPAL_PATTERNS.length).toBeGreaterThanOrEqual(5);
    for (const p of RESOURCE_POLICY_PRINCIPAL_PATTERNS) {
      expect(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS).toContain(p);
    }
  });

  it.each([
    'MalformedPolicyDocumentException: This resource policy contains an unsupported principal.',
    "Invalid parameter at 'PolicyText' failed to satisfy constraint: 'Principal not found'",
    'Provided principal is not valid. Please input a valid principal and retry the request.',
    'Policy contains invalid Principal block.',
    'Policy contains an invalid principal',
    'ValidationException: One or more parameter values were invalid: Invalid principal in policy document.',
  ])('matches %s', (message) => {
    expect(isResourcePolicyPrincipalError(message)).toBe(true);
  });

  it.each([
    'User: arn:aws:iam::1:user/x is not authorized to perform: ecr:SetRepositoryPolicy',
    'Invalid repository policy provided',
    'Policy contains invalid action.',
  ])('leaves %s to fail at once', (message) => {
    expect(isResourcePolicyPrincipalError(message)).toBe(false);
  });
});

describe('isIamPropagationError', () => {
  it.each([
    // EC2 RunInstances against a just-created instance profile (the measured
    // ~10s-of-backoff case).
    [
      'Value (BenchEc2-Instance1InstanceProfileC04770B7) for parameter iamInstanceProfile.name is invalid. Invalid IAM Instance Profile name',
      'EC2 fresh instance profile',
    ],
    ['The role defined for the function cannot be assumed by Lambda.', 'Lambda exec role'],
    ['Service is unable to assume provided role. Please verify role TrustPolicy', 'Glue'],
    ['Service is unable to assume the role arn:aws:iam::1:role/r to access null.', 'Glue the-role'],
    [
      'The security token included in the request is invalid. (Service: AmazonDynamoDBv2; Error Code: UnrecognizedClientException)',
      'Glue assumed-session token',
    ],
    [
      'Received Exception while reading from provided stream. The security token included in the request is invalid.',
      'Lambda ESM stream-read token',
    ],
    ['User: arn:aws:iam::1:user/x is not authorized to perform: sts:AssumeRole', 'authz'],
    ['Invalid principal in policy', 'S3 bucket policy'],
    ['Invalid parameter: Policy Error: PrincipalNotFound', 'SNS topic policy'],
    // Issue #7428: the same fresh-principal race, AWS's exact wording per service.
    [
      'MalformedPolicyDocumentException: This resource policy contains an unsupported principal.',
      'Secrets Manager resource policy',
    ],
    [
      "InvalidParameterException: Invalid parameter at 'PolicyText' failed to satisfy constraint: 'Principal not found'",
      'ECR repository policy',
    ],
    [
      'Provided principal is not valid. Please input a valid principal and retry the request.',
      'Backup vault access policy',
    ],
    ['InvalidPolicyException: Policy contains invalid Principal block.', 'EFS file system policy'],
    ['ValidationException: Policy contains an invalid principal', 'EventBridge bus policy'],
    [
      'ValidationException: One or more parameter values were invalid: Invalid principal in policy document.',
      'DynamoDB resource policy',
    ],
    ['Caught ServiceAccessDeniedException for ECSInfrastructureRole[arn:...]', 'ECS CC API'],
    ['Invalid InstanceProfile: EmrRole.', 'EMR'],
    ['Invalid IamInstanceProfile: AsgProfile', 'Auto Scaling launch configuration'],
    ['Failed to authorize instance profile arn:aws:iam::1:instance-profile/p.', 'EMR authorize'],
    // IAM-to-IAM eventual consistency: CreateAccessKey right after the same
    // deploy's CreateUser (issue #1323 — User + AccessKey in one stack).
    [
      'NoSuchEntity: The user with name cdkd-iam-access-key-user cannot be found.',
      'IAM per-user write racing CreateUser',
    ],
    // SNS delivery-status feedback role created ~1s earlier in the same stack
    // (issue #1160 sns batch — sns-sqs-event fixture).
    [
      'Invalid parameter: LambdaSuccessFeedbackRoleArn: arn:aws:iam::1:role/r is not a valid role to allow SNS to write to Cloudwatch Logs',
      'SNS delivery-status feedback role',
    ],
    // CloudTrail CloudWatch Logs delivery role created ~1s earlier in the same
    // stack (issue #1160 cloudtrail batch — cloudtrail-trail fixture). The live
    // CFn A/B passed with this same trust policy because CFn is slower.
    [
      'Failed to create CloudTrail Trail Trail: Access denied. Verify in IAM that the role has adequate trust relationships.',
      'CloudTrail CW Logs delivery role',
    ],
    // Cognito UserPool racing the CDK `UserPool` L2's auto-created SMS role
    // (issue #2901). Spelled the way the
    // PROVIDER produces it -- `CognitoUserPoolProvider.create`'s catch wraps
    // `error.message` in this sentence -- rather than as the bare AWS text, so
    // the case exercises the string the classifier actually receives.
    [
      'Failed to create Cognito User Pool UserIdentityUserPoolA179CDAC: Role does not have a trust relationship allowing Cognito to assume the role',
      'Cognito fresh SMS role',
    ],
  ])('classifies %j as IAM propagation (%s)', (message) => {
    expect(isIamPropagationError(message)).toBe(true);
    // Cadence selection must never widen retryability.
    expect(isRetryableTransientError(new Error(message), message)).toBe(true);
  });

  it.each([
    // Retryable, but NOT propagation — these want exponential backoff.
    ['Rate exceeded. Ensure you have the high-throughput setting enabled', 'throttle'],
    ['The function is currently in the following state: Pending', 'Lambda Pending'],
    ['The vpc has dependencies and cannot be deleted.', 'DependencyViolation'],
    [
      'You must wait 60 seconds after deleting a queue before you can create another with the same name.',
      'SQS cooldown',
    ],
    ['The function could not be updated due to a concurrent update operation', 'Lambda lock'],
    [
      'The operation cannot be performed at this time. An update is in progress for resource: arn:aws:lambda:us-east-1:123456789012:function:MyStack-Fn',
      'Lambda update in progress (#6401)',
    ],
  ])('does not classify %j as IAM propagation (%s)', (message) => {
    expect(isIamPropagationError(message)).toBe(false);
    expect(isRetryableTransientError(new Error(message), message)).toBe(true);
  });

  it('does not classify a permanent failure as IAM propagation', () => {
    expect(isIamPropagationError('ValidationError: image id is malformed')).toBe(false);
  });

  it('does not let the "The user with name" pattern catch the already-exists collision phrasing', () => {
    // IAM's EntityAlreadyExists reads "User with name X already exists." (no
    // leading "The") — it must stay non-retryable, not burn propagation
    // retries.
    const message = 'EntityAlreadyExists: User with name cdkd-user already exists.';
    expect(isIamPropagationError(message)).toBe(false);
    expect(isRetryableTransientError(new Error(message), message)).toBe(false);
  });
});

describe('Cognito SMS-role sns:Publish propagation (#5809)', () => {
  // Measured verbatim on real AWS (us-east-1) against a role without the grant.
  const AWS_TEXT = 'Role does not have permission to publish with SNS';
  const WRAPPED = `Failed to create Cognito User Pool RacedUserPool: ${AWS_TEXT}`;

  it('is matched by exactly the sns:Publish pattern', () => {
    const matching = IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS.filter((p) => WRAPPED.includes(p));
    expect(matching).toEqual(['does not have permission to publish with SNS']);
    expect(isIamPropagationError(WRAPPED)).toBe(true);
    expect(isRetryableTransientError(new Error(WRAPPED), WRAPPED)).toBe(true);
  });

  // The neighbouring entries this text must NOT be carried by: the #2901
  // trust entry and the generic IAM-permission phrasing.
  it.each(['does not have a trust relationship allowing', 'does not have required permissions'])(
    'is NOT matched by the neighbour pattern %j',
    (neighbour) => {
      expect(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS).toContain(neighbour);
      expect(WRAPPED.includes(neighbour)).toBe(false);
    }
  );
});

describe('Cognito SMS-role trust propagation (#2901)', () => {
  // The two strings the reporter captured, verbatim: the raw AWS text and the
  // exception name beside it in the `cdkd events` JSON.
  const AWS_TEXT = 'Role does not have a trust relationship allowing Cognito to assume the role';
  const AWS_CODE = 'InvalidSmsRoleTrustRelationshipException';
  const WRAPPED = `Failed to create Cognito User Pool UserIdentityUserPoolA179CDAC: ${AWS_TEXT}`;

  // The discriminating assertion, and the reason it is spelled as an EXACT set
  // rather than as a boolean. `isIamPropagationError(WRAPPED)` alone would stay
  // green if some unrelated pattern started covering this message -- the table
  // above already asserts the boolean, so a second boolean adds nothing. Naming
  // the matching pattern proves the classification is carried by THIS entry, so
  // deleting it goes red with an empty array rather than falling through to a
  // neighbour.
  it('is matched by exactly the tail-anchored trust-relationship pattern', () => {
    const matching = IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS.filter((p) => WRAPPED.includes(p));
    expect(matching).toEqual(['does not have a trust relationship allowing']);
  });

  // The four near misses the issue reported as "none of the existing patterns
  // match". Pinned as a NEGATIVE so a later edit that loosens any of them --
  // 'trust policy' lower-cased into 'trust relationship', say -- shows up here
  // as a second matcher rather than silently making the case above vacuous.
  it.each(['trust policy', 'Trusted Entity', 'does not have required permissions', 'execution role'])(
    'is NOT matched by the near-miss pattern %j',
    (nearMiss) => {
      expect(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS).toContain(nearMiss);
      expect(WRAPPED.includes(nearMiss)).toBe(false);
    }
  );

  // The anchor deliberately omits the service name so a sibling service
  // rendering the same sentence is covered without a second wording having to
  // be found in production. AWS spells it "allowing <Service> to assume the
  // role", so this is the property that generalization rests on.
  it('covers the same sentence rendered for another service', () => {
    const sibling = 'Role does not have a trust relationship allowing Pinpoint to assume the role';
    expect(isIamPropagationError(sibling)).toBe(true);
    expect(isRetryableTransientError(new Error(sibling), sibling)).toBe(true);
  });

  // Pins the reason the fix does NOT key on the exception name, which is what
  // the issue asked for. `CognitoUserPoolProvider` interpolates `error.message`
  // only, so the code never reaches the classifier -- and this asserts the
  // classifier's own half of that: a code-only string is not retryable, so an
  // entry added for the code would be dead rather than redundant.
  it('does not classify the bare exception name, which never reaches the classifier', () => {
    expect(isIamPropagationError(AWS_CODE)).toBe(false);
    expect(isRetryableTransientError(new Error(AWS_CODE), AWS_CODE)).toBe(false);
  });
});

describe('Lambda CapacityProvider operator-role propagation (#3174)', () => {
  // The message the Cloud Control create of the #3174 fixture failed with,
  // copied from that run's log (request id kept). Its shape is the
  // CREATE-failure text `CloudControlProvider` builds, which is what the
  // engine's retry loop classifies.
  const ANCHOR = "The operator role is invalid or doesn't have sufficient permissions";
  const WRAPPED =
    'CREATE failed for Provider2281708E: ' +
    `${ANCHOR}. Verify the role and permissions and try again. ` +
    '(Service: Lambda, Status Code: 400, Request ID: 6978e8e1-8aac-41fa-8a03-6400c7a96a28) ' +
    '(SDK Attempt Count: 1)';

  // An exact set, not a boolean, for the reason the #2901 block states: it
  // proves THIS entry carries the classification, so deleting it goes red
  // with an empty array instead of falling through to a neighbour.
  it('is matched by exactly the operator-role pattern', () => {
    const matching = IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS.filter((p) => WRAPPED.includes(p));
    expect(matching).toEqual([ANCHOR]);
  });

  it('is classified as IAM propagation and as retryable', () => {
    expect(isIamPropagationError(WRAPPED)).toBe(true);
    expect(isRetryableTransientError(new Error(WRAPPED), WRAPPED)).toBe(true);
  });

  // The invariant rather than a list of neighbours: across EVERY message
  // pattern, not only the propagation subset, this entry is the only one the
  // rejection reaches. A loosened neighbour, or a new entry that also matches,
  // shows up here as a second element.
  it('is matched by no other retryable message pattern', () => {
    const matching = RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => WRAPPED.includes(p));
    expect(matching).toEqual([ANCHOR]);
  });

  // A different 400 from the same handler, measured on 2026-09-15, stays
  // terminal: the anchor names the role, not the capacity provider.
  it('does not retry the same handler rejecting an unsupported Availability Zone', () => {
    const azRejection =
      "CREATE failed for Provider2281708E: One or more subnets in Availability Zone(s) us-east-1e aren't supported. " +
      'Select subnets from supported Availability Zones. (Service: Lambda, Status Code: 400)';
    expect(isIamPropagationError(azRejection)).toBe(false);
    expect(isRetryableTransientError(new Error(azRejection), azRejection)).toBe(false);
  });

  // The AZ case above shares no token with the anchor, so it cannot constrain
  // the anchor's LENGTH: an anchor shortened to "operator role is invalid"
  // would still pass it. This one is CONSTRUCTED for that job and is not a
  // message AWS has been observed to emit -- it reuses the anchor's opening
  // clause and then diverges, so every prefix of the anchor short of
  // "sufficient permissions" matches it and turns this case red. What it pins
  // is that the entry keeps discriminating on the part of the sentence that
  // names the propagation failure, not on the words identifying the role.
  it('does not retry a rejection sharing only the anchor opening clause', () => {
    const sharedPrefix =
      "CREATE failed for Provider2281708E: The operator role is invalid or doesn't have the " +
      'required trust relationship. (Service: Lambda, Status Code: 400)';
    expect(sharedPrefix).toContain("The operator role is invalid or doesn't have");
    expect(isIamPropagationError(sharedPrefix)).toBe(false);
    // The table fence: no entry admits it. (The sentence is retried since
    // #8059 all the same, as the fresh-role shape "<role> is invalid", which
    // is a separate predicate; this case fences the ENTRY's length.)
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => sharedPrefix.includes(p))).toEqual([]);
  });

  // The case above fences the anchor's HEAD only, so a TAIL-anchored shortening
  // (`or doesn't have sufficient permissions`, dropping the subject) survives it
  // and the Availability Zone case alike. This one carries the identical tail
  // under a DIFFERENT subject, so that cut turns it red. Constructed, like its
  // sibling, and likewise not a message AWS has been observed to emit. The two
  // together bound the anchor from both ends. Measured on this tree: every
  // head prefix of length 1-45 reds the head case, and the first survivor is
  // 46 -- a cut inside `sufficient`, ending `... doesn't have s`. That cut is
  // NOT harmless: a shorter `.includes` needle matches MORE, so it would admit
  // an unrelated `... doesn't have sufficient capacity`. Neither near-miss
  // catches it, because both diverge from the anchor before that point; what
  // catches it is the exact-set pair above, which compares the entry against
  // `ANCHOR` itself. The near-misses fence what the classifier DISCRIMINATES;
  // the exact-set cases fence what the entry IS.
  it('does not retry a rejection sharing only the anchor tail', () => {
    const sharedTail =
      "CREATE failed for Provider2281708E: The scaling role is invalid or doesn't have " +
      'sufficient permissions. (Service: Lambda, Status Code: 400)';
    expect(sharedTail).toContain("or doesn't have sufficient permissions");
    expect(sharedTail).not.toContain('The operator role');
    // Premise: the subject is not itself a pattern (`execution role` IS one), so
    // a green verdict here is about the anchor and not about a sibling entry.
    expect(
      RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((pattern) => sharedTail.includes(pattern))
    ).toEqual([]);
    expect(isIamPropagationError(sharedTail)).toBe(false);
    // Retried since #8059 as the fresh-role shape "<role> is invalid"; the
    // table-only checks above are what fence the entry.
  });
});

/**
 * The SAME create, two stages further into the same race (issue #3227).
 *
 * The #3174 entry above covers the first window of a fresh operator role. A
 * probe against a seconds-old role showed the rejection MOVE rather than
 * clear -- two roles, same order, success 13s and 14s after the role was
 * created: the operator-role wording twice, then the `ec2:` wording, then
 * SUCCESS. And three fresh cdkd deploys from empty state failed on a THIRD
 * wording, about the security group. Neither matched any pattern, so the
 * create was single-shot on the first and gave up after one retry on the
 * second -- `gave up after 1 IAM-propagation retry over 0.25s`, a budget that
 * never opened rather than one that ran out.
 */
describe('Lambda CapacityProvider security-group propagation (#3227)', () => {
  // Both in the CREATE-failure shape `CloudControlProvider` builds, which is
  // what the retry loop classifies. SG_INVALID is verbatim from the issue's
  // failing runs. EC2_PERMISSION is verbatim from a LIVE cdkd run of the
  // `lambda-capacity-provider-default-name` fixture (ap-northeast-1,
  // 2026-09-16), where this wording arrived on attempt 2 and was retried --
  // with the account id and request id replaced. Note the tail the issue's
  // probe table abbreviated: "... on the capacity provider. Grant the operator
  // role ec2:DescribeSecurityGroups permission and try again." The pattern is a
  // prefix of the sentence, so it matches either way; the verbatim tail is here
  // so the case exercises the text AWS actually sends.
  const SG_INVALID =
    'CREATE failed for Provider2281708E: One or more security group IDs are invalid. ' +
    'Check that the IDs are correct and try again. (Service: Lambda, Status Code: 400)';
  const EC2_PERMISSION =
    'CREATE failed for SpareProvider8B33A338: The operator role ' +
    'arn:aws:iam::123456789012:role/CdkdLmiCapacityProviderExample-SpareProviderOperatorRole6345D27C ' +
    "doesn't have permission to perform ec2:DescribeSecurityGroups on the capacity provider. " +
    'Grant the operator role ec2:DescribeSecurityGroups permission and try again. ' +
    '(Service: Lambda, Status Code: 400, Request ID: 00000000-0000-0000-0000-000000000000) ' +
    '(SDK Attempt Count: 1)';

  it.each([
    ['the security-group wording', SG_INVALID],
    ['the ec2:DescribeSecurityGroups wording', EC2_PERMISSION],
  ])('classifies %s as IAM propagation and as retryable', (_label, message) => {
    expect(isIamPropagationError(message)).toBe(true);
    expect(isRetryableTransientError(new Error(message), message)).toBe(true);
  });

  // The exact set, not a boolean: deleting an entry goes red with an empty
  // array rather than falling through to a neighbour that happens to match.
  it.each([
    ['the security-group wording', SG_INVALID, 'One or more security group IDs are invalid'],
    [
      'the ec2:DescribeSecurityGroups wording',
      EC2_PERMISSION,
      "doesn't have permission to perform ec2:DescribeSecurityGroups",
    ],
  ])('%s is matched by exactly its own entry', (_label, message, entry) => {
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => message.includes(p))).toEqual([entry]);
  });

  // `not authorized to perform` is in the list and is the phrase a reader
  // expects to cover the ec2 case. It does NOT: the handler writes "doesn't
  // have permission to perform". Without this the new entry looks redundant
  // and the next reader deletes it.
  it('is not covered by the `not authorized to perform` entry already in the list', () => {
    expect(EC2_PERMISSION).not.toContain('not authorized to perform');
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS).toContain('not authorized to perform');
    // Positive witness, in THIS case: the wording IS retryable, and only
    // through the new entry. Without it the two lines above hold with the
    // entry deleted -- they would then describe a message nothing covers.
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => EC2_PERMISSION.includes(p))).toEqual([
      "doesn't have permission to perform ec2:DescribeSecurityGroups",
    ]);
  });

  // The narrowing the entry states: only the ONE action was observed, so the
  // pattern must not generalise to every EC2 action on the same phrasing.
  it('does not match the same phrasing for a different EC2 action', () => {
    // The verbatim sentence with ONLY the action swapped, so the two differ in
    // exactly the part the pattern's narrowness is about.
    const other = EC2_PERMISSION.split('ec2:DescribeSecurityGroups').join(
      'ec2:CreateNetworkInterface'
    );
    expect(other).not.toContain('DescribeSecurityGroups');
    // Positive witness first: the identical sentence for the OBSERVED action
    // matches. Without it this case is satisfied by an empty list too, and
    // proves nothing about where the pattern stops.
    expect(isIamPropagationError(EC2_PERMISSION)).toBe(true);
    expect(isIamPropagationError(other)).toBe(false);
    expect(isRetryableTransientError(new Error(other), other)).toBe(false);
  });

  // The stated cost of an entry that names no role: a genuinely wrong id in a
  // template is retried before it surfaces. Pinned so the trade is visible
  // rather than discovered.
  it('also matches a genuinely wrong security group id, which is the stated trade', () => {
    const permanent =
      'CREATE failed for Other: One or more security group IDs are invalid. ' +
      'Check that the IDs are correct and try again. (Service: Lambda, Status Code: 400)';
    expect(isIamPropagationError(permanent)).toBe(true);
  });

  // A control: an unrelated Lambda 400 from the same handler stays terminal,
  // so the two entries did not widen the classifier generally.
  it('leaves an unrelated rejection from the same handler terminal', () => {
    // Positive witnesses: both new wordings ARE retryable in this same case, so
    // a terminal verdict below is a discrimination, not an empty table.
    expect(isIamPropagationError(SG_INVALID)).toBe(true);
    expect(isIamPropagationError(EC2_PERMISSION)).toBe(true);
    const unrelated =
      "CREATE failed for Provider2281708E: One or more subnets in Availability Zone(s) us-east-1e aren't " +
      'supported. Select subnets from supported Availability Zones. (Service: Lambda, Status Code: 400)';
    expect(isIamPropagationError(unrelated)).toBe(false);
    expect(isRetryableTransientError(new Error(unrelated), unrelated)).toBe(false);
  });
});

// Lambda NetworkConnector (issue #6775): the operator-role rejection moves to
// a different wording on a different handler.
describe('Lambda NetworkConnector operator role (issue #6775)', () => {
  const CLAUSE = 'due to invalid ConnectorOperatorRole permissions';
  const OBSERVED =
    'CREATE failed for Connector: Encountered unauthorized operation while calling EC2 ' +
    `${CLAUSE} (Service: LambdaCore, Status Code: 400, Request ID: fd876e38-1ea3-4905-a28f-34edf22664cc)`;

  it('classifies the observed wording as IAM propagation and as retryable, via its own entry only', () => {
    expect(isIamPropagationError(OBSERVED)).toBe(true);
    expect(isRetryableTransientError(new Error(OBSERVED), OBSERVED)).toBe(true);
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => OBSERVED.includes(p))).toEqual([CLAUSE]);
  });

  it('does not retry the same prefix without the ConnectorOperatorRole clause', () => {
    const other =
      'CREATE failed for Connector: Encountered unauthorized operation while calling EC2 ' +
      '(Service: LambdaCore, Status Code: 400)';
    expect(isIamPropagationError(other)).toBe(false);
    expect(isRetryableTransientError(new Error(other), other)).toBe(false);
  });
});

/**
 * AWS::ECS::Gateway infrastructure-role propagation (issue #5661).
 *
 * Cloud Control's create of a gateway whose `InfrastructureRoleArn` role was
 * created seconds earlier in the same deploy is rejected twice over, the
 * wording moving as the role propagates: first the role cannot be assumed,
 * then the session it yields is not valid yet. Both texts are verbatim from
 * real runs of the #5634 gateway fixture (2026-11-02, us-east-1; account id
 * replaced), in the CREATE-failure shape `CloudControlProvider` builds.
 */
describe('ECS Gateway infrastructure-role propagation (#5661)', () => {
  const ASSUME_ANCHOR = 'Could not assume the infrastructure role';
  const CREDENTIALS_ANCHOR =
    'AWS was not able to validate the provided access credentials (Service: Ecs,';
  const ASSUME =
    'CREATE failed for Gateway: AccessDenied: Could not assume the infrastructure role ' +
    'arn:aws:iam::123456789012:role/CdkdEcsServiceGatewayConnectorsExample-GatewayInfra-ebdc2d2f4fca. ' +
    'Restore the role and allow ecs.amazonaws.com to assume it, then retry. ' +
    '(Service: Ecs, Status Code: 400, Request ID: 34d7c614-53f2-488c-80b2-1121f89521c2) (SDK Attempt Count: 1)';
  const CREDENTIALS =
    'CREATE failed for Gateway: Access denied: AWS was not able to validate the provided access credentials ' +
    '(Service: Ecs, Status Code: 400, Request ID: e0ace6b5-d3b7-45dc-bdd1-05eafe361471) (SDK Attempt Count: 1)';

  const ccError = (message: string): CloudControlOperationFailedError =>
    new CloudControlOperationFailedError(
      message,
      'AWS::ECS::Gateway',
      'Gateway',
      undefined,
      'AccessDenied',
      'CREATE'
    );

  // Exact sets across EVERY message pattern, as in the #3174 block: each
  // wording is carried by its own entry and by nothing else, so deleting an
  // entry goes red with an empty array rather than falling through to a
  // neighbour.
  it('matches each wording by exactly its own entry', () => {
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => ASSUME.includes(p))).toEqual([
      ASSUME_ANCHOR,
    ]);
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => CREDENTIALS.includes(p))).toEqual([
      CREDENTIALS_ANCHOR,
    ]);
    expect(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS).toContain(ASSUME_ANCHOR);
    expect(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS).toContain(CREDENTIALS_ANCHOR);
  });

  it('classifies both wordings as IAM propagation and as retryable', () => {
    for (const message of [ASSUME, CREDENTIALS]) {
      expect(isIamPropagationError(message)).toBe(true);
      expect(isRetryableTransientError(ccError(message), message)).toBe(true);
    }
  });

  // The sequence the issue's third run saw: the assume wording, retried, then
  // the credentials wording. Before the second entry that one ended the
  // create ("gave up after 2 IAM-propagation retries over 0.75s"); now the
  // create rides it out on the dense schedule and succeeds.
  it('rides the assume wording, then the credentials wording, to a successful create', async () => {
    const sequence = [ASSUME, ASSUME, CREDENTIALS, CREDENTIALS];
    let calls = 0;
    const sleeps: number[] = [];
    const op = async (): Promise<string> => {
      const next = sequence[calls++];
      if (next !== undefined) throw ccError(next);
      return 'arn:aws:ecs:us-east-1:123456789012:gateway/cdkd';
    };
    await expect(
      withRetry(op, 'Gateway', {
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      })
    ).resolves.toBe('arn:aws:ecs:us-east-1:123456789012:gateway/cdkd');
    expect(calls).toBe(sequence.length + 1);
    // The dense propagation grid, not the generic 1s/2s/4s/8s one.
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(250 + 500 + 1000 + 2000);
  });

  // The credentials wording ALONE, so its cadence is not inherited from an
  // earlier assume rejection: its first delay is the dense 250ms, which only
  // the propagation class gets (the generic schedule starts at 1s).
  it('puts the credentials wording on the dense schedule by itself', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const op = async (): Promise<string> => {
      if (calls++ === 0) throw ccError(CREDENTIALS);
      return 'ok';
    };
    await expect(
      withRetry(op, 'Gateway', {
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      })
    ).resolves.toBe('ok');
    expect(sleeps).toEqual([250]);
  });

  // Near-misses that bound each anchor's LENGTH, as the #3174 block does.
  // Constructed, not messages AWS has been observed to emit. Each premise
  // asserts no OTHER pattern matches, so a terminal verdict is about the
  // anchor under test.
  it.each([
    [
      'shares the assume anchor head, then diverges',
      'CREATE failed for Gateway: Could not assume the infrastructure configuration is valid. (Service: Ecs, Status Code: 400)',
    ],
    [
      'shares the assume anchor tail under another verb',
      'CREATE failed for Gateway: Could not validate the infrastructure role. (Service: Ecs, Status Code: 400)',
    ],
    [
      'shares the credentials anchor tail and trailer under another head',
      'CREATE failed for Gateway: Access denied: the gateway could not refresh the provided access credentials (Service: Ecs, Status Code: 400)',
    ],
  ])('does not retry a rejection that %s', (_label, message) => {
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => message.includes(p))).toEqual([]);
    expect(isIamPropagationError(message)).toBe(false);
    expect(isRetryableTransientError(ccError(message), message)).toBe(false);
  });

  // Bounded: a role that never becomes assumable (a wrong or deleted ARN
  // gives the same assume wording) surfaces after the propagation budget
  // instead of being retried forever.
  it('gives up on a role that never becomes assumable after the propagation budget', async () => {
    let calls = 0;
    const op = async (): Promise<never> => {
      calls++;
      throw ccError(ASSUME);
    };
    await expect(withRetry(op, 'Gateway', { sleep: () => Promise.resolve() })).rejects.toThrow(
      ASSUME_ANCHOR
    );
    expect(calls).toBe(IAM_PROPAGATION_MAX_RETRIES + 1);
  });

  // The negative case the `(Service: Ecs,` anchor exists for: the bare sentence
  // is EC2's `AuthFailure` text, which cdkd's OWN invalid credentials produce
  // through the JS SDK (no Java-SDK trailer). That must keep failing fast
  // rather than burn the propagation budget.
  it("does not retry cdkd's own invalid credentials (the bare AuthFailure sentence)", () => {
    const own = 'AuthFailure: AWS was not able to validate the provided access credentials';
    expect(isIamPropagationError(own)).toBe(false);
    expect(isRetryableTransientError(new Error(own), own)).toBe(false);
  });

  // The same sentence relayed by ANOTHER service's handler stays terminal too:
  // the entry is scoped to ECS's relay, the only one observed racing a role.
  it('does not retry the credentials sentence relayed by a service other than ECS', () => {
    const other =
      'CREATE failed for Instance: AuthFailure: AWS was not able to validate the provided access credentials ' +
      '(Service: Ec2, Status Code: 401, Request ID: 00000000-0000-0000-0000-000000000000)';
    expect(isIamPropagationError(other)).toBe(false);
    expect(isRetryableTransientError(new Error(other), other)).toBe(false);
  });

  // A different 400 from the same gateway handler stays terminal, so the two
  // entries did not widen the classifier for the type generally. Constructed
  // from the gateway API's own documented refusal ("Only HTTPS on port 443 is
  // currently supported", seen while authoring the #5634 fixture).
  it('leaves an unrelated rejection from the same handler terminal', () => {
    const unrelated =
      'CREATE failed for Gateway: InvalidParameterException: Only HTTPS on port 443 is currently supported. ' +
      '(Service: Ecs, Status Code: 400, Request ID: 00000000-0000-0000-0000-000000000000)';
    expect(isIamPropagationError(unrelated)).toBe(false);
    expect(isRetryableTransientError(ccError(unrelated), unrelated)).toBe(false);
  });
});

describe('RETRYABLE_ERROR_MESSAGE_PATTERNS composition', () => {
  it('is the union of the IAM-propagation subset and the rest, with no duplicates', () => {
    const all = RETRYABLE_ERROR_MESSAGE_PATTERNS;
    expect(new Set(all).size).toBe(all.length);
    for (const p of IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS) {
      expect(all).toContain(p);
    }
    // The subset is a strict subset — the non-propagation half is non-empty.
    expect(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS.length).toBeLessThan(all.length);
  });

  it('every IAM-propagation pattern is retryable through the shared classifier', () => {
    for (const p of IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS) {
      const message = `AWS says: ${p} (details)`;
      expect(isRetryableTransientError(new Error(message), message)).toBe(true);
      expect(isIamPropagationError(message)).toBe(true);
    }
  });
});

describe('Redshift post-snapshot busy state (#1353)', () => {
  it('classifies "There is an operation running on the Cluster" as retryable', () => {
    const msg =
      'DELETE failed for Warehouse: There is an operation running on the Cluster. Please try ' +
      'to delete it at a later time. (Service: Redshift, Status Code: 400)';
    expect(isRetryableTransientError(new Error(msg), msg)).toBe(true);
  });

  it('does not classify an unrelated Redshift 400 as retryable', () => {
    const msg =
      'CREATE failed for Warehouse: The parameter ClusterIdentifier is not a valid identifier.';
    expect(isRetryableTransientError(new Error(msg), msg)).toBe(false);
  });
});

describe('Route 53 AcceleratedRecovery mutation lock (#1467)', () => {
  it('classifies "is marked disabled for mutation" as retryable', () => {
    const msg =
      'Failed to delete record set CidrRecord: HostedZone Z08017982576KEDFB5RGZ is marked disabled for mutation';
    expect(isRetryableTransientError(new Error(msg), msg)).toBe(true);
  });

  it('keeps the pattern out of the dense IAM-propagation cadence', () => {
    expect(isIamPropagationError('HostedZone Z1 is marked disabled for mutation')).toBe(false);
  });
});

describe('API Gateway v2 per-API mutation contention (#1607)', () => {
  // Verbatim from two consecutive live runs (2026-08-11, us-east-1) of the
  // apigatewayv2-update-removal fixture: the failure moved between resources
  // across runs, which is the signature of contention rather than a bad
  // request. API Gateway v2 serializes mutations per API while cdkd deploys
  // siblings of one ApiId in parallel by design.
  const routeMsg =
    'Failed to create API Gateway V2 Route WsDefaultRoute: Unable to complete operation due to concurrent modification. Please try again later.';
  const stageMsg =
    'Failed to create API Gateway V2 Stage Stage: Unable to complete operation due to concurrent modification. Please try again later.';

  it.each([routeMsg, stageMsg])('classifies the concurrent-modification 400 as retryable', (m) => {
    expect(isRetryableTransientError(new Error(m), m)).toBe(true);
  });

  it('keeps the pattern out of the dense IAM-propagation cadence', () => {
    // This is load-shaped contention: the service is asking for backoff, so
    // the dense sub-second grid would make it worse.
    expect(isIamPropagationError(routeMsg)).toBe(false);
  });

  it('does not classify an unrelated API Gateway 400 as retryable', () => {
    const msg = 'Failed to create API Gateway V2 Route R: Invalid route key specified';
    expect(isRetryableTransientError(new Error(msg), msg)).toBe(false);
  });
});

describe('API Gateway (REST) per-API deployment contention (#7793)', () => {
  // Verbatim from a measured CreateDeployment refusal (us-east-1, three
  // concurrent creates on one REST API), as the provider's wrap carries it.
  const aws =
    'Another Deployment is in progress for rest api with id s0nvqfav71 . Please try again later.';
  const wrapped = `Failed to create API Gateway Deployment CanaryDeployment: ConflictException: ${aws}`;

  it.each([aws, wrapped])('classifies the deployment-in-progress 409 as retryable', (m) => {
    expect(isRetryableTransientError(new Error(m), m)).toBe(true);
  });

  it('keeps the pattern out of the dense IAM-propagation cadence', () => {
    expect(isIamPropagationError(wrapped)).toBe(false);
  });

  it('leaves the "already exists" ConflictException non-retryable', () => {
    const exists = Object.assign(new Error('Method already exists for this resource'), {
      name: 'ConflictException',
    });
    expect(isRetryableTransientError(exists, exists.message)).toBe(false);
    const statusCode = Object.assign(new Error('Response already exists for this resource'), {
      name: 'ConflictException',
    });
    expect(isRetryableTransientError(statusCode, statusCode.message)).toBe(false);
  });
});

describe('EventBridge (eventsv2) per-bus Subscriber contention (#6944)', () => {
  // The inner `CREATE failed ...` message cut from the first live failure's
  // log line (2026-11-24, ap-northeast-1, cdkd 0.368.1): one of three
  // AWS::EventsV2::Subscriber siblings of one event bus, created in parallel
  // through Cloud Control. Six siblings then failed the same way on 4 of 4
  // deploys, on a different subset each time.
  const createMsg =
    'CREATE failed for Subfilter: This resource was modified concurrently. Please retry your request. ' +
    '(Service: EventBridgeV2, Status Code: 409, Request ID: bf0a41b3-effc-4cc5-aa28-6aae3aa99c29) (SDK Attempt Count: 1)';

  it('classifies the concurrent-modification 409 as retryable', () => {
    expect(isRetryableTransientError(new Error(createMsg), createMsg)).toBe(true);
  });

  // These cases model a Cloud Control handler failure without structured SDK
  // error information (error name, HTTP status) and verify that the message
  // is sufficient for the handler codes below. The code Cloud Control
  // reported live was not captured.
  it.each([undefined, 'ResourceConflict', 'GeneralServiceException', 'AlreadyExists'])(
    'retries it as a Cloud Control handler failure (ccErrorCode %s)',
    (code) => {
      const error = new CloudControlOperationFailedError(
        createMsg,
        'AWS::EventsV2::Subscriber',
        'Subfilter',
        undefined,
        code,
        'CREATE'
      );
      expect(isRetryableTransientError(error, error.message)).toBe(true);
    }
  );

  it('retries it when an outer wrapper keeps the sentence in its own message', () => {
    const cause = new CloudControlOperationFailedError(
      createMsg,
      'AWS::EventsV2::Subscriber',
      'Subfilter',
      undefined,
      undefined,
      'CREATE'
    );
    const wrapped = new Error(`Failed to create resource Subfilter: ${createMsg}`, { cause });
    expect(isRetryableTransientError(wrapped, wrapped.message)).toBe(true);
  });

  it('matches by exactly its own entry', () => {
    // No broader pattern already covers the sentence, so removing the entry
    // is what stops the retry.
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => createMsg.includes(p))).toEqual([
      'This resource was modified concurrently',
    ]);
  });

  it('keeps the pattern out of the dense IAM-propagation cadence', () => {
    // Load-shaped contention: the service is asking for backoff.
    expect(isIamPropagationError(createMsg)).toBe(false);
  });

  it('does not classify an unrelated EventBridge 409 as retryable', () => {
    // Verbatim from the same session: deleting a bus that still has a
    // Subscriber. A dependency refusal (the Subscriber has to be deleted or
    // revoked first), not contention between parallel calls.
    const msg =
      'DELETE failed for Bus: The event bus cannot be deleted because it has one or more subscribers that are ' +
      'not revoked. Delete or revoke them and retry. (Service: EventBridgeV2, Status Code: 409, ' +
      'Request ID: e6a5766e-01d3-4a56-a6af-8f1131254d9e) (SDK Attempt Count: 1)';
    expect(isRetryableTransientError(new Error(msg), msg)).toBe(false);
  });
});

/**
 * Issue #1778: a cdkd-authored refusal is terminal by DECLARATION, so no
 * wording — in the message, in an interpolated logical id, in a
 * provider-supplied reason — can turn it back into a retry. This is the fence
 * for a SHARED classifier, so the boundary cases (chain depth, cycles,
 * non-enumerability, unmarked inputs) are pinned here rather than only at the
 * one call site that marks today.
 */
describe('markNonRetryable / isMarkedNonRetryable (issue #1778)', () => {
  it('marks an error terminal even when its message carries a retryable pattern', () => {
    const msg = 'Cannot replace MyDependencyViolationSub: refusing';
    // Control: the same message is retryable when NOT marked.
    expect(isRetryableTransientError(new Error(msg), msg)).toBe(true);
    expect(isRetryableTransientError(markNonRetryable(new Error(msg)), msg)).toBe(false);
  });

  it('beats the throttle signal, which is checked after it', () => {
    const err = Object.assign(new Error('Throttled'), { $metadata: { httpStatusCode: 429 } });
    expect(isRetryableTransientError(err, 'Throttled')).toBe(true);
    expect(isRetryableTransientError(markNonRetryable(err), 'Throttled')).toBe(false);
  });

  it('returns the SAME error instance so it can be thrown inline', () => {
    const err = new Error('boom');
    expect(markNonRetryable(err)).toBe(err);
  });

  it('finds the marker through a wrapped cause chain', () => {
    const inner = markNonRetryable(new Error('refusal'));
    const wrapped = new Error('outer', { cause: new Error('mid', { cause: inner }) });
    expect(isMarkedNonRetryable(wrapped)).toBe(true);
  });

  it('stops at the depth-5 bound rather than walking an unbounded chain', () => {
    // Depth 5 (index 0..4) is reachable; the 6th link is not.
    const atDepth = (depth: number): Error => {
      let err = markNonRetryable(new Error('refusal'));
      for (let i = 0; i < depth; i++) err = new Error(`wrap${i}`, { cause: err });
      return err;
    };
    expect(isMarkedNonRetryable(atDepth(4))).toBe(true);
    expect(isMarkedNonRetryable(atDepth(5))).toBe(false);
  });

  it('terminates on a cyclic cause chain instead of hanging', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    (a as { cause?: unknown }).cause = b;
    expect(isMarkedNonRetryable(a)).toBe(false);
  });

  it('leaves unmarked inputs — including non-errors — unchanged', () => {
    expect(isMarkedNonRetryable(new Error('plain'))).toBe(false);
    expect(isMarkedNonRetryable(undefined)).toBe(false);
    expect(isMarkedNonRetryable(null)).toBe(false);
    expect(isMarkedNonRetryable('a string')).toBe(false);
    expect(isMarkedNonRetryable({ message: 'bare object' })).toBe(false);
  });

  it('is invisible to enumeration, serialization and structural equality', () => {
    const marked = markNonRetryable(new Error('refusal'));
    expect(Object.keys(marked)).toEqual(Object.keys(new Error('refusal')));
    expect(JSON.stringify(marked)).toBe(JSON.stringify(new Error('refusal')));
    expect(marked).toEqual(new Error('refusal'));
    expect(Object.getOwnPropertyNames(marked)).not.toContain('cdkd.nonRetryable');
  });

  it('does not mark a frozen error, and does not throw trying', () => {
    // Callers use `throw markNonRetryable(...)` inline, so a TypeError here
    // would REPLACE the refusal with an unrelated crash.
    const frozen = Object.freeze(new Error('frozen refusal'));
    expect(() => markNonRetryable(frozen)).not.toThrow();
    expect(isMarkedNonRetryable(frozen)).toBe(false);
  });

  it('does not leak through the prototype chain to sibling instances', () => {
    class Refusal extends Error {}
    markNonRetryable(new Refusal('one'));
    expect(isMarkedNonRetryable(new Refusal('two'))).toBe(false);
  });
});

describe('ResourceUpdateNotSupportedError is terminal by construction (issue #1838)', () => {
  // The defect: the message interpolates the LOGICAL ID, and the classifiers
  // match by SUBSTRING, so an ordinary composite CDK id containing
  // `DependencyViolation` (then the only whitespace-free entry in
  // RETRYABLE_ERROR_MESSAGE_PATTERNS; the name-cooldown error CODES joined it
  // under issue #2116) made a deterministic refusal look
  // transient and burned the full ~47s generic schedule before the
  // `--replace` DELETE+CREATE fallback the error exists to trigger.
  const LOGICAL_ID = 'MyDependencyViolationSub';

  const build = (): ResourceUpdateNotSupportedError =>
    new ResourceUpdateNotSupportedError('AWS::Lambda::LayerVersion', LOGICAL_ID);

  it('puts the retryable pattern in the message — the premise the rest of this block rests on', () => {
    // Without this, every assertion below could pass vacuously against a
    // message that never carried a pattern in the first place.
    expect(build().message).toContain('DependencyViolation');
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS).toContain('DependencyViolation');
  });

  it('is NOT classified retryable even though its message carries the pattern', () => {
    const err = build();
    expect(isMarkedNonRetryable(err)).toBe(true);
    expect(isRetryableTransientError(err, err.message)).toBe(false);
  });

  it('CONTROL: an UNMARKED error with the SAME message IS still retryable', () => {
    // Pins the MARKER, not the wording — if the fix ever regressed to
    // scrubbing the logical id out of the message instead, this control
    // would still pass while the test above failed.
    const sameMessage = build().message;
    expect(isRetryableTransientError(new Error(sameMessage), sameMessage)).toBe(true);
  });

  it('marks EVERY construction, across all four constructor arg shapes', () => {
    // Marking lives in the constructor precisely so no provider throw site
    // has to remember; a per-site marker would leave whichever shape a
    // provider happens to use unmarked.
    const cause = new Error('underlying');
    expect(
      [
        new ResourceUpdateNotSupportedError('AWS::EFS::FileSystem', LOGICAL_ID),
        new ResourceUpdateNotSupportedError('AWS::EFS::FileSystem', LOGICAL_ID, 'delete + re-add'),
        new ResourceUpdateNotSupportedError(
          'AWS::EFS::FileSystem',
          LOGICAL_ID,
          'delete + re-add',
          cause
        ),
        new ResourceUpdateNotSupportedError('AWS::EFS::FileSystem', LOGICAL_ID, undefined, cause),
      ].map(isMarkedNonRetryable)
    ).toEqual([true, true, true, true]);
  });

  it('stays terminal after the deploy engine wraps it', () => {
    // `deploy-engine.ts` / `drift.ts` can re-raise the refusal inside an
    // outer error; the marker walk follows `.cause`, so the wrap must not
    // resurrect the backoff. `ProvisioningError` is what actually wraps in
    // the tree, so use it rather than a bare Error.
    const wrapped = new ProvisioningError(
      `Failed to update ${LOGICAL_ID}`,
      'AWS::Lambda::LayerVersion',
      LOGICAL_ID,
      undefined,
      build()
    );
    expect(isRetryableTransientError(wrapped, wrapped.message)).toBe(false);
  });

  it('beats a co-occurring throttle signal', () => {
    const err = Object.assign(build(), { $metadata: { httpStatusCode: 429 } });
    expect(isRetryableTransientError(err, err.message)).toBe(false);
  });

  it('keeps class identity and payload intact for the --replace fallback', () => {
    // The deploy engine selects the DELETE+CREATE fallback by `instanceof`,
    // and `handleError` reads `exitCode`; marking must not disturb either.
    const err = new ResourceUpdateNotSupportedError('AWS::Lambda::LayerVersion', LOGICAL_ID, 'hint');
    expect(err).toBeInstanceOf(ResourceUpdateNotSupportedError);
    expect(err).toBeInstanceOf(CdkdError);
    expect(err.name).toBe('ResourceUpdateNotSupportedError');
    expect(err.code).toBe('RESOURCE_UPDATE_NOT_SUPPORTED');
    expect(err.exitCode).toBe(2);
    expect(err.resourceType).toBe('AWS::Lambda::LayerVersion');
    expect(err.logicalId).toBe(LOGICAL_ID);
    expect(err.suggestion).toBe('hint');
  });

  it('does not mark sibling refusal classes that the audit left unmarked', () => {
    // Each is a deliberate refusal too, but none is thrown from inside a
    // retried closure (see the PR body for the per-class reasoning), and
    // `ProvisioningError` in particular MUST stay unmarked — it is the
    // generic wrapper for relayed AWS failures, so marking it would make
    // every transient AWS error terminal.
    expect(
      [
        new ProvisioningError('relayed', 'AWS::S3::Bucket', LOGICAL_ID),
        new PartialFailureError('aggregate'),
        new StackTerminationProtectionError(LOGICAL_ID),
        new IntrinsicResolutionRefusalError('refusal'),
      ].map(isMarkedNonRetryable)
    ).toEqual([false, false, false, false]);
  });
});

/**
 * Issue #2302: `retryClassificationText` reads the `.cause` chain so a wrapper
 * that WITHHELD AWS's wording can still be classified on it.
 */
describe('retryClassificationText (issue #2302)', () => {
  /** A chain `depth` links deep, with the retryable text only at the BOTTOM. */
  function chain(depth: number, opts: { stampAt?: number; markAt?: number } = {}): Error {
    let current: Error = Object.assign(
      new Error('A conflicting conditional operation is currently in progress against this resource.'),
      { name: 'OperationAborted', $metadata: { httpStatusCode: 409 } }
    );
    for (let i = depth - 1; i >= 0; i--) {
      let wrap: Error = Object.assign(new Error(`wrapper level ${i}`), { cause: current });
      if (opts.stampAt === i) wrap = markRedactedCause(wrap);
      if (opts.markAt === i) wrap = markNonRetryable(wrap);
      current = wrap;
    }
    return current;
  }

  it('is a NO-OP without the stamp, and reads the chain with it', () => {
    // The opt-in gate, stated as the two halves of one comparison. An
    // unconditional join would make the first of these equal the second.
    const plain = chain(1);
    expect(retryClassificationText(plain)).toBe(plain.message);

    const stamped = chain(1, { stampAt: 0 });
    expect(retryClassificationText(stamped)).toContain('conflicting conditional operation');
  });

  it('reads no FURTHER than isMarkedNonRetryable can see', () => {
    // The two walks must agree, or there is a band where a refusal is legible
    // but its marker is not -- which is what a depth of 10 here against the
    // marker's 5 created. Probed as a PAIR at the same depth rather than
    // asserting the constant, so the fence survives the number changing.
    for (const depth of [4, 5, 6, 8]) {
      const deep = chain(depth, { stampAt: 0, markAt: depth - 1 });
      const sawText = retryClassificationText(deep).includes('conflicting conditional operation');
      const sawMarker = isMarkedNonRetryable(deep);
      expect(
        sawText && !sawMarker,
        `at depth ${depth} the classifier read the bottom link's text but could not see a marker on it`
      ).toBe(false);
    }
  });

  it('a marked refusal is NOT resurrected by the widened text', () => {
    const marked = chain(1, { stampAt: 0, markAt: 0 });
    expect(retryClassificationText(marked)).toContain('conflicting conditional operation');
    expect(isRetryableTransientError(marked, retryClassificationText(marked))).toBe(false);
  });

  it('keeps walking past a NON-Error link instead of dead-ending on it', () => {
    // `new Error(m, { cause: 'a string' })` is legal, and a link gated on
    // `depth === 0` both dropped that text AND stopped the walk one link early,
    // hiding everything below it.
    const bottom = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    const top = Object.assign(new Error('outer'), {
      cause: Object.assign(new Error('inner'), { cause: bottom }),
    });

    const text = retryClassificationText(markRedactedCause(top));
    expect(text).toContain('outer');
    expect(text).toContain('inner');
    expect(text).toContain('Rate exceeded');

    const withStringLink = markRedactedCause(
      Object.assign(new Error('outer2'), { cause: 'a bare string cause' })
    );
    expect(retryClassificationText(withStringLink)).toContain('a bare string cause');
  });

  it('does not out-throw the failure it is describing on an unstringifiable link', () => {
    // `Object.create(null)` has no `Symbol.toPrimitive`, no `toString` and no
    // `valueOf`, so `String()` on it raises `TypeError: Cannot convert object
    // to primitive value`. BOTH callers run this inside a catch block, so an
    // exception here would replace the real failure with an unrelated TypeError
    // and lose the error the caller was about to classify and rethrow.
    const unstringifiable = Object.create(null) as object;
    expect(() => String(unstringifiable)).toThrow(TypeError); // the premise

    const top = markRedactedCause(
      Object.assign(new Error('outer'), { cause: unstringifiable })
    );

    expect(() => retryClassificationText(top)).not.toThrow();
    expect(retryClassificationText(top)).toBe('outer');
  });

  it('keeps walking PAST an unstringifiable link', () => {
    // The link contributes no text, but it must not swallow what is below it --
    // a `catch` that also `break`s would hide the retryable signal underneath.
    const unstringifiable = Object.create(null) as { cause?: unknown };
    unstringifiable.cause = Object.assign(new Error('Rate exceeded'), {
      name: 'ThrottlingException',
    });
    const top = markRedactedCause(
      Object.assign(new Error('outer'), { cause: unstringifiable })
    );

    expect(retryClassificationText(top)).toContain('Rate exceeded');
  });

  it('tolerates a self-referencing cause', () => {
    const loop = markRedactedCause(new Error('loops'));
    Object.assign(loop, { cause: loop });
    expect(retryClassificationText(loop)).toBe('loops');
  });
});

describe('isUpdateUnsupportedError (issue #2520)', () => {
  // Production's byte shape: `ccUnsupportedActionError` / `handleErrorWrapper`
  // in `tests/unit/_cc-unsupported-action.ts`. The AWS wording the predicate
  // no longer reads (issue #3810):
  const PHRASE = 'does not support UPDATE';

  it('matches the wrapped synchronous rejection through the cause chain', () => {
    const err = handleErrorWrapper(
      'AWS::DocDB::DBCluster',
      'MyCluster',
      ccUnsupportedActionError('AWS::DocDB::DBCluster')
    );
    expect(isUpdateUnsupportedError(err, 'MyCluster')).toBe(true);
  });

  it('matches on the NAME alone, with the prose removed', () => {
    // The half that makes the structured read load-bearing rather than
    // decorative: if AWS rewords "does not support UPDATE action", only the
    // name survives — and nothing else in this shape carries the signal.
    const raw = new Error('Resource type AWS::DocDB::DBCluster cannot be modified');
    raw.name = 'UnsupportedActionException';
    const err = handleErrorWrapper('AWS::DocDB::DBCluster', 'MyCluster', raw);
    expect(err.message).not.toContain(PHRASE);
    expect(isUpdateUnsupportedError(err, 'MyCluster')).toBe(true);
  });

  it('matches the ASYNC progress-event failure by its ccErrorCode', () => {
    // Built from the real class, not a duck-typed literal, so a rename of the
    // field reds this instead of passing on a stale spelling. No async
    // occurrence has been measured — `UnsupportedActionException` is raised
    // synchronously by `UpdateResource` today — so this arm exists to keep the
    // async shape from falling through to prose.
    const err = new CloudControlOperationFailedError(
      'UPDATE failed for MyCluster: unsupported',
      'AWS::DocDB::DBCluster',
      'MyCluster',
      'pid-1',
      'UnsupportedActionException',
      'UPDATE'
    );
    expect(isUpdateUnsupportedError(err, 'MyCluster')).toBe(true);
  });

  it('does NOT accept AWS prose flat at the top level, nor from a thrown string (issue #3810)', () => {
    // The pre-#2520 reach, dropped: a message can quote template-chosen text,
    // and both real shapes carry a structured field.
    expect(
      isUpdateUnsupportedError(
        new Error('Resource type AWS::DynamoDB::Table does not support UPDATE action'),
        'MyTable'
      )
    ).toBe(false);
    expect(
      isUpdateUnsupportedError(
        'Resource type AWS::DynamoDB::Table does not support UPDATE action',
        'MyTable'
      )
    ).toBe(false);
  });

  it('does NOT match a cdkd refusal quoting a template value that carries the phrase (issue #3810)', () => {
    // AppSync's `toDeltaSyncTtl` shape: an untyped `ProvisioningError` naming
    // THIS resource, so the anchor passes it; only the absent prose read keeps
    // it from replacing the data source without `--replace`.
    const err = new ProvisioningError(
      'AWS::AppSync::DataSource DynamoDBConfig.DeltaSyncConfig.DeltaSyncTableTTL must be a ' +
        'number of minutes (CFn types it as a string), got "does not support UPDATE" — cdkd ' +
        'refuses to drop it silently',
      'AWS::AppSync::DataSource',
      'MyDs'
    );
    expect(err.message).toContain(PHRASE);
    expect(isUpdateUnsupportedError(err, 'MyDs')).toBe(false);
  });

  it('does NOT match a typed ResourceUpdateNotSupportedError whose message quotes the prose (issue #3757)', () => {
    // The typed refusal is the `--replace` opt-in trigger; its suggestion
    // interpolates template-chosen names, which can carry the phrase.
    const err = new ResourceUpdateNotSupportedError(
      'AWS::Glue::Table',
      'MyTable',
      `renaming 'x' to 'does not support UPDATE' needs --replace`
    );
    expect(err.message).toContain(PHRASE);
    expect(isUpdateUnsupportedError(err, 'MyTable')).toBe(false);
  });

  it('does NOT match a typed ResourceUpdateNotSupportedError wrapping a named UnsupportedActionException', () => {
    // The #3757 guard is a live fence: the constructor accepts a `cause`, and
    // without the guard the name at depth 1 would classify it.
    const err = new ResourceUpdateNotSupportedError(
      'AWS::Glue::Table',
      'MyTable',
      undefined,
      ccUnsupportedActionError('AWS::Glue::Table')
    );
    expect(isUpdateUnsupportedError(err, 'MyTable')).toBe(false);
  });

  it('does NOT match the exception name quoted in a message (the unreachable half #2520 removed)', () => {
    // The predicate this replaced accepted
    // `msg.includes('UnsupportedActionException')`. Nothing cdkd produces puts
    // the name in a message — `handleError` interpolates `err.message` only —
    // so the half accepted a shape that could only arrive from an unrelated
    // provider quoting the word. Now it takes a real `name`, not a mention.
    const err = new Error('Error: UnsupportedActionException: update not available');
    expect(isUpdateUnsupportedError(err, 'MyTable')).toBe(false);
  });

  it('does NOT match TypeNotFoundException, which shares the wrapper sentence', () => {
    const raw = new Error('Resource type AWS::Nope::Nope was not found');
    raw.name = 'TypeNotFoundException';
    const err = handleErrorWrapper('AWS::Nope::Nope', 'MyThing', raw);
    expect(isUpdateUnsupportedError(err, 'MyThing')).toBe(false);
  });

  it('requires ccOperation UPDATE, not the code alone', () => {
    // The async arm is unmeasured by its own admission, which is exactly why
    // it must be narrow: `CloudControlOperationFailedError` carries the
    // operation, and a CREATE or DELETE sub-operation reporting the same code
    // says nothing about whether the type has an UPDATE handler. Reading the
    // code alone would let such a failure trigger a DELETE + CREATE.
    const forUpdate = new CloudControlOperationFailedError(
      'UPDATE failed for MyCluster: unsupported',
      'AWS::DocDB::DBCluster',
      'MyCluster',
      'pid-1',
      'UnsupportedActionException',
      'UPDATE'
    );
    const forCreate = new CloudControlOperationFailedError(
      'CREATE failed for MyCluster: unsupported',
      'AWS::DocDB::DBCluster',
      'MyCluster',
      'pid-1',
      'UnsupportedActionException',
      'CREATE'
    );
    expect(isUpdateUnsupportedError(forUpdate, 'MyCluster')).toBe(true);
    expect(isUpdateUnsupportedError(forCreate, 'MyCluster')).toBe(false);
  });

  it('applies the resource anchor at the TOP level, not only down the chain', () => {
    // A top-level wrapper that NAMES another resource is refused before its
    // cause's name is read.
    const foreign = handleErrorWrapper(
      'AWS::DynamoDB::Table',
      'SomeOtherResource',
      ccUnsupportedActionError('AWS::DynamoDB::Table')
    );
    expect(isUpdateUnsupportedError(foreign, 'MyNestedStack')).toBe(false);
    // ...and the same object still classifies for the resource it names, so
    // the anchor is not simply refusing everything.
    expect(isUpdateUnsupportedError(foreign, 'SomeOtherResource')).toBe(true);
  });

  it('reads no prose down the chain either — a cause that quotes it does not qualify', () => {
    // Neither link carries a `logicalId`, so the anchor cannot be what
    // produces the `false`.
    const causeQuotesIt = Object.assign(new Error('the replacement could not be applied'), {
      cause: new Error('Resource type AWS::DynamoDB::Table does not support UPDATE action'),
    });
    expect(isUpdateUnsupportedError(causeQuotesIt, 'MyTable')).toBe(false);
  });

  it('does NOT match the Cloud Control handler code NotUpdatable', () => {
    // "This patch is not applicable" — a create-only property or an invalid
    // document — which cdkd already routes through property-driven
    // replacement. Accepting it would turn ordinary update rejections into
    // DELETE + CREATE.
    const err = new CloudControlOperationFailedError(
      'UPDATE failed for MyTable: property is create-only',
      'AWS::DynamoDB::Table',
      'MyTable',
      'pid-1',
      'NotUpdatable',
      'UPDATE'
    );
    expect(isUpdateUnsupportedError(err, 'MyTable')).toBe(false);
  });

  it('does NOT match a plain failure with neither signal', () => {
    expect(isUpdateUnsupportedError(new Error('Throttling: Rate exceeded'), 'MyTable')).toBe(false);
    expect(isUpdateUnsupportedError(undefined, 'MyTable')).toBe(false);
  });

  describe('the resource anchor (a nested stack must not be replaced for its child)', () => {
    // `NestedStackProvider.update` runs an entire child deploy inside the
    // PARENT's `provider.update()` call, so a child resource's Cloud Control
    // rejection reaches the parent's update catch several cause links down.
    // Reading it there would DELETE + CREATE the whole child stack. The
    // pre-#2520 message read was immune by accident (the child engine's
    // wrapper is `Failed to update resource <child>`, quoting no AWS text);
    // the `logicalId` anchor makes that deliberate.
    function nestedChainFromChild(childLogicalId: string): Error {
      const inner = handleErrorWrapper(
        'AWS::DynamoDB::Table',
        childLogicalId,
        ccUnsupportedActionError('AWS::DynamoDB::Table')
      );
      // What the child engine's `provisionResource` throws: a wrapper naming
      // the CHILD, whose message quotes no AWS text.
      return new ProvisioningError(
        `Failed to update resource ${childLogicalId}`,
        'AWS::DynamoDB::Table',
        childLogicalId,
        'child-pid',
        inner
      );
    }

    it('refuses the match when the chain names a DIFFERENT resource', () => {
      const err = nestedChainFromChild('ChildTable');
      expect(err.message).not.toContain(PHRASE);
      expect(isUpdateUnsupportedError(err, 'MyNestedStack')).toBe(false);
    });

    it('and the SAME chain still matches for the resource it actually names', () => {
      // The other polarity: the anchor must not be a blanket "any wrapper
      // stops the walk", or the ordinary two-link production shape would stop
      // matching too and every CC-unsupported update would start failing the
      // deploy instead of replacing.
      const err = nestedChainFromChild('ChildTable');
      expect(isUpdateUnsupportedError(err, 'ChildTable')).toBe(true);
    });
  });

  it('stops at the bounded depth rather than walking forever', () => {
    const raw = ccUnsupportedActionError('AWS::DocDB::DBCluster');
    // Deeper than MAX_CAUSE_CHAIN_DEPTH (5), and every wrapper is anonymous —
    // no `logicalId` — so only the depth bound can stop the walk.
    let chain: Error = raw;
    for (let i = 0; i < 8; i++) {
      chain = Object.assign(new Error(`wrap ${i}`), { cause: chain });
    }
    expect(isUpdateUnsupportedError(chain, 'MyCluster')).toBe(false);
    // ...and the same shape one link inside the bound DOES match, so the
    // assertion above is about the bound and not about the walk being broken.
    let shallow: Error = raw;
    for (let i = 0; i < 3; i++) {
      shallow = Object.assign(new Error(`wrap ${i}`), { cause: shallow });
    }
    expect(isUpdateUnsupportedError(shallow, 'MyCluster')).toBe(true);
  });

  it('tolerates a self-referencing cause', () => {
    const loop = new Error('loops');
    Object.assign(loop, { cause: loop });
    expect(isUpdateUnsupportedError(loop, 'MyTable')).toBe(false);
  });
});

describe('retryClassificationText survives a value String() cannot convert', () => {
  // This is the FIRST thing the destroy retry loop does with a caught value,
  // upstream of every handler that would RECORD the failure -- so a `String()`
  // that throws here replaced the AWS failure with a `TypeError` before
  // anything could say what happened. Measured in review on go-to-k/cdkd#3362:
  // that is what made the recorder's own guard insufficient on its own.
  //
  // The existing hostile-value coverage in this file goes through a `cause`
  // LINK behind `markRedactedCause`, so reverting the top-level read to the
  // bare ternary reds nothing there. This case drives the top level.
  it('classifies a hostile top-level value instead of throwing', () => {
    for (const hostile of [
      Object.create(null) as object,
      { toString: null },
      {
        toString() {
          throw new Error('hostile toString');
        },
      },
    ]) {
      expect(() => String(hostile)).toThrow();
      expect(() => retryClassificationText(hostile)).not.toThrow();
      expect(retryClassificationText(hostile)).toBe('a value that could not be converted to text');
    }
  });

  it('still returns AWS text verbatim, so the substring classifiers are unchanged', () => {
    // The guard must not alter the population it guards: these are the reads
    // `isRetryableTransientError` and the call site's `.includes(...)` match on.
    expect(retryClassificationText(new Error('Rate exceeded'))).toBe('Rate exceeded');
    // An `Error`, not a raw string: the load-bearing shape at the destroy call
    // site is a thrown `Error` whose MESSAGE carries the needle, and a raw
    // string exercises the non-`Error` branch instead.
    expect(
      retryClassificationText(new Error('Service returned 429 Too Many Requests'))
    ).toContain('Too Many Requests');
    expect(retryClassificationText(new Error(''))).toBe('');
  });
});

describe('wrapMaskedAwsError (issue #4244)', () => {
  const PENDING = 'The function is currently in the following state: Pending';
  const maskPending = (text: string): string => text.replaceAll('Pending', '***');
  const wrap =
    (cause: unknown) =>
    (text: string): Error =>
      new Error(`Failed to create X: ${text}`, { cause });

  it('builds from the MASKED text and stamps the wrap when the mask changed it', () => {
    const cause = new Error(PENDING);
    const wrapped = wrapMaskedAwsError(maskPending, cause, wrap(cause));
    expect(wrapped.message).toBe(
      'Failed to create X: The function is currently in the following state: ***'
    );
    expect(hasRedactedCause(wrapped)).toBe(true);
    expect(isRetryableTransientError(wrapped, retryClassificationText(wrapped))).toBe(true);
  });

  it('leaves the wrap unstamped when the mask changed nothing', () => {
    const cause = new Error('Bad request parameter');
    const wrapped = wrapMaskedAwsError(maskPending, cause, wrap(cause));
    expect(wrapped.message).toBe('Failed to create X: Bad request parameter');
    expect(hasRedactedCause(wrapped)).toBe(false);
  });

  it('reads a non-Error value as String() would', () => {
    const wrapped = wrapMaskedAwsError(maskPending, 'state: Pending', wrap(undefined));
    expect(wrapped.message).toBe('Failed to create X: state: ***');
    expect(hasRedactedCause(wrapped)).toBe(true);
  });
});

describe('Lambda update-in-progress ResourceConflictException (#6401)', () => {
  // Lambda's wording, byte-identical from AWS Emulator, for an update sent
  // while the function's previous update is still `LastUpdateStatus: InProgress`.
  const IN_PROGRESS =
    'The operation cannot be performed at this time. An update is in progress for resource: arn:aws:lambda:us-east-1:123456789012:function:MyStack-Fn';

  // The Lambda provider's `wrapMaskedError` shape when AWS's wording is
  // withheld: only the error name reaches the message, and the stamp tells the
  // classifier to read the cause chain (what the live `drift --revert` hit).
  const wrapped = (awsMessage: string): ProvisioningError =>
    markRedactedCause(
      new ProvisioningError(
        'Failed to update Lambda function Fn: ResourceConflictException',
        'AWS::Lambda::Function',
        'Fn',
        'MyStack-Fn',
        awsSdkError(awsMessage)
      )
    );

  it('classifies the bare AWS message as retryable', () => {
    expect(isRetryableTransientError(awsSdkError(IN_PROGRESS), IN_PROGRESS)).toBe(true);
  });

  it('retries the provider-wrapped error and succeeds once the update settles', async () => {
    let calls = 0;
    const op = async (): Promise<string> => {
      calls++;
      if (calls === 1) throw wrapped(IN_PROGRESS);
      return 'ok';
    };
    await expect(withRetry(op, 'Fn', { sleep: () => Promise.resolve() })).resolves.toBe('ok');
    expect(calls).toBe(2);
  });

  it('keeps a ResourceConflictException name collision non-retryable', async () => {
    let calls = 0;
    const op = async (): Promise<never> => {
      calls++;
      throw wrapped('Function already exist: MyStack-Fn');
    };
    await expect(withRetry(op, 'Fn', { sleep: () => Promise.resolve() })).rejects.toThrow(
      'Failed to update Lambda function Fn'
    );
    expect(calls).toBe(1);
  });
});

describe('Firehose second IAM-propagation wording (#7918)', () => {
  const full =
    'The security token included in the request is invalid. Ensure that the provided IAM role associated with firehose is not deleted.';

  it('classifies the full message as IAM propagation', () => {
    expect(isIamPropagationError(full)).toBe(true);
  });

  it('does not classify the bare security-token message (a real credential problem) as propagation', () => {
    const bare = 'The security token included in the request is invalid.';
    expect(isIamPropagationError(bare)).toBe(false);
    expect(isRetryableTransientError(new Error(bare), bare)).toBe(false);
  });

  it('keeps retrying four "unable to assume role" errors followed by this message', async () => {
    const first =
      'Firehose is unable to assume role arn:aws:iam::111122223333:role/R. Please check the role provided.';
    const op = vi.fn();
    for (let i = 0; i < 4; i++) op.mockRejectedValueOnce(new Error(first));
    op.mockRejectedValueOnce(new Error(full)).mockResolvedValue('created');
    await expect(withRetry(op, 'Stream', { sleep: () => Promise.resolve() })).resolves.toBe(
      'created'
    );
    expect(op).toHaveBeenCalledTimes(6);
  });
});
