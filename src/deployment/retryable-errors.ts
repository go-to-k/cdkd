/**
 * Must stay a graph leaf: the only import outside `retryable-errors/` is the zero-import
 * `aws-failure-text.ts`.
 */
export { DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS } from './retryable-errors/dependent-release.js';
export {
  IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS,
  RESOURCE_POLICY_PRINCIPAL_PATTERNS,
  NAME_COOLDOWN_ERROR_MESSAGE_PATTERNS,
  RETRYABLE_ERROR_MESSAGE_PATTERNS,
  RETRYABLE_HTTP_STATUS_CODES,
} from './retryable-errors/patterns.js';
export {
  THROTTLING_ERROR_NAMES,
  markRedactedCause,
  wrapMaskedAwsError,
  hasRedactedCause,
  markNonRetryable,
  isMarkedNonRetryable,
  markRefusedForGood,
  isMarkedRefusedForGood,
  isThrottlingError,
} from './retryable-errors/marks.js';
export {
  TRANSIENT_SERVER_ERROR_STATUS_CODES,
  isTransientServerError,
  isAmbiguousCcHandlerErrorCode,
  isAmbiguousOutcomeError,
  type RetryClassificationSignals,
  describeRetryClassificationSignals,
  formatRetryClassificationSignals,
  isRetryableDeleteFailure,
  isCcHandlerDenial,
  isCcHandlerThrottlingError,
  isThrottleRefusal,
  isRetryableTransientError,
  retryClassificationText,
  isIamPropagationError,
  isFreshRoleRefusalError,
  isResourcePolicyPrincipalError,
  isExplicitDenyError,
  explicitDenyPolicyKind,
} from './retryable-errors/transient.js';
export {
  isNameCollisionError,
  relayedNameCollision,
  NAME_COLLISION_ERROR_NAMES,
  markNameCollision,
  markReplayMayCollide,
  hasReplayMayCollide,
  isNameCollisionErrorFrom,
  isReplayedNameCollisionFrom,
  isNameCooldownError,
  isRecreateRetryableError,
} from './retryable-errors/name-collision.js';
export {
  CC_UNSUPPORTED_ACTION_ERROR_NAME,
  isUpdateUnsupportedError,
} from './retryable-errors/update-unsupported.js';
