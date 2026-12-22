import { CdkdError } from './base-errors.js';

/**
 * Fn::Sub re-raises this instead of keeping `${...}`. Not marked non-retryable here: some sites
 * can heal; the others mark at the throw.
 *    `arn:cdkd-local:...` physical id — that id starts with `arn:`, so the
 *    #1103 ARN-shape guard passes it; and the LIVE-READ refusals of issue
 *    [#3096](https://github.com/go-to-k/cdkd/issues/3096)
 *    (`refuseUnservedAttribute`, raised by the `AWS::EC2::Instance` address /
 *    DNS / zone arm, the `AWS::EC2::VPC` `DefaultSecurityGroup` arm and the
 *    `AWS::CloudFront::Distribution` `DomainName` arm when the record omits
 *    the attribute and the live read finds nothing or fails), plus the
 *    read-less `AWS::RDS::DBProxy` / `DBProxyEndpoint` `VpcId` refusal beside
 *    them — each replacing a physical id the attribute's value type can never
 *    accept; and `lookupResourceRecord`'s refusal of a state record whose
 *    `physicalId` is not a string
 *    ([#3576](https://github.com/go-to-k/cdkd/issues/3576)), which both `Ref`
 *    and `Fn::GetAtt` reach, and so both `${...}` forms; and
 *    `subListRefusal`, raised BY `resolveSub` itself for a `${...}` or a
 *    variable-map value that resolves to a list
 *    ([#3809](https://github.com/go-to-k/cdkd/issues/3809)).
 * 2. NOT reachable from it, and thrown as this class only so that "deliberate
 *    refusal" is a property of the THROW rather than of the one catch that
 *    inspects it: `resolveSplit`'s two refusals of a non-string value (#1874),
 *    `resolveSelect`'s refusal of an index that does not resolve to a
 *    non-negative integer ([#3574](https://github.com/go-to-k/cdkd/issues/3574))
 *    or is past the end of its list ({@link SelectOutOfBoundsRefusalError}),
 *    and `refuseCoercedInheritedSecret`, which refuses an already-resolved
 *    value whose type cannot be coerced. Their non-reachability has two
 *    DIFFERENT reasons, so do not collapse them: a `${...}` placeholder cannot
 *    syntactically contain an `Fn::Split` or `Fn::Select`, while
 *    `refuseCoercedInheritedSecret` runs in the
 *    nested-stack PARAMETER pre-pass, before any `Fn::Sub` is resolved. Neither
 *    changes behavior by being this class.
 * 3. PERMANENT — the one site where no user action and no re-run can make the
 *    read succeed: `resolveGetStackOutput`'s cross-account refusal to resolve a
 *    producer account's redacted dynamic reference with the consumer's
 *    credentials. It throws the SUBCLASS
 *    {@link CrossAccountSecretRefusalError} rather than this class, because
 *    every site in groups 1 and 2 is USER-FIXABLE (correct the stale
 *    placeholder ARN, deploy the producer so STS resolves, enrich the
 *    `Fn::GetAtt`, drop `--strict-getatt`, fix the malformed `Fn::Split` or
 *    `Fn::Select` index, repair the record's `physicalId`, `Fn::Join` a list
 *    before substituting it,
 *    correct the nested stack's output name, declare the nested-stack parameter
 *    `Type: String`) and a
 *    consumer that treats "permanent" as a property of the CLASS silently
 *    downgrades every one of them. `cdkd scrub`'s cross-stack pre-pass is that consumer:
 *    it records a permanent refusal as a FINDING and scrubs the rest of the
 *    stack, but must REFUSE the stack for a fixable one, since a re-run after
 *    the fix would scrub it (issue
 *    [#2133](https://github.com/go-to-k/cdkd/issues/2133) review). Match on the
 *    subclass, never on this class.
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
