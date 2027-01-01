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

    it('retries on 500 (internal error) even with no known message pattern', () => {
      const err = Object.assign(new Error('Internal'), {
        $metadata: { httpStatusCode: 500 },
      });
      expect(isRetryableTransientError(err, 'Internal')).toBe(true);
    });

    // 501, not 400: the retryable set is the SDK's four transient statuses, not every 5xx.
    it('does not retry on 501 (not implemented) without a known message pattern', () => {
      const err = Object.assign(new Error('Not implemented'), {
        $metadata: { httpStatusCode: 501 },
      });
      expect(isRetryableTransientError(err, 'Not implemented')).toBe(false);
    });
  });

  describe('message pattern based retries', () => {
    it.each([
      ['cannot be assumed by Lambda', 'IAM propagation'],
      [
        'Firehose is unable to assume role arn:aws:iam::111:role/FirehoseDeliveryRole. Please check the role provided.',
        'Firehose IAM propagation',
      ],
      [
        'InvalidArgumentException: The security token included in the request is invalid. Ensure that the provided IAM role associated with firehose is not deleted.',
        'Firehose IAM propagation (security-token wording)',
      ],
      [
        'CREATE failed for Rule: AWS IoT (iot.amazonaws.com) is unable to assume role (sts:AssumeRole) on resource: arn:aws:iam::111122223333:role/Stack-RuleRole85A02A56-f2fd560c1d1b.  If the role was just created or updated, please try again in a few seconds. (Service: Iot, Status Code: 400, Request ID: 1b3a151b-ff73-4914-81fb-aa175db27ff2) (SDK Attempt Count: 1)',
        'IoT topic rule IAM propagation',
      ],
      [
        'CREATE failed for LocSrc: Invalid request provided: Invalid IAM role, arn:aws:iam::111122223333:role/Stack-Role1ABCC5F0-542ae8bc0a1b. DataSync service was unable to perform sts:AssumeRole. (Service: DataSync, Status Code: 400, Request ID: 56209a0d-eb08-44cc-b6c5-5bec992e71af) (SDK Attempt Count: 1)',
        'DataSync S3 location IAM propagation',
      ],
      [
        'CREATE failed for LocSrc: Invalid request provided: DataSync location access test failed: could not perform s3:ListObjectsV2 on bucket cdkddatasynclocationrole-srcbucket613e28a1-3f120b676f56. Access denied. Ensure bucket access role has s3:ListBucket permission. (Service: DataSync, Status Code: 400, Request ID: 71019c4f-1504-4663-b17e-c184801938e5) (SDK Attempt Count: 1)',
        'DataSync S3 location access test IAM propagation',
      ],
      [
        'Service is unable to assume provided role. Please verify role\'s TrustPolicy.',
        'Glue assume-role IAM propagation',
      ],
      [
        "Failed to create Glue Crawler EventsCrawler: com.amazonaws.services.glue.model.AccessDeniedException: You need to enable AWS Security Token Service for this region. Service is unable to assume the role arn:aws:iam::111122223333:role/Stack-GlueRole to access null. Please verify the role's TrustPolicy.",
        'Glue assume-role IAM propagation (the-role wording)',
      ],
      [
        'Failed to create Glue Crawler EventsCrawler: The security token included in the request is invalid. (Service: AmazonDynamoDBv2; Status Code: 400; Error Code: UnrecognizedClientException; Request ID: abc; Proxy: null)',
        'Glue assumed-session token propagation',
      ],
      [
        'Failed to create event source mapping ConsumerDynamoDBEventSource: Received Exception while reading from provided stream. The security token included in the request is invalid.',
        'Lambda ESM stream-read token propagation',
      ],
      [
        'Failed to create Step Functions state machine ExpressEE4D4F3B: Neither the global service principal states.amazonaws.com, nor the regional one is authorized to assume the provided role.',
        'Step Functions assume-role IAM propagation',
      ],
      ['The execution role you provided does not have permission', 'execution role'],
      ['Role validation failed', 'Role validation failed'],
      [
        'AWS::Logs::SubscriptionFilter. Could not deliver test message to specified Kinesis stream. Check if the given Kinesis stream is in ACTIVE state.',
        'CW Logs SubscriptionFilter probe',
      ],
      [
        'You must wait 60 seconds after deleting a queue before you can create another with the same name.',
        'SQS 60s recreation cooldown',
      ],
      ['DependencyViolation: resource has dependencies', 'DependencyViolation'],
      ['KMS key is invalid for CreateGrant', 'KMS CreateGrant'],
      ['Resource does not exist', 'eventual consistency'],
      [
        'The function could not be updated due to a concurrent update operation. Please try again later.',
        'Lambda AddPermission concurrent update',
      ],
      [
        'Failed to delete event source mapping abc-123: Cannot delete the event source mapping because it is in use.',
        'Lambda EventSourceMapping in-use teardown lock',
      ],
      [
        'IAM role ARN value is invalid or does not include the required permissions for: ENHANCED_MONITORING',
        'RDS Enhanced Monitoring role IAM propagation',
      ],
      [
        'Invalid request provided: CreateCapacityProvider error: Caught ServiceAccessDeniedException for ECSInfrastructureRole[arn:aws:iam::123456789012:role/RunnerStack-InfraRole] (Service: Ecs, Status Code: 400, Request ID: 00000000-0000-0000-0000-000000000000) (SDK Attempt Count: 1)',
        'ECS CapacityProvider infrastructure-role IAM propagation',
      ],
      [
        'CREATE failed for DeploymentGroup6D277AF0: AWS CodeDeploy does not have the permissions required to assume the role arn:aws:iam::123456789012:role/MyStack-DeploymentGroupServiceRole. (Service: CodeDeploy, Status Code: 400, Request ID: 00000000-0000-0000-0000-000000000000) (SDK Attempt Count: 1)',
        'CodeDeploy DeploymentGroup service-role IAM propagation',
      ],
      [
        'Failed to create SNS topic policy StressTopicPolicy: Invalid parameter: Policy Error: PrincipalNotFound',
        'SNS TopicPolicy fresh-principal IAM propagation',
      ],
      [
        'Failed to create SQS queue policy StressQueuePolicy: Invalid value for the parameter Policy.',
        'SQS QueuePolicy fresh-principal IAM propagation',
      ],
      [
        'MalformedPolicyDocumentException: Policy contains a statement with one or more invalid principals.',
        'KMS key-policy fresh-principal IAM propagation',
      ],
      [
        "Invalid IAM Instance Profile name 'MyStack-InstanceProfile'",
        'EC2 fresh-instance-profile name propagation',
      ],
      [
        'Value (arn:aws:iam::123456789012:instance-profile/MyStack-InstanceProfile) for parameter Invalid IAM Instance Profile ARN is invalid',
        'EC2 fresh-instance-profile ARN propagation',
      ],
      [
        'Failed to create EMR Cluster Cluster: Invalid InstanceProfile: MyStack-EmrEc2InstanceProfile.',
        'EMR fresh-instance-profile propagation',
      ],
      [
        'CREATE failed for AsgLaunchConfig6D4F96BB: Invalid IamInstanceProfile: MyStack-AsgInstanceProfile-3d868a09fc9f (Service: AutoScaling, Status Code: 400, SDK Attempt Count: 1)',
        'Auto Scaling fresh-instance-profile propagation',
      ],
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
      // Avoid "not authorized to perform" in this fixture: a broader pattern matches it, so the
      // case would test the wrong one.
      const message = 'Access denied. Check the S3 bucket policy for the trail destination.';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
      expect(isIamPropagationError(message)).toBe(false);
    });

    it('does not retry on cdkd OWN expired credentials (no service-wrapped trailer)', () => {
      const message =
        'UnrecognizedClientException: The security token included in the request is invalid.';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });

    it('does not retry on a non-transient EventSourceMapping not-found error', () => {
      const message = 'Failed to delete event source mapping abc-123: ResourceNotFoundException';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });

    it('does not retry on a plain AccessDeniedException without the CC handler wording', () => {
      const message =
        'AccessDeniedException: User: arn:aws:iam::123456789012:user/dev is missing permission ecs:CreateCapacityProvider';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });

    it('does not retry on a syntactically wrong CloudFormation template error', () => {
      const message = 'Template format error: Unresolved resource dependencies';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });

    it('does not retry on a permanently malformed resource policy without the #839 race anchor', () => {
      const message =
        'Failed to create SNS topic policy MyTopicPolicy: Invalid parameter: Policy statement action out of service scope!';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });

    it('retries a structurally-malformed SQS QueuePolicy carrying the #839 Policy-parameter phrase (accepted bounded-retry-then-surface tradeoff)', () => {
      const message =
        'Failed to create SQS queue policy MyQueuePolicy: Invalid value for the parameter Policy.';
      expect(isRetryableTransientError(new Error(message), message)).toBe(true);
    });

    it('does not retry an SQS error that lacks the #839 Policy-parameter phrase', () => {
      const message =
        'InvalidAttributeValue: Unknown attribute Foo for SetQueueAttributes';
      expect(isRetryableTransientError(new Error(message), message)).toBe(false);
    });

    it('does not retry an EC2 error that lacks the Invalid-IAM-Instance-Profile phrase', () => {
      const capacity =
        'InsufficientInstanceCapacity: We currently do not have sufficient m5.large capacity in the AZ you requested';
      expect(isRetryableTransientError(new Error(capacity), capacity)).toBe(false);
    });

    it('does not retry a KMS error that lacks the invalid-principals propagation phrase', () => {
      const disabledKey = 'KMSInvalidStateException: KMS key is disabled';
      expect(isRetryableTransientError(new Error(disabledKey), disabledKey)).toBe(false);

      const genericValidation =
        'ValidationException: 1 validation error detected: value at keyUsage failed to satisfy constraint';
      expect(
        isRetryableTransientError(new Error(genericValidation), genericValidation)
      ).toBe(false);
    });

    it('does not retry a Glue error that lacks the assume-role propagation phrase', () => {
      const malformedJob =
        'InvalidInputException: Command name should be glueetl or pythonshell';
      expect(isRetryableTransientError(new Error(malformedJob), malformedJob)).toBe(false);

      const missingDb =
        'EntityNotFoundException: Database glueupdatehardeningstack-db not found';
      expect(isRetryableTransientError(new Error(missingDb), missingDb)).toBe(false);
    });

    const SFN_LOG_DESTINATION_ANCHOR = 'not authorized to access the Log Destination';
    const SFN_LOG_DESTINATION_WIRE_MESSAGE =
      'Failed to create Step Functions state machine Express: The state machine IAM Role is not authorized to access the Log Destination';
    const SFN_ANCHOR_CONTROLS = [
      'InvalidDefinition: Invalid State Machine Definition: SCHEMA_VALIDATION_FAILED at /States/PassIt',
      'AccessDeniedException: The state machine IAM Role is not authorized to access the KMS key',
      // Constructed on purpose: AWS's real explicit-deny says "not authorized to perform", which
      // is already retryable.
      'AccessDeniedException: User: arn:aws:iam::111122223333:user/dev is not authorized to access the Log Group with an explicit deny in an identity-based policy',
      'The state machine IAM Role is authorized to access the Log Destination',
      'ValidationException: Delivery to the Log Destination is disabled for this account',
    ];

    it('retries the SFN log-destination rejection as IAM propagation (#2783)', () => {
      const logAccess = SFN_LOG_DESTINATION_WIRE_MESSAGE;
      expect(isRetryableTransientError(new Error(logAccess), logAccess)).toBe(true);
      expect(isIamPropagationError(logAccess)).toBe(true);
    });

    it('retries the SFN .sync managed-rule rejection as IAM propagation (#6081)', () => {
      const managedRule =
        "Failed to create Step Functions state machine Parent8B210403: 'arn:aws:iam::111122223333:role/MyStack-ParentRole5F0C366C-f5bd44602564' is not authorized to create managed-rule.";
      expect(isRetryableTransientError(new Error(managedRule), managedRule)).toBe(true);
      expect(isIamPropagationError(managedRule)).toBe(true);
      const affirmative = "'arn:aws:iam::111122223333:role/r' is authorized to create managed-rule.";
      expect(isRetryableTransientError(new Error(affirmative), affirmative)).toBe(false);
      expect(isIamPropagationError(affirmative)).toBe(false);
    });

    it('retries the Logs subscription filter Lambda-permission rejection on the dense cadence (#6989)', () => {
      const lambdaDest =
        'UPDATE failed for LgSubD4ECBAA9: Invalid request provided: AWS::Logs::SubscriptionFilter. Could not execute the lambda function. Make sure you have given CloudWatch Logs permission to execute your function. (Service: CloudWatchLogs, Status Code: 400, Request ID: ab38a6b0-cca6-4b4d-b161-14a8ab4370f2) (SDK Attempt Count: 1)';
      expect(isRetryableTransientError(new Error(lambdaDest), lambdaDest)).toBe(true);
      expect(isIamPropagationError(lambdaDest)).toBe(true);
      const other =
        'Could not execute the lambda function. Make sure you have given Kinesis Firehose permission to execute your function.';
      expect(isRetryableTransientError(new Error(other), other)).toBe(false);
    });

    it('retries the IoT topic rule assume-role rejection on the dense cadence (#6559)', () => {
      const iot =
        'CREATE failed for Rule: AWS IoT (iot.amazonaws.com) is unable to assume role (sts:AssumeRole) on resource: arn:aws:iam::111122223333:role/Stack-RuleRole. If the role was just created or updated, please try again in a few seconds. (Service: Iot, Status Code: 400)';
      expect(isRetryableTransientError(new Error(iot), iot)).toBe(true);
      expect(isIamPropagationError(iot)).toBe(true);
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
      const other =
        'Failed to create DLM Lifecycle Policy Policy: Policy details are invalid. (Service: Dlm, Status Code: 400)';
      expect(isIamPropagationError(other)).toBe(false);
    });

    it('does not retry an SFN error that carries neither propagation phrase', () => {
      // Asserted as an object so a failure prints the offending message.
      for (const message of SFN_ANCHOR_CONTROLS) {
        expect({
          message,
          retryable: isRetryableTransientError(new Error(message), message),
          propagation: isIamPropagationError(message),
        }).toEqual({ message, retryable: false, propagation: false });
      }
    });

    it('leaves no truncation of the log-destination anchor unfenced (#2783)', () => {
      const words = SFN_LOG_DESTINATION_ANCHOR.split(' ');
      const truncations: string[] = [];
      for (let i = 0; i < words.length; i++) {
        for (let j = i + 1; j <= words.length; j++) {
          const candidate = words.slice(i, j).join(' ');
          if (candidate !== SFN_LOG_DESTINATION_ANCHOR) truncations.push(candidate);
        }
      }
      expect(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS).toContain(SFN_LOG_DESTINATION_ANCHOR);
      expect(truncations.length).toBe(27);
      for (const t of truncations) expect(SFN_LOG_DESTINATION_WIRE_MESSAGE).toContain(t);

      const unfenced = truncations.filter(
        (t) => !SFN_ANCHOR_CONTROLS.some((control) => control.includes(t))
      );
      expect(unfenced).toEqual([]);
    });
  });

  describe('throttling (name-based, HTTP 400 not 429)', () => {
    it('retries an SSM ThrottlingException (HTTP 400) by its error name', () => {
      const err = Object.assign(new Error('Rate exceeded'), {
        name: 'ThrottlingException',
        $metadata: { httpStatusCode: 400 },
      });
      expect(isRetryableTransientError(err, err.message)).toBe(true);
    });

    it('retries when the throttling name is one cause-link deep (ProvisioningError wrap)', () => {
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

    it('retries a log group that another change is still being applied to', () => {
      const err = Object.assign(
        new Error('A conflicting operation is currently in progress against this resource. Please try again.'),
        { name: 'OperationAbortedException', $metadata: { httpStatusCode: 400 } }
      );
      expect(isRetryableTransientError(err, err.message)).toBe(true);
    });

    it('retries on the "Rate exceeded" message even when the name is lost', () => {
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
      a.cause = b;
      expect(isRetryableTransientError(a, 'unrelated')).toBe(false);
    });

    it('retries a 429 nested TWO cause-links deep (no throttling name anywhere)', () => {
      // Keep the name out of THROTTLING_ERROR_NAMES and "Rate exceeded" out of the message: status
      // must be the only signal.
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
      const inner = Object.assign(new Error('UnknownError'), {
        name: 'InternalFailure',
        $metadata: { httpStatusCode: 500 },
      });
      const middle = Object.assign(new Error('wrap'), { name: 'Wrap', cause: inner });
      const outer = Object.assign(new Error('outer'), { name: 'ProvisioningError', cause: middle });
      expect(isRetryableTransientError(outer, 'outer')).toBe(true);
    });

    it('still does not retry a non-retryable status nested deep (501)', () => {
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
    ['A queue already exists with the same name and a different value for attribute Foo', 'SQS'],
    ['Resource Already Exists', 'case-insensitive phrase'],
    ['ResourceAlreadyExistsException: function my-fn', 'AlreadyExists error-code style'],
    ['ParameterAlreadyExists', 'SSM parameter'],
    ['Failed to create S3 bucket MyBucket: BucketAlreadyExists', 'provider-wrapped'],
    ['Function already exist: cdkd-probe-1625-collision', 'Lambda singular spelling'],
    [
      'Failed to create Lambda function MyFn: ResourceConflictException: Function already exist: MyStack-MyFn',
      'Lambda singular, provider-wrapped',
    ],
    ['Function already exist', 'singular at end of string'],
    ["with identifier 'my-pipe' already exists.", 'plural, sentence-final'],
  ])('matches %j (%s)', (message) => {
    expect(isNameCollisionError(message)).toBe(true);
  });

  it.each([
    ['OperationAborted: A conflicting conditional operation is in progress', 'S3 conflict'],
    ['The specified bucket does not exist', 'not-found'],
    ['resource alreadyexists', 'run-on lowercase'],
    ['the record already existed as a draft', 'participle, not a collision'],
    ['the bucket does not already exist', 'negated, not a collision'],
    ['The destination bucket must already exist', 'modal "must", a missing prerequisite'],
    ['the target should already exist', 'modal "should"'],
    ['it may already exist', 'modal "may"'],
    ['ResourceAlreadyExistException: function my-fn', 'singular error CODE'],
  ])('does not match %j (%s)', (message) => {
    expect(isNameCollisionError(message)).toBe(false);
  });
});

describe('isNameCollisionErrorFrom — reading the ERROR, not the message (#3208)', () => {
  const ELBV2_MESSAGE =
    "A target group with the same name 'cdkd3208probe' exists, but with different settings";
  const ELBV2_NAME = 'DuplicateTargetGroupNameException';
  const LID = 'MyTargetGroup';

  function sdkError(name: string, message: string): Error {
    const e = new Error(message);
    e.name = name;
    return e;
  }
  function ownedError(logicalId: string, name: string, message: string): Error {
    return Object.assign(sdkError(name, message), { logicalId });
  }

  it('the measured ELBv2 message is NOT matched by the message predicate', () => {
    expect(isNameCollisionError(ELBV2_MESSAGE)).toBe(false);
  });

  it('matches the measured ELBv2 collision by exception NAME', () => {
    expect(isNameCollisionErrorFrom(sdkError(ELBV2_NAME, ELBV2_MESSAGE), LID)).toBe(true);
  });

  it('reaches the SDK error through a provider wrap, which is how it arrives', () => {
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
    const text = 'some text with no collision phrase';
    expect(isNameCollisionError(text)).toBe(false);
    expect(isNameCollisionErrorFrom(sdkError(name, text), LID)).toBe(true);
  });

  it.each([
    ['DuplicateListenerException'],
    ['DuplicateTagKeysException'],
  ])('does NOT credit %s by NAME', (name) => {
    expect(NAME_COLLISION_ERROR_NAMES.has(name)).toBe(false);
    expect(isNameCollisionErrorFrom(sdkError(name, 'no collision phrase here'), LID)).toBe(false);
  });

  it('the excluded names are still reachable by their MESSAGE, unchanged by #3208', () => {
    const real = 'A listener with the specified port already exists';
    expect(isNameCollisionError(real)).toBe(true);
    expect(
      isNameCollisionErrorFrom(awsSdkError(real, 'DuplicateListenerException'), LID)
    ).toBe(true);
  });

  it('does not credit Lambda ResourceConflictException by name', () => {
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
      // The child error needs a listed NAME: a prose-only message is refused by the SDK gate,
      // leaving the anchor untested.
      const childFailure = ownedError('ChildTargetGroup', ELBV2_NAME, ELBV2_MESSAGE);
      const parentWrap = new Error('Failed to create resource ChildTargetGroup', {
        cause: childFailure,
      });
      expect(isNameCollisionErrorFrom(parentWrap, 'MyNestedStack')).toBe(false);
    });

    it('refuses even a NAME match when the link names another resource', () => {
      const other = ownedError('SomeOtherTg', ELBV2_NAME, ELBV2_MESSAGE);
      expect(isNameCollisionErrorFrom(other, LID)).toBe(false);
      expect(isNameCollisionErrorFrom(other, 'SomeOtherTg')).toBe(true);
    });

    it('an error carrying no logicalId is not rejected by the anchor', () => {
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
    const marked = markNameCollision(
      new ProvisioningError('Failed to create record set Rec: conflicts', 'AWS::Route53::RecordSet', LID)
    );
    expect(isNameCollisionErrorFrom(marked, LID)).toBe(true);
    expect(isNameCollisionErrorFrom(marked, 'OtherRecord')).toBe(false);
    const masked = maskSecretsInError(marked, new Map([['Failed to create record set', '{{resolve:ssm:x}}']]));
    expect(masked).not.toBe(marked);
    expect(masked.message).not.toContain('Failed to create record set');
    expect(isNameCollisionErrorFrom(masked, LID)).toBe(true);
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
    const arn = 'arn:aws:lambda:us-east-1:111122223333:function:Stack-UserAlreadyExistsHandler1A2B3C4D';
    const pending = awsSdkError(`An update is in progress for resource: ${arn}`);
    const wrapped = new Error(
      `Failed to create Lambda function UserAlreadyExistsHandler1A2B3C4D: ${pending.message}`,
      { cause: pending }
    );
    expect(isNameCollisionError(wrapped.message)).toBe(false);
    expect(isNameCollisionErrorFrom(wrapped, 'UserAlreadyExistsHandler1A2B3C4D')).toBe(false);
    expect(isNameCollisionError('EntityAlreadyExists: Role with name r exists')).toBe(true);
    expect(isNameCollisionError('DBInstanceAlreadyExistsFault')).toBe(true);
    expect(isNameCollisionError('Qev2IdcApplicationAlreadyExistsFault')).toBe(true);
    expect(isNameCollisionError('function:Stack-UserAlreadyExists')).toBe(false);
    expect(isNameCollisionError('arn:aws:lambda:x:1:function:Stack-UserAlreadyExists-a1b2')).toBe(false);
  });

  it("does NOT classify S3's BucketAlreadyExists, whose message states neither form", () => {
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
    const a = new Error('round') as Error & { cause?: unknown };
    a.cause = a;
    expect(isNameCollisionErrorFrom(a, LID)).toBe(false);
  });

  it('walks exactly MAX_CAUSE_CHAIN_DEPTH links', () => {
    // Keep the depths tight (4 and 5): a looser pair misses an off-by-one in the bound.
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
    ['AWS.SimpleQueueService.QueueDeletedRecently: try again later', 'error-code style'],
    [
      'You must wait 60 seconds after deleting a queue before you can create another with the same name.',
      'wire message',
    ],
    [
      'Failed to create SQS queue MyQueue: You must wait 60 seconds after deleting a queue before you can create another with the same name.',
      'provider-wrapped',
    ],
  ])('matches %j (%s)', (message) => {
    expect(isNameCooldownError(message)).toBe(true);
  });

  it.each([
    ['Queue already exists', 'collision'],
    ['AccessDenied: not authorized', 'permanent failure'],
    ['please wait a few seconds and retry', 'generic wait advice'],
  ])('does not match %j (%s)', (message) => {
    expect(isNameCooldownError(message)).toBe(false);
  });
});

describe('name cooldown — Step Functions + the sibling sweep (issue #2116)', () => {
  /** Spell entries out literally: a table driven off the constant would not notice a deleted entry. */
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
   * Assert both columns: a non-cooldown row could still become retryable through another pattern
   * table.
   */
  it.each([
    [
      "Failed to create Providerwaiterstatemachine5D4A9DF0: Failed to create Step Functions state machine Providerwaiterstatemachine5D4A9DF0: State Machine is being deleted: 'arn:aws:states:us-east-1:111122223333:stateMachine:CustomResourceProviderStack-Providerwaiterstatemachine5D4A9DF0'",
      true,
      true,
      'SFN wire message, cdkd-wrapped — the exact string that filed the issue',
    ],
    [
      'StateMachineDeleting: State Machine is being deleted',
      true,
      true,
      'SFN error code + sentence',
    ],
    [
      'Failed to create StateMachine Waiter: StateMachineDeleting',
      true,
      true,
      'SFN error code alone',
    ],
    ['AWS.SimpleQueueService.QueueDeletedRecently', true, true, 'SQS error code'],
    [
      'You must wait 60 seconds after deleting a queue before you can create another with the same name.',
      true,
      true,
      'SQS wire message',
    ],
    [
      'OperationAborted: A conflicting conditional operation is currently in progress against this resource. Please try again.',
      true,
      true,
      'S3 OperationAborted during an async bucket delete',
    ],
    [
      "Resource of type 'AWS::SQS::Queue' with identifier 'my-queue' already exists.",
      false,
      false,
      'name collision, not a cooldown',
    ],
    [
      'DuplicateLoadBalancerName: A load balancer with the same name already exists',
      false,
      false,
      'ELBv2 duplicate name — excluded, indistinguishable from a live LB',
    ],
    [
      'An error occurred (ResourceInUseException) when calling the CreateTable operation: Table already exists: MyStack-Table',
      false,
      false,
      'DynamoDB create-side refusal — excluded, indistinguishable from a live table',
    ],
    [
      'An error occurred (ResourceInUseException) when calling the DeleteTable operation: Table is being deleted',
      false,
      false,
      'DynamoDB table being deleted — excluded for the delete-budget interaction',
    ],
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
      "An error occurred (DuplicateTargetGroupName) when calling the CreateTargetGroup operation: A target group with the same name 'cdkd-probe-2226-tg' exists, but with different settings",
      false,
      false,
      'ELBv2 target group — excluded, no cooldown window exists',
    ],
    [
      'AWS Secrets Manager: You cannot create this secret because a secret with this name is already scheduled for deletion.',
      false,
      true,
      'Secrets Manager — excluded from the cooldown class, generic entry untouched',
    ],
    [
      'AccessDenied: User is not authorized to perform states:CreateStateMachine',
      false,
      true,
      'authorization failure — retryable as IAM propagation, but never a cooldown',
    ],
    [
      'StateMachineDoesNotExist: State Machine Does Not Exist',
      false,
      false,
      'state machine absent, not deleting',
    ],
    [
      'ThrottlingException: please wait a few seconds and retry',
      false,
      false,
      'generic wait advice',
    ],
  ])('classifies %j as cooldown=%s transient=%s (%s)', (message, cooldown, transient) => {
    expect(isNameCooldownError(message)).toBe(cooldown);
    expect(isRetryableTransientError(new Error(message), message)).toBe(transient);
    if (cooldown) expect(isRecreateRetryableError(message)).toBe(true);
  });

  it.each(NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS)(
    'makes %j retryable on the ordinary create path, not only at the re-create sites',
    (pattern) => {
      const message = `Failed to create Waiter: ${pattern} (details)`;
      expect(isRetryableTransientError(new Error(message), message)).toBe(true);
      expect(RETRYABLE_ERROR_MESSAGE_PATTERNS).toContain(pattern);
    }
  );

  it('keeps the cooldown class OUT of the dense IAM-propagation cadence', () => {
    for (const pattern of NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS) {
      expect(isIamPropagationError(`Failed to create Waiter: ${pattern}`)).toBe(false);
    }
  });

  it('does not let a cooldown be read as a name COLLISION', () => {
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
    [
      'NoSuchEntity: The user with name cdkd-iam-access-key-user cannot be found.',
      'IAM per-user write racing CreateUser',
    ],
    [
      'Invalid parameter: LambdaSuccessFeedbackRoleArn: arn:aws:iam::1:role/r is not a valid role to allow SNS to write to Cloudwatch Logs',
      'SNS delivery-status feedback role',
    ],
    [
      'Failed to create CloudTrail Trail Trail: Access denied. Verify in IAM that the role has adequate trust relationships.',
      'CloudTrail CW Logs delivery role',
    ],
    [
      'Failed to update CloudTrail Trail Trail: Access denied. Verify in IAM that the role has adequate permissions.',
      'CloudTrail CW Logs delivery role, granted just before',
    ],
    [
      'Failed to create Cognito User Pool UserIdentityUserPoolA179CDAC: Role does not have a trust relationship allowing Cognito to assume the role',
      'Cognito fresh SMS role',
    ],
  ])('classifies %j as IAM propagation (%s)', (message) => {
    expect(isIamPropagationError(message)).toBe(true);
    expect(isRetryableTransientError(new Error(message), message)).toBe(true);
  });

  it.each([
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
    const message = 'EntityAlreadyExists: User with name cdkd-user already exists.';
    expect(isIamPropagationError(message)).toBe(false);
    expect(isRetryableTransientError(new Error(message), message)).toBe(false);
  });
});

describe('Cognito SMS-role sns:Publish propagation (#5809)', () => {
  const AWS_TEXT = 'Role does not have permission to publish with SNS';
  const WRAPPED = `Failed to create Cognito User Pool RacedUserPool: ${AWS_TEXT}`;

  it('is matched by exactly the sns:Publish pattern', () => {
    const matching = IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS.filter((p) => WRAPPED.includes(p));
    expect(matching).toEqual(['does not have permission to publish with SNS']);
    expect(isIamPropagationError(WRAPPED)).toBe(true);
    expect(isRetryableTransientError(new Error(WRAPPED), WRAPPED)).toBe(true);
  });

  it.each(['does not have a trust relationship allowing', 'does not have required permissions'])(
    'is NOT matched by the neighbour pattern %j',
    (neighbour) => {
      expect(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS).toContain(neighbour);
      expect(WRAPPED.includes(neighbour)).toBe(false);
    }
  );
});

describe('Cognito SMS-role trust propagation (#2901)', () => {
  const AWS_TEXT = 'Role does not have a trust relationship allowing Cognito to assume the role';
  const AWS_CODE = 'InvalidSmsRoleTrustRelationshipException';
  const WRAPPED = `Failed to create Cognito User Pool UserIdentityUserPoolA179CDAC: ${AWS_TEXT}`;

  it('is matched by exactly the tail-anchored trust-relationship pattern', () => {
    const matching = IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS.filter((p) => WRAPPED.includes(p));
    expect(matching).toEqual(['does not have a trust relationship allowing']);
  });

  it.each(['trust policy', 'Trusted Entity', 'does not have required permissions', 'execution role'])(
    'is NOT matched by the near-miss pattern %j',
    (nearMiss) => {
      expect(IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS).toContain(nearMiss);
      expect(WRAPPED.includes(nearMiss)).toBe(false);
    }
  );

  it('covers the same sentence rendered for another service', () => {
    const sibling = 'Role does not have a trust relationship allowing Pinpoint to assume the role';
    expect(isIamPropagationError(sibling)).toBe(true);
    expect(isRetryableTransientError(new Error(sibling), sibling)).toBe(true);
  });

  it('does not classify the bare exception name, which never reaches the classifier', () => {
    expect(isIamPropagationError(AWS_CODE)).toBe(false);
    expect(isRetryableTransientError(new Error(AWS_CODE), AWS_CODE)).toBe(false);
  });
});

describe('Lambda CapacityProvider operator-role propagation (#3174)', () => {
  const ANCHOR = "The operator role is invalid or doesn't have sufficient permissions";
  const WRAPPED =
    'CREATE failed for Provider2281708E: ' +
    `${ANCHOR}. Verify the role and permissions and try again. ` +
    '(Service: Lambda, Status Code: 400, Request ID: 6978e8e1-8aac-41fa-8a03-6400c7a96a28) ' +
    '(SDK Attempt Count: 1)';

  it('is matched by exactly the operator-role pattern', () => {
    const matching = IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS.filter((p) => WRAPPED.includes(p));
    expect(matching).toEqual([ANCHOR]);
  });

  it('is classified as IAM propagation and as retryable', () => {
    expect(isIamPropagationError(WRAPPED)).toBe(true);
    expect(isRetryableTransientError(new Error(WRAPPED), WRAPPED)).toBe(true);
  });

  it('is matched by no other retryable message pattern', () => {
    const matching = RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => WRAPPED.includes(p));
    expect(matching).toEqual([ANCHOR]);
  });

  it('does not retry the same handler rejecting an unsupported Availability Zone', () => {
    const azRejection =
      "CREATE failed for Provider2281708E: One or more subnets in Availability Zone(s) us-east-1e aren't supported. " +
      'Select subnets from supported Availability Zones. (Service: Lambda, Status Code: 400)';
    expect(isIamPropagationError(azRejection)).toBe(false);
    expect(isRetryableTransientError(new Error(azRejection), azRejection)).toBe(false);
  });

  it('does not retry a rejection sharing only the anchor opening clause', () => {
    const sharedPrefix =
      "CREATE failed for Provider2281708E: The operator role is invalid or doesn't have the " +
      'required trust relationship. (Service: Lambda, Status Code: 400)';
    expect(sharedPrefix).toContain("The operator role is invalid or doesn't have");
    expect(isIamPropagationError(sharedPrefix)).toBe(false);
    // Table-only check: this sentence is still retried, by the separate fresh-role "<role> is
    // invalid" predicate.
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => sharedPrefix.includes(p))).toEqual([]);
  });

  it('does not retry a rejection sharing only the anchor tail', () => {
    const sharedTail =
      "CREATE failed for Provider2281708E: The scaling role is invalid or doesn't have " +
      'sufficient permissions. (Service: Lambda, Status Code: 400)';
    expect(sharedTail).toContain("or doesn't have sufficient permissions");
    expect(sharedTail).not.toContain('The operator role');
    expect(
      RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((pattern) => sharedTail.includes(pattern))
    ).toEqual([]);
    expect(isIamPropagationError(sharedTail)).toBe(false);
  });
});

describe('Lambda CapacityProvider security-group propagation (#3227)', () => {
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

  it('is not covered by the `not authorized to perform` entry already in the list', () => {
    expect(EC2_PERMISSION).not.toContain('not authorized to perform');
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS).toContain('not authorized to perform');
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => EC2_PERMISSION.includes(p))).toEqual([
      "doesn't have permission to perform ec2:DescribeSecurityGroups",
    ]);
  });

  it('does not match the same phrasing for a different EC2 action', () => {
    const other = EC2_PERMISSION.split('ec2:DescribeSecurityGroups').join(
      'ec2:CreateNetworkInterface'
    );
    expect(other).not.toContain('DescribeSecurityGroups');
    expect(isIamPropagationError(EC2_PERMISSION)).toBe(true);
    expect(isIamPropagationError(other)).toBe(false);
    expect(isRetryableTransientError(new Error(other), other)).toBe(false);
  });

  it('also matches a genuinely wrong security group id, which is the stated trade', () => {
    const permanent =
      'CREATE failed for Other: One or more security group IDs are invalid. ' +
      'Check that the IDs are correct and try again. (Service: Lambda, Status Code: 400)';
    expect(isIamPropagationError(permanent)).toBe(true);
  });

  it('leaves an unrelated rejection from the same handler terminal', () => {
    expect(isIamPropagationError(SG_INVALID)).toBe(true);
    expect(isIamPropagationError(EC2_PERMISSION)).toBe(true);
    const unrelated =
      "CREATE failed for Provider2281708E: One or more subnets in Availability Zone(s) us-east-1e aren't " +
      'supported. Select subnets from supported Availability Zones. (Service: Lambda, Status Code: 400)';
    expect(isIamPropagationError(unrelated)).toBe(false);
    expect(isRetryableTransientError(new Error(unrelated), unrelated)).toBe(false);
  });
});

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
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(250 + 500 + 1000 + 2000);
  });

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

  it("does not retry cdkd's own invalid credentials (the bare AuthFailure sentence)", () => {
    const own = 'AuthFailure: AWS was not able to validate the provided access credentials';
    expect(isIamPropagationError(own)).toBe(false);
    expect(isRetryableTransientError(new Error(own), own)).toBe(false);
  });

  it('does not retry the credentials sentence relayed by a service other than ECS', () => {
    const other =
      'CREATE failed for Instance: AuthFailure: AWS was not able to validate the provided access credentials ' +
      '(Service: Ec2, Status Code: 401, Request ID: 00000000-0000-0000-0000-000000000000)';
    expect(isIamPropagationError(other)).toBe(false);
    expect(isRetryableTransientError(new Error(other), other)).toBe(false);
  });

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
  const routeMsg =
    'Failed to create API Gateway V2 Route WsDefaultRoute: Unable to complete operation due to concurrent modification. Please try again later.';
  const stageMsg =
    'Failed to create API Gateway V2 Stage Stage: Unable to complete operation due to concurrent modification. Please try again later.';

  it.each([routeMsg, stageMsg])('classifies the concurrent-modification 400 as retryable', (m) => {
    expect(isRetryableTransientError(new Error(m), m)).toBe(true);
  });

  it('keeps the pattern out of the dense IAM-propagation cadence', () => {
    expect(isIamPropagationError(routeMsg)).toBe(false);
  });

  it('does not classify an unrelated API Gateway 400 as retryable', () => {
    const msg = 'Failed to create API Gateway V2 Route R: Invalid route key specified';
    expect(isRetryableTransientError(new Error(msg), msg)).toBe(false);
  });
});

describe('API Gateway (REST) per-API deployment contention (#7793)', () => {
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
  const createMsg =
    'CREATE failed for Subfilter: This resource was modified concurrently. Please retry your request. ' +
    '(Service: EventBridgeV2, Status Code: 409, Request ID: bf0a41b3-effc-4cc5-aa28-6aae3aa99c29) (SDK Attempt Count: 1)';

  it('classifies the concurrent-modification 409 as retryable', () => {
    expect(isRetryableTransientError(new Error(createMsg), createMsg)).toBe(true);
  });

  // The Cloud Control error code AWS reports for this is unknown, so several are tried.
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
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => createMsg.includes(p))).toEqual([
      'This resource was modified concurrently',
    ]);
  });

  it('keeps the pattern out of the dense IAM-propagation cadence', () => {
    expect(isIamPropagationError(createMsg)).toBe(false);
  });

  it('does not classify an unrelated EventBridge 409 as retryable', () => {
    const msg =
      'DELETE failed for Bus: The event bus cannot be deleted because it has one or more subscribers that are ' +
      'not revoked. Delete or revoke them and retry. (Service: EventBridgeV2, Status Code: 409, ' +
      'Request ID: e6a5766e-01d3-4a56-a6af-8f1131254d9e) (SDK Attempt Count: 1)';
    expect(isRetryableTransientError(new Error(msg), msg)).toBe(false);
  });
});

describe('markNonRetryable / isMarkedNonRetryable (issue #1778)', () => {
  it('marks an error terminal even when its message carries a retryable pattern', () => {
    const msg = 'Cannot replace MyDependencyViolationSub: refusing';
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
  const LOGICAL_ID = 'MyDependencyViolationSub';

  const build = (): ResourceUpdateNotSupportedError =>
    new ResourceUpdateNotSupportedError('AWS::Lambda::LayerVersion', LOGICAL_ID);

  it('puts the retryable pattern in the message — the premise the rest of this block rests on', () => {
    expect(build().message).toContain('DependencyViolation');
    expect(RETRYABLE_ERROR_MESSAGE_PATTERNS).toContain('DependencyViolation');
  });

  it('is NOT classified retryable even though its message carries the pattern', () => {
    const err = build();
    expect(isMarkedNonRetryable(err)).toBe(true);
    expect(isRetryableTransientError(err, err.message)).toBe(false);
  });

  it('CONTROL: an UNMARKED error with the SAME message IS still retryable', () => {
    const sameMessage = build().message;
    expect(isRetryableTransientError(new Error(sameMessage), sameMessage)).toBe(true);
  });

  it('marks EVERY construction, across all four constructor arg shapes', () => {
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

describe('retryClassificationText (issue #2302)', () => {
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
    const plain = chain(1);
    expect(retryClassificationText(plain)).toBe(plain.message);

    const stamped = chain(1, { stampAt: 0 });
    expect(retryClassificationText(stamped)).toContain('conflicting conditional operation');
  });

  it('reads no FURTHER than isMarkedNonRetryable can see', () => {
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
    const unstringifiable = Object.create(null) as object;
    expect(() => String(unstringifiable)).toThrow(TypeError);

    const top = markRedactedCause(
      Object.assign(new Error('outer'), { cause: unstringifiable })
    );

    expect(() => retryClassificationText(top)).not.toThrow();
    expect(retryClassificationText(top)).toBe('outer');
  });

  it('keeps walking PAST an unstringifiable link', () => {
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
    const raw = new Error('Resource type AWS::DocDB::DBCluster cannot be modified');
    raw.name = 'UnsupportedActionException';
    const err = handleErrorWrapper('AWS::DocDB::DBCluster', 'MyCluster', raw);
    expect(err.message).not.toContain(PHRASE);
    expect(isUpdateUnsupportedError(err, 'MyCluster')).toBe(true);
  });

  it('matches the ASYNC progress-event failure by its ccErrorCode', () => {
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
    const err = new ResourceUpdateNotSupportedError(
      'AWS::Glue::Table',
      'MyTable',
      `renaming 'x' to 'does not support UPDATE' needs --replace`
    );
    expect(err.message).toContain(PHRASE);
    expect(isUpdateUnsupportedError(err, 'MyTable')).toBe(false);
  });

  it('does NOT match a typed ResourceUpdateNotSupportedError wrapping a named UnsupportedActionException', () => {
    const err = new ResourceUpdateNotSupportedError(
      'AWS::Glue::Table',
      'MyTable',
      undefined,
      ccUnsupportedActionError('AWS::Glue::Table')
    );
    expect(isUpdateUnsupportedError(err, 'MyTable')).toBe(false);
  });

  it('does NOT match the exception name quoted in a message (the unreachable half #2520 removed)', () => {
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
    const foreign = handleErrorWrapper(
      'AWS::DynamoDB::Table',
      'SomeOtherResource',
      ccUnsupportedActionError('AWS::DynamoDB::Table')
    );
    expect(isUpdateUnsupportedError(foreign, 'MyNestedStack')).toBe(false);
    expect(isUpdateUnsupportedError(foreign, 'SomeOtherResource')).toBe(true);
  });

  it('reads no prose down the chain either — a cause that quotes it does not qualify', () => {
    // Neither link may carry a logicalId, so the resource anchor cannot be what yields false.
    const causeQuotesIt = Object.assign(new Error('the replacement could not be applied'), {
      cause: new Error('Resource type AWS::DynamoDB::Table does not support UPDATE action'),
    });
    expect(isUpdateUnsupportedError(causeQuotesIt, 'MyTable')).toBe(false);
  });

  it('does NOT match the Cloud Control handler code NotUpdatable', () => {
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
    function nestedChainFromChild(childLogicalId: string): Error {
      const inner = handleErrorWrapper(
        'AWS::DynamoDB::Table',
        childLogicalId,
        ccUnsupportedActionError('AWS::DynamoDB::Table')
      );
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
      const err = nestedChainFromChild('ChildTable');
      expect(isUpdateUnsupportedError(err, 'ChildTable')).toBe(true);
    });
  });

  it('stops at the bounded depth rather than walking forever', () => {
    const raw = ccUnsupportedActionError('AWS::DocDB::DBCluster');
    // Wrappers carry no logicalId, so only the depth bound can stop the walk.
    let chain: Error = raw;
    for (let i = 0; i < 8; i++) {
      chain = Object.assign(new Error(`wrap ${i}`), { cause: chain });
    }
    expect(isUpdateUnsupportedError(chain, 'MyCluster')).toBe(false);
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
    expect(retryClassificationText(new Error('Rate exceeded'))).toBe('Rate exceeded');
    // Must be an Error: a raw string exercises the non-Error branch instead.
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
  const IN_PROGRESS =
    'The operation cannot be performed at this time. An update is in progress for resource: arn:aws:lambda:us-east-1:123456789012:function:MyStack-Fn';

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
