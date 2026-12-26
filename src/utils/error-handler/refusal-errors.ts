import { CdkdError } from './base-errors.js';

/**
 * Fn::Sub re-raises this instead of keeping `${...}`. Most are user-fixable: detect a permanent one
 * by `CrossAccountSecretRefusalError`, never by this class.
 */
export class IntrinsicResolutionRefusalError extends CdkdError {
  constructor(message: string, cause?: Error, code = 'INTRINSIC_RESOLUTION_REFUSAL') {
    super(message, code, cause);
    this.name = 'IntrinsicResolutionRefusalError';
    Object.setPrototypeOf(this, IntrinsicResolutionRefusalError.prototype);
  }
}

/**
 * A subclass so evaluateConditions re-raises it: a false condition would prune (delete) a resource
 * CloudFormation never evaluates.
 */
export class SelectOutOfBoundsRefusalError extends IntrinsicResolutionRefusalError {
  constructor(message: string) {
    super(message, undefined, 'SELECT_OUT_OF_BOUNDS');
    this.name = 'SelectOutOfBoundsRefusalError';
    Object.setPrototypeOf(this, SelectOutOfBoundsRefusalError.prototype);
  }
}

/** An Fn::Sub variable that is no string (a list, `AWS::NoValue`); re-raised like the above. */
export class SubValueRefusalError extends IntrinsicResolutionRefusalError {
  constructor(message: string) {
    super(message, undefined, 'INTRINSIC_RESOLUTION_REFUSAL_SUB_VALUE');
    this.name = 'SubValueRefusalError';
    Object.setPrototypeOf(this, SubValueRefusalError.prototype);
  }
}

/** A `Conditions` entry using what CloudFormation refuses there; re-raised like the above. */
export class ConditionSectionRefusalError extends IntrinsicResolutionRefusalError {
  constructor(message: string) {
    super(message, undefined, 'CONDITION_SECTION_REFUSAL');
    this.name = 'ConditionSectionRefusalError';
    Object.setPrototypeOf(this, ConditionSectionRefusalError.prototype);
  }
}

/**
 * Only for PERMANENT refusals: scrub records a finding and continues. User-fixable refusals must
 * not use this class.
 */
export class CrossAccountSecretRefusalError extends IntrinsicResolutionRefusalError {
  constructor(message: string, cause?: Error) {
    super(message, cause, 'INTRINSIC_RESOLUTION_REFUSAL_CROSS_ACCOUNT_SECRET');
    this.name = 'CrossAccountSecretRefusalError';
    Object.setPrototypeOf(this, CrossAccountSecretRefusalError.prototype);
  }
}

/**
 * scrub records a finding rather than refusing: the damaged record is another stack's, which the
 * user may be unable to repair.
 */
export class MalformedProducerRecordRefusalError extends IntrinsicResolutionRefusalError {
  constructor(message: string, cause?: Error) {
    super(message, cause, 'INTRINSIC_RESOLUTION_REFUSAL_MALFORMED_PRODUCER_RECORD');
    this.name = 'MalformedProducerRecordRefusalError';
    Object.setPrototypeOf(this, MalformedProducerRecordRefusalError.prototype);
  }
}

/**
 * Best-effort catches must re-raise this by class, or plaintext stays in state while scrub reports
 * clean. User-fixable.
 */
export class DynamicReferenceRegionAmbiguousError extends IntrinsicResolutionRefusalError {
  constructor(message: string, cause?: Error) {
    super(message, cause, 'DYNAMIC_REFERENCE_REGION_AMBIGUOUS');
    this.name = 'DynamicReferenceRegionAmbiguousError';
    Object.setPrototypeOf(this, DynamicReferenceRegionAmbiguousError.prototype);
  }
}
