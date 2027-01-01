import {
  RESOURCE_POLICY_PRINCIPAL_PATTERNS,
  TEST_DELIVERY_ROLE_PATTERNS,
} from './fresh-role-patterns.js';

export { RESOURCE_POLICY_PRINCIPAL_PATTERNS };

/**
 * IAM-propagation errors, retried on a dense sub-second schedule; other transient errors go in the
 * OTHER list.
 */
export const IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS: readonly string[] = [
  'cannot be assumed',
  'Firehose is unable to assume role',
  'Ensure that the provided IAM role associated with firehose is not deleted',
  'AWS IoT (iot.amazonaws.com) is unable to assume role',
  'DataSync service was unable to perform sts:AssumeRole',
  'DataSync location access test failed',
  'Budgets permission required to assume [ExecutionRole',
  'The selected IAM role does not have permission to perform one or more of the requested actions',
  'is unable to assume provided role',
  'is unable to assume the role',
  // Keep `(Service:`: only AWS services add it; the bare sentence is also cdkd's own expired
  // credentials, which must fail fast.
  'security token included in the request is invalid. (Service:',
  'Received Exception while reading from provided stream. The security token included in the request is invalid',
  'role defined for the function',
  // Also matches explicit-deny wording; isExplicitDenyError must veto that before this table is
  // consulted.
  'not authorized to perform',
  'execution role',
  'trust policy',
  'Role validation failed',
  'does not have required permissions',
  'Trusted Entity',
  'Invalid principal in policy',
  'Verify in IAM that the role has adequate trust relationships',
  'Verify in IAM that the role has adequate permissions',
  'The user with name',
  'Policy Error: PrincipalNotFound',
  'Invalid value for the parameter Policy',
  'required permissions for: ENHANCED_MONITORING',
  'Caught ServiceAccessDeniedException',
  "The operator role is invalid or doesn't have sufficient permissions",
  // Keep narrow to this one action; do not widen to every `ec2:` action.
  "doesn't have permission to perform ec2:DescribeSecurityGroups",
  // Entries here also affect delete retries, and isTerminalDeleteFailure reads a match inverted
  // (non-terminal).
  'One or more security group IDs are invalid',
  // Anchor only on this clause: the EC2 "unauthorized operation" prefix would also match other
  // services' authorization failures.
  'due to invalid ConnectorOperatorRole permissions',
  'permissions required to assume the role',
  // Match on message text: the Cognito provider passes on only error.message, so an error-name
  // anchor never fires.
  'does not have a trust relationship allowing',
  'does not have permission to publish with SNS',
  'authorized to assume the provided role',
  // Looks like a permanent misconfiguration, but AWS also returns it while the role's grants are
  // still propagating.
  'not authorized to access the Log Destination',
  'is not authorized to create managed-rule',
  'Could not execute the lambda function. Make sure you have given CloudWatch Logs permission',
  'Cannot access stream',
  'Please ensure the role can perform',
  'KMS key is invalid for CreateGrant',
  'Policy contains a statement with one or more invalid principals',
  ...RESOURCE_POLICY_PRINCIPAL_PATTERNS,
  'Invalid IAM Instance Profile',
  'Invalid IamInstanceProfile',
  'Invalid InstanceProfile',
  'Failed to authorize instance profile',
  'is not a valid role to allow SNS',
  // Keep `(Service: Ecs,`: the bare sentence is also cdkd's own invalid credentials, which must
  // fail fast.
  'Could not assume the infrastructure role',
  'AWS was not able to validate the provided access credentials (Service: Ecs,',
  ...TEST_DELIVERY_ROLE_PATTERNS,
];

const OTHER_TRANSIENT_ERROR_MESSAGE_PATTERNS: readonly string[] = [
  'currently in the following state: Pending',
  "currently in the following state: 'Pending'",
  'has dependencies and cannot be deleted',
  "can't be deleted since it has",
  'DependencyViolation',
  'does not exist',
  'Schema is currently being altered',
  'scheduled for deletion',
  'Could not deliver test message',
  'concurrent update operation',
  // Match the message, not ResourceConflictException: Lambda uses that name for name collisions
  // too.
  'An update is in progress for resource',
  // Match the message, not ResourceInUseException: that name also covers create-already-exists
  // conflicts.
  'because it is in use',
  // AWS throttles with "Rate exceeded" as HTTP 400, not 429, so the status-code check misses it.
  'Rate exceeded',

  'is marked disabled for mutation',
  'A conflicting operation is currently in progress against this resource',

  'There is an operation running on the Cluster',
  'Unable to complete operation due to concurrent modification',
  // Match the message, not ConflictException: API Gateway also uses that name for "already
  // exists".
  'Another Deployment is in progress for rest api',
  // Do not match on HTTP 409: EventBridge also returns it for permanent dependency refusals.
  'This resource was modified concurrently',
  // The anchor starts after the apostrophe because AWS sends a curly one.
  'retrieve the resource that you requested. Retry your request',
];

/**
 * Only for names held by an in-flight delete; never add messages AWS also returns for a live
 * resource or a days-long hold.
 */
export const NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS: readonly string[] = [
  'QueueDeletedRecently',
  'wait 60 seconds',
  'StateMachineDeleting',
  'State Machine is being deleted',
  'conflicting conditional operation',
];

export const RETRYABLE_ERROR_MESSAGE_PATTERNS: readonly string[] = [
  ...IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS,
  ...OTHER_TRANSIENT_ERROR_MESSAGE_PATTERNS,
  ...NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS,
];

export const RETRYABLE_HTTP_STATUS_CODES: ReadonlySet<number> = new Set([429, 503]);
