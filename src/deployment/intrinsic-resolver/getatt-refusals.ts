import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { describeAwsFailure, verbosePointerSentence } from '../../utils/aws-failure-text.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { displayMasked, logOperand } from './masking-display.js';
import { displaySafe } from '../../utils/display-safe.js';
import { IntrinsicResolutionRefusalError } from '../../utils/error-handler.js';
import { type ResolverContext, quotedRender } from './support.js';
import { markNonRetryable } from '../retryable-errors.js';
import type { ResourceState } from '../../types/state.js';
import { StaleAttributeMissSignal } from '../stale-attribute-heal.js';
import { noteAttributeSecrecy } from './getatt/secrecy.js';
import { getPropertyCoverage } from '../../provisioning/property-coverage.js';
import { isUnexposedRecordedIdentity } from '../unexposed-identity-attribute.js';
import {
  isAttributeOutsideSchema,
  isUnlistedWritableAttribute,
  recordedWritableValue,
} from '../getatt-schema-attributes.js';
import {
  healWithheld,
  staleRecordRemedy,
  unenrichedRemedy,
  withheldRemedy,
} from './getatt-heal.js';

/**
 * Refuse an attribute the state record omits and a live read could not
 * serve (issue [#3096](https://github.com/go-to-k/cdkd/issues/3096)).
 *
 * The arms that call this all share one shape: the provider recorded no
 * value because AWS had not assigned one yet or the read-back failed (issue
 * #3077 made the key ABSENT rather than `''`), the resolver re-reads it
 * live, and the read finds nothing — or fails. Before #3096 every such arm
 * answered the PHYSICAL ID: an `i-...` where an IP address or a DNS name
 * belongs, a `vpc-...` in a security-group slot, a distribution id where a
 * hostname belongs, a proxy name in a `VpcId` position. Loud only where AWS
 * rejects the shape; an Output, an export or a free-text property carried it
 * silently. The security group `VpcId` arm (issue #3097) joined with the
 * opposite pre-fix defect — it answered `undefined`, which `Fn::Join`
 * renders `'undefined'` — and takes the same refusal. The physical id can
 * never be the value for these attributes, so the honest answer is a
 * refusal naming the resource, the attribute, what was observed and the
 * remedy.
 *
 * DELIBERATELY NOT `markNonRetryable`, unlike every other refusal in this
 * file but the unknown-account guard: the verdict is TIME-DEPENDENT. A
 * `pending` instance settles seconds later, and a failed describe can
 * succeed on the next attempt, so cdkd must not DECLARE it terminal — the
 * marker is that declaration, and `withRetry` honours it ahead of every
 * classifier. Leaving it off promises no retry: `isRetryableTransientError`
 * reads throttle names and HTTP statuses off the `cause` chain — which this
 * refusal deliberately does not carry, see below — and everything else by
 * message substring, and this message matches nothing on its own. So the
 * nested-stack replay (`NestedStackProvider.create` runs the child deploy
 * inside the parent's `withRetry`) re-runs the child only when an
 * interpolated hole happens to carry a pattern — the `logicalId` (the #1838
 * hazard: `DependencyViolation` and two other bare words), or the error
 * CLASS name `describeFailureObserved` puts in `observed`, which none of
 * the EC2 describes raises (the Cloud Map `GetNamespace` read, issue #4077,
 * can: its throttle `RequestLimitExceeded` is a retryable name, and a retry
 * is what a throttled read wants) — and then re-describes and can heal.
 * Measured, not designed: the unknown-account guard sits in exactly the
 * same place. Threading a sanitized SDK error as `cause` so a throttled
 * describe classifies as transient was considered and left out — a
 * `CdkdError`'s `cause` is rendered at default verbosity by `formatError`
 * (`Caused by:`), so the clone would need its own fence. What the
 * refusal does at each consumer: a resource property fails the resource; a
 * stack Output is caught per-output by `DeployEngine.
 * handleOutputResolutionFailure`, skipped and recorded in `skippedOutputs`
 * (#2740), then re-resolved on the next deploy; an `Fn::Sub` re-raises it
 * (#1740); a `Conditions` entry still absorbs it to `false`
 * (`evaluateConditions`).
 *
 * `observed` and `remedy` are cdkd-authored sentences built by the caller
 * from an instance STATE name, an error CLASS name or a fixed phrase — never
 * AWS's raw message, which `describeFailureObserved` keeps at debug (the
 * per-reader rule in `.claude/rules/provider-resource-identity.md`: a
 * denied describe quotes the caller's account, role and session).
 */
export function refuseUnservedAttribute(
  resolver: IntrinsicFunctionResolver,
  site: {
    logicalId: string;
    attributeName: string;
    resourceType: string;
    physicalId: string;
    context: ResolverContext;
    observed: string;
    remedy: string;
  }
): never {
  const { logicalId, attributeName, resourceType, physicalId, context, observed, remedy } = site;
  // not-in-class(observed): a cdkd-authored sentence built from an AWS state name or an error CLASS name; the raw AWS text stays at debug.
  // not-in-class(remedy): a cdkd-authored literal chosen by the calling arm.
  //
  // The type through the builder (issue #3441). Every CURRENT caller sits
  // behind a `resourceType === '<literal>'` test, but this helper gates on
  // nothing itself, so leaving it raw would make its safety a property of
  // every future caller.
  throw new IntrinsicResolutionRefusalError(
    `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${displayMasked(resolver, resourceType, context)}: ` +
      `${observed}. The physical id ${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }), '"')} is not a usable ` +
      `${displayMasked(resolver, attributeName, context)}, so cdkd refuses to substitute it. ${remedy}`
  );
}

/**
 * Refuse a CloudFormation attribute cdkd cannot BUILD and the state record
 * does not hold (issue [#4077](https://github.com/go-to-k/cdkd/issues/4077)).
 *
 * These arms used to answer `undefined`. CloudFormation answers the real
 * value, so no value cdkd could substitute is correct, and `undefined` was
 * the worst of them: a resource property dropped the key silently, a
 * `Fn::Join` / `Fn::Sub` rendered the text `undefined` into the value it
 * sent to AWS, and a stack Output was skipped without a warning. A refusal
 * takes the per-site outcome every other refusal gets (resource fails,
 * Output warns and skips or fails under `--strict-getatt`, `Fn::Sub`
 * re-raises, `Conditions` absorb it).
 *
 * Reached only after the #1852 heal settled (every caller runs
 * `healBeforeConstructing` first), so the remedy is worded from its
 * outcome. Marked non-retryable: the verdict is the record plus the heal's
 * memoized outcome, which a retry cannot change, and the message
 * interpolates the template's logical id.
 */
export function refuseUnconstructibleAttribute(
  resolver: IntrinsicFunctionResolver,
  site: {
    logicalId: string;
    attributeName: string;
    resourceType: string;
    context: ResolverContext;
    why: string;
    /**
     * Replaces the stale-record remedy when the heal COMPLETED without the
     * value (`read`, or `not-attempted` for a record this deploy wrote): the
     * arm then knows the likelier cause better than "re-record it" does.
     */
    remedyWhenHealCompleted?: string;
  }
): never {
  const { logicalId, attributeName, resourceType, context, why, remedyWhenHealCompleted } = site;
  const healOutcome =
    context.staleAttributeHeal?.phase === 'settled'
      ? context.staleAttributeHeal.outcome
      : undefined;
  const healCompleted =
    (healOutcome?.kind === 'read' && (healOutcome.withheldKeys?.length ?? 0) === 0) ||
    healOutcome?.kind === 'not-attempted';
  const remedy =
    remedyWhenHealCompleted !== undefined && healCompleted
      ? remedyWhenHealCompleted
      : staleRecordRemedy(resolver, healOutcome, context);
  // not-in-class(why): a cdkd-authored literal chosen by the calling arm.
  // not-in-class(remedy): a cdkd-authored literal, or `staleRecordRemedy`'s cdkd-authored sentence.
  throw markNonRetryable(
    new IntrinsicResolutionRefusalError(
      `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${displayMasked(resolver, resourceType, context)}: ` +
        `the state record holds no value for it and ${why}, so cdkd refuses to substitute ` +
        `one. ${remedy}`
    )
  );
}

/**
 * Refuse an `Fn::GetAtt` naming an attribute the CloudFormation schema does
 * not define for the type (issue
 * [#4077](https://github.com/go-to-k/cdkd/issues/4077)). CloudFormation
 * rejects such a template at validation, before anything is created; cdkd
 * refuses the reference. Marked non-retryable: the verdict is the template.
 */
export function refuseUndefinedAttribute(
  resolver: IntrinsicFunctionResolver,
  site: {
    logicalId: string;
    attributeName: string;
    resourceType: string;
    context: ResolverContext;
    defined: string;
  }
): never {
  const { logicalId, attributeName, resourceType, context, defined } = site;
  // not-in-class(defined): a cdkd-authored list of the type's schema attributes, a literal at every call site.
  throw markNonRetryable(
    new IntrinsicResolutionRefusalError(
      `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${displayMasked(resolver, resourceType, context)}: ` +
        `CloudFormation defines no such attribute for this type (its attributes: ${defined}), ` +
        `and rejects the template. Reference one of those attributes instead.`
    )
  );
}

/**
 * The `observed` clause of {@link refuseUnservedAttribute} for a live read
 * that THREW: names the read and the error's CLASS at default verbosity and
 * puts AWS's own text behind `--verbose`, since a denied describe quotes the
 * caller's account, role and session into its message.
 */
export function describeFailureObserved(
  resolver: IntrinsicFunctionResolver,
  read: string,
  err: unknown,
  context?: ResolverContext
): string {
  // `displaySafe` rather than `stripControlChars`: the latter keeps
  // `U+2028` / `U+2029`, which a terminal renders as a line break (the
  // `error-handler/format.ts` `formatError` rule). An SDK error name is ASCII.
  // Slice THEN trim, so a cut at a space leaves no trailing one; a name
  // with no ASCII in it (a hand-rolled mock — SDK names are ASCII) blanks
  // to nothing, and `Error` is the honest class to print then.
  // A non-`Error` throw (a string, a rejected plain object) has no class
  // to name: `Error` is the honest word, not `typeof err`.
  const name =
    displaySafe(err instanceof Error && err.name ? err.name : 'Error', { asciiOnly: true })
      .slice(0, 64)
      .trim() || 'Error';
  // The HTTP status, when the SDK attached one, tells an operator apart a
  // denial (403) from a throttle (429 / 503) without `--verbose`; a network
  // failure carries a generic `Error` name and no status at all.
  const status = (err as { $metadata?: { httpStatusCode?: unknown } } | null)?.$metadata
    ?.httpStatusCode;
  const errorClass =
    typeof status === 'number' && Number.isInteger(status) ? `${name}, HTTP ${status}` : name;
  // not-in-class(read): the AWS API name the calling arm issued, a literal at every call site.
  // not-in-class(errorClass): the thrown error's CLASS name plus its numeric HTTP status, bounded and display-safe; the message is masked beside it.
  resolver.logger.debug(
    `${read} failed (${errorClass}): ${logOperand(resolver, describeAwsFailure(err).detail, context, { render: 'plain' })}`
  );
  return verbosePointerSentence()
    ? `${read} failed (${errorClass}); re-run with --verbose for the AWS error text`
    : `${read} failed (${errorClass}); the AWS error text is in the debug output above`;
}

/**
 * go-to-k/cdkd#6242: the attribute is a member of the type's
 * `primaryIdentifier`. The fallback keeps serving such an attribute exactly
 * as before this guard existed — an SDK provider's physical id is, for
 * nearly every type, that identifier or one member of it (an API Gateway
 * child's `ResourceId`, an ApiGatewayV2 `IntegrationId`), and a record
 * `import()` wrote may hold no copy of it — so the guard never refuses what
 * it served correctly. The one exclusion is a type whose physical id is
 * provably NOT its identifier.
 */
export function isPhysicalIdIdentifier(
  resourceType: string,
  primaryIdentifier: ReadonlySet<string>,
  attribute: string
): boolean {
  if (IDENTIFIER_NOT_PHYSICAL_ID_TYPES.has(resourceType)) return false;
  return primaryIdentifier.has(attribute);
}

/**
 * Types whose cdkd physical id is not their CloudFormation `primaryIdentifier`:
 * `AWS::CodeCommit::Repository` records the repository NAME
 * (`codecommit-repository/create.ts`), while its identifier is `RepositoryId`.
 * `AWS::EC2::VPCGatewayAttachment` records `<gatewayId>|<vpcId>`, while its
 * identifier's `AttachmentType` is `IGW` / `VGW` (go-to-k/cdkd#7009).
 * `AWS::EC2::Route` records `<routeTableId>|<destination>`, while its
 * identifier's read-only `CidrBlock` is the destination alone (go-to-k/cdkd#8241).
 *
 * `scripts/gen-sdk-attr-coverage.ts` reads this set and lists every identifier
 * member the fallback still serves; a multi-member identifier there fails
 * `tests/unit/deployment/getatt-served-identifier-population-8241.test.ts`.
 */
const IDENTIFIER_NOT_PHYSICAL_ID_TYPES: ReadonlySet<string> = new Set([
  'AWS::CodeCommit::Repository',
  'AWS::EC2::Route',
  'AWS::EC2::VPCGatewayAttachment',
]);

/**
 * `Arn`, or the type's own `<Type>Arn` / `<Type>ARN` (`TopicArn`,
 * `TableBucketARN`): the resource's own ARN, which an ARN physical id is. Not
 * another resource's ARN it carries (CloudTrail's `SnsTopicArn`).
 */
export function isOwnArnAttribute(resourceType: string, attributeName: string): boolean {
  const typeName = resourceType.split('::').pop() ?? '';
  const lower = attributeName.toLowerCase();
  return lower === 'arn' || lower === `${typeName.toLowerCase()}arn`;
}

/**
 * Schema read-only attributes CloudFormation itself rejects in `Fn::GetAtt`.
 * At change-set validation in us-east-1, CloudFormation rejected the handle,
 * IAM and nested stack attributes (#6242, 2026-11-14) and the listener
 * certificate Id (#8329, 2026-12-15), and the wait condition and record set
 * group Id (#8625, 2026-12-18). Dotted `Outputs.<Key>` works.
 * For DocDB it accepted the change set but rejected the output on execution
 * (#8329, us-east-1, 2026-12-15). Re-measure this case by executing the
 * change set, since successful change-set creation alone cannot prove it.
 *
 * cfn-verdict: getatt-cfn-rejected-attributes (dated in scripts/cfn-verdicts.ts, #8006)
 */
export const CFN_REJECTED_GETATT_ATTRIBUTES: ReadonlySet<string> = new Set([
  'AWS::CloudFormation::WaitCondition.Id',
  'AWS::CloudFormation::WaitConditionHandle.Id',
  'AWS::DocDB::DBCluster.Id',
  'AWS::ElasticLoadBalancingV2::ListenerCertificate.Id',
  'AWS::IAM::UserToGroupAddition.Id',
  'AWS::Route53::RecordSetGroup.Id',
  'AWS::CloudFormation::Stack.ChangeSetId',
  'AWS::CloudFormation::Stack.CreationTime',
  'AWS::CloudFormation::Stack.LastUpdateTime',
  'AWS::CloudFormation::Stack.Outputs',
  'AWS::CloudFormation::Stack.ParentId',
  'AWS::CloudFormation::Stack.RootId',
  'AWS::CloudFormation::Stack.StackId',
  'AWS::CloudFormation::Stack.StackStatus',
]);

/**
 * Measured in us-east-1 on paired CloudFormation and cdkd deployments:
 * each attribute equals the resource's own `Ref` on each stack (#6242,
 * 2026-11-14, the four EC2 types in #8329, 2026-12-15, and `AWS::IAM::Policy`
 * in #8625, 2026-12-18, whose `Ref` is cdkd's policy name, kept by maintainer
 * decision). Generated IDs can differ between stacks. See `guardedPhysicalIdFallback` for the
 * separate Cloud Control, identifier and ARN cases. A schema identifier
 * which CloudFormation rejects belongs in the refusal set above even if its
 * value appears to match `Ref` on a cdkd deployment.
 */
export const PHYSICAL_ID_ATTRIBUTES: ReadonlySet<string> = new Set([
  'AWS::ApiGateway::Account.Id',
  'AWS::Budgets::Budget.Id',
  'AWS::EC2::NetworkAclEntry.Id',
  'AWS::EC2::SecurityGroup.Id',
  'AWS::EC2::SubnetRouteTableAssociation.Id',
  'AWS::EC2::VPNGatewayRoutePropagation.Id',
  'AWS::EFS::MountTarget.Id',
  'AWS::IAM::Policy.Id',
  'AWS::SQS::QueuePolicy.Id',
]);

/**
 * Shared unknown-attribute physicalId fallback (issues #1106 / #1111).
 *
 * Applied by BOTH the final unknown-type fallback of
 * `constructAttribute` and every per-type handler's
 * `default:`-for-an-unknown-attribute branch:
 *
 * - An attribute name ending in `Arn` / `ARN` whose fallback value is not
 *   ARN-shaped (or ending in `Url` / `URL` whose fallback is not an http(s) URL)
 *   cannot be what CloudFormation would return — hard-fail. The #1103
 *   incident shipped four resource NAMES into stack Outputs where ARNs
 *   were requested, with a green deploy. A physicalId that already IS an
 *   ARN / URL passes the shape check and remains a valid fallback.
 * - Under `--strict-getatt`, EVERY unknown-attribute fallback (any
 *   suffix) is a hard error.
 * - Otherwise: `Alias` / `Endpoint` and every other suffix keep the
 *   warn-and-return behavior (an alias or endpoint is
 *   shape-indistinguishable from a plain name, so a hard-fail there
 *   would risk failing correct deploys — false positives are
 *   unacceptable). Each warn-and-return increments the per-run fallback
 *   counter surfaced in the deploy summary.
 *
 * A `return physicalId` that is the CORRECT value for a KNOWN attribute
 * (e.g. `AWS::KMS::Key.KeyId`, `AWS::SNS::Topic.TopicName`) must NOT
 * route through this helper — those are explicit `case`s in the
 * per-type handlers.
 */
export function guardedPhysicalIdFallback(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  attributeName: string,
  resourceType: string,
  physicalId: string,
  // Issue [#2827](https://github.com/go-to-k/cdkd/issues/2827) review round 2.
  // `attributeName` here is `resolveGetAtt`'s `resolvedAttributeName` — the
  // SAME binding masked at the type refusal, the nested-stack refusal and the
  // success line — and this helper is the `default:` arm of 38 `Fn::GetAtt`
  // call sites, so it is the most reachable interpolation of it in the file.
  // It took no `context` and therefore had nothing to mask against; its only
  // caller has had one since this PR renamed `_context`.
  context?: ResolverContext
): unknown {
  // Issue #1852: under the heal wrapper's PROBE context, do not decide — the
  // record may simply be stale, and the wrapper re-reads it before any
  // verdict. Raised before the shape test on purpose: the warn-and-return
  // arm below serves a wrong value just as the refusal serves none.
  // go-to-k/cdkd#8715: a writable schema property of a resource cdkd's SDK
  // provider created answers the property's value, as under CloudFormation:
  // served from the record before any verdict (a Cloud Control record holds
  // the whole model in its attributes, served before this helper).
  {
    const own =
      context?.resources !== undefined && Object.hasOwn(context.resources, logicalId)
        ? context.resources[logicalId]
        : undefined;
    const readOnly = getPropertyCoverage(resourceType)?.readOnly;
    const served =
      own?.provisionedBy !== 'cc-api' && readOnly !== undefined
        ? recordedWritableValue(resourceType, attributeName, readOnly, own)
        : undefined;
    // Through the same secrecy note as every attribute read (secret-named,
    // credential and NoEcho recordings) before it reaches a reader or a log.
    if (served !== undefined && served !== 'absent') {
      return context === undefined
        ? served.value
        : noteAttributeSecrecy(resolver, logicalId, attributeName, served.value, context);
    }
  }
  if (context?.staleAttributeHeal?.phase === 'probe') throw new StaleAttributeMissSignal();
  const healOutcome =
    context?.staleAttributeHeal?.phase === 'settled'
      ? context.staleAttributeHeal.outcome
      : undefined;
  // `read` = the provider's own read-back reports no such attribute, which is
  // what "not enriched" means; `not-attempted` / no healer = nothing says
  // otherwise. Only a FAILED or NOT-FOUND read makes that sentence a guess.
  const recordMayBeStale = healOutcome?.kind === 'failed' || healOutcome?.kind === 'not-found';
  // Every path below renders the type, and this helper is where a type NO
  // routing table matched lands (the final `default` of
  // `constructAttribute`), so it is arbitrary template text: through the
  // builder once, for all four renders (issue #3441).
  const loggedType = displayMasked(resolver, resourceType, context);
  // Both spellings (go-to-k/cdkd#6268): CloudFormation names several
  // attributes `*ARN` / `*URL` (`AutoScalingGroupARN`, `ResourceARN`,
  // `ProviderURL`, `EndpointURL`), and a name or id physical id is no more
  // their value than an `*Arn` one's.
  const expectsArnShape = /(?:Arn|ARN)$/.test(attributeName) && !physicalId.startsWith('arn:');
  const expectsUrlShape = /(?:Url|URL)$/.test(attributeName) && !/^https?:\/\//.test(physicalId);
  if (expectsArnShape || expectsUrlShape) {
    const expectedShape = expectsArnShape ? 'an ARN (arn:...)' : 'a URL (http(s)://...)';
    // Terminal (issue #1838 / #1874 review): the verdict is a function of the
    // ATTRIBUTE NAME's suffix, the already-created resource's physical id, and
    // the static "this type is not enriched" fact — none of which a retry
    // changes. Marked because the message interpolates `logicalId`; see
    // `rejectPlaceholderArnAttribute` for the full reasoning.
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${loggedType}: ` +
          (recordMayBeStale
            ? `the state record holds no value for it, and the physical ID `
            : `attributes are not enriched for this resource type, and the physical ID `) +
          `fallback ${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }), '"')} is not ${expectedShape}. CloudFormation would return ` +
          `a different value here, so falling back to the physical ID would silently ` +
          `produce a wrong value (e.g. in stack Outputs). ` +
          (recordMayBeStale
            ? staleRecordRemedy(resolver, healOutcome, context)
            : unenrichedRemedy(resolver, resourceType, attributeName, healOutcome, context))
      )
    );
  }
  if (resolver.strictGetAtt) {
    // Terminal (issue #1838 / #1874 review): the verdict is a CLI FLAG plus
    // the same static enrichment fact. A flag cannot change mid-deploy, so no
    // retry of this resolution can ever take a different branch.
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${loggedType}: ` +
          (recordMayBeStale
            ? `the state record holds no value for it, and --strict-getatt `
            : `attributes are not enriched for this resource type, and --strict-getatt `) +
          `rejects the physical ID fallback ${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }), '"')} (which may not be the value ` +
          `CloudFormation would return). Drop --strict-getatt to fall back with a warning. ` +
          (recordMayBeStale
            ? staleRecordRemedy(resolver, healOutcome, context)
            : unenrichedRemedy(resolver, resourceType, attributeName, healOutcome, context))
      )
    );
  }
  // go-to-k/cdkd#8706: a name the type's schema does not declare is no
  // attribute at all: a CloudFormation deploy of the template stops at it, and
  // the physical id was served with a green one (`[Instance, PrimaryNetworkInterfaceId]` gave the
  // instance id to a traffic mirror target). Refused on either route, after the
  // heal (a record or a re-read may still hold a name an older schema had)
  // and the two refusals above. Template validation, so no ledger row.
  if (isAttributeOutsideSchema(resourceType, attributeName)) {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${loggedType}: ` +
          `the type's schema declares no property ${displayMasked(resolver, attributeName, context)} (a CloudFormation deploy stops with ` +
          `"Requested attribute ... does not exist in schema"), and the physical ID is not its value. ` +
          `Read an attribute the type declares, or use Ref.`
      )
    );
  }
  // go-to-k/cdkd#6242: an attribute CloudFormation DEFINES (a read-only
  // property of the type's schema) that an SDK provider's record cannot
  // answer is refused, not served as the physical id: measured against
  // CloudFormation across 60 such attributes, the physical id was the wrong
  // value for all but `PHYSICAL_ID_ATTRIBUTES`. A Cloud Control record keeps
  // the warning (it records the whole model, and its identifier often IS the
  // value), as does an `*Arn` attribute whose physical id is an ARN.
  // The type's own identifier (a `primaryIdentifier` member, which the
  // physical id holds) and its own ARN on an ARN physical id keep the warning
  // too: there the physical id is the value.
  const topAttribute = attributeName.split('.')[0] ?? attributeName;
  // `Object.hasOwn`: `logicalId` is template text, and a plain read would
  // serve `Object.prototype` members for `constructor` / `__proto__`.
  const resources = context?.resources;
  const record =
    resources !== undefined && Object.hasOwn(resources, logicalId)
      ? resources[logicalId]
      : undefined;
  const coverage = getPropertyCoverage(resourceType);
  // go-to-k/cdkd#8706: a writable schema property the specification does not
  // list as an attribute (`AWS::EC2::Instance` `ImageId`) too: CloudFormation
  // answers the property's value there, never the physical id.
  if (
    record?.provisionedBy !== 'cc-api' &&
    coverage !== undefined &&
    (coverage.readOnly.has(topAttribute) ||
      isUnlistedWritableAttribute(resourceType, topAttribute, coverage.readOnly)) &&
    !isPhysicalIdIdentifier(resourceType, coverage.primaryIdentifier, topAttribute) &&
    !PHYSICAL_ID_ATTRIBUTES.has(`${resourceType}.${attributeName}`) &&
    !(isOwnArnAttribute(resourceType, attributeName) && physicalId.startsWith('arn:'))
  ) {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${loggedType}: ` +
          (recordMayBeStale
            ? `the state record holds no value for it, and its physical ID `
            : healOutcome?.kind === 'read'
              ? `the provider's re-read of the resource reports no value for it (one still creating has none yet), and its physical ID `
              : `cdkd does not record it for this resource type, and its physical ID `) +
          `${quotedRender(logOperand(resolver, displayPhysicalId(resourceType, physicalId), context, { render: 'plain' }), '"')} is not the value CloudFormation returns, ` +
          `so serving it would silently produce a wrong value. ` +
          (recordMayBeStale
            ? staleRecordRemedy(resolver, healOutcome, context)
            : unenrichedRemedy(resolver, resourceType, attributeName, healOutcome, context))
      )
    );
  }
  resolver.physicalIdFallbackCount++;
  if (recordMayBeStale) {
    // The same warn-and-return as below, but the "unknown attribute" wording
    // would be a guess: the record may simply be stale and the re-read that
    // would have said so did not complete. Say what was observed instead.
    resolver.logger.warn(
      `The state record for ${displayMasked(resolver, logicalId, context)} (${loggedType}) holds no ` +
        `${displayMasked(resolver, attributeName, context)}, returning physical ID. ` +
        staleRecordRemedy(resolver, healOutcome, context)
    );
    return physicalId;
  }
  // DEFAULT VERBOSITY, and the most reachable of the three (issue #2827
  // review round 2): the two throws above need a shape mismatch or a flag,
  // this fires on every unenriched attribute.
  // A value the re-read reported but cdkd WITHHELD as masked is not an
  // "unknown attribute" the user can do nothing about: name the permission.
  const withheld =
    healOutcome?.kind === 'read' && healWithheld(resolver, healOutcome, attributeName)
      ? `. ${withheldRemedy(resolver, context)}`
      : '';
  resolver.logger.warn(
    `Unknown attribute ${displayMasked(resolver, attributeName, context)} for resource type ${loggedType}, returning physical ID${withheld}`
  );
  return physicalId;
}

/**
 * The endpoint attribute an ElastiCache cache cluster's engine does not have
 * (go-to-k/cdkd#6242, maintainer decision): `RedisEndpoint` on a Memcached
 * cluster, `ConfigurationEndpoint` on a Redis / Valkey one — whole or dotted.
 * CloudFormation answers `{"Address": "", "Port": ""}` for both (measured
 * us-east-1, 2026-11-14); cdkd refuses rather than serve an empty value. The
 * check reads the cluster's recorded `Engine`, so it also covers a Memcached
 * record written before this change, which holds the node endpoint under
 * `RedisEndpoint.*`. A record with no string `Engine` gets no verdict:
 * CloudFormation requires `Engine`, so only a hand-edited state lands there,
 * and the attribute then resolves (or heals) as any other.
 */
function endpointTheEngineLacks(
  resource: ResourceState,
  attributeName: string
): string | undefined {
  if (resource.resourceType !== 'AWS::ElastiCache::CacheCluster') return undefined;
  const engine = resource.properties?.['Engine'];
  if (typeof engine !== 'string') return undefined;
  const top = attributeName.split('.')[0];
  const isMemcached = engine.toLowerCase() === 'memcached';
  if (top === 'RedisEndpoint' && isMemcached) return 'RedisEndpoint';
  if (top === 'ConfigurationEndpoint' && !isMemcached) return 'ConfigurationEndpoint';
  return undefined;
}

/** Throw the refusal {@link endpointTheEngineLacks} names, if any. */
export function refuseEndpointTheEngineLacks(
  resolver: IntrinsicFunctionResolver,
  resource: ResourceState,
  logicalId: string,
  attributeName: string,
  context: ResolverContext | undefined
): void {
  const lacking = endpointTheEngineLacks(resource, attributeName);
  if (lacking === undefined) return;
  const engine = String(resource.properties?.['Engine']);
  const other = lacking === 'RedisEndpoint' ? 'ConfigurationEndpoint' : 'RedisEndpoint';
  // `markNonRetryable`: the verdict is read off the recorded Engine, which no
  // retry of this deploy changes, and the message interpolates template text.
  throw markNonRetryable(
    new IntrinsicResolutionRefusalError(
      `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ` +
        `${displayMasked(resolver, attributeName, context)}]: the cache cluster's engine is ` +
        `${logOperand(resolver, engine, context, { render: 'plain' })}, which has no ${lacking}. CloudFormation answers an ` +
        `empty Address and Port for it; cdkd refuses instead of passing an empty endpoint on. ` +
        `Reference ${other} instead.`
    )
  );
}

/**
 * CloudFormation rejects these independently of the recorded value. Both
 * `cdkd orphan` and the resolver must check before reading any attributes
 * or trying to heal a stale record. Dropping `--strict-getatt` cannot help.
 */
export function isRejectedGetAtt(resourceType: string, attributeName: string): boolean {
  // cfn-verdict: getatt-cfn-rejected-attributes (dated in scripts/cfn-verdicts.ts, #8006)
  return CFN_REJECTED_GETATT_ATTRIBUTES.has(`${resourceType}.${attributeName}`);
}

export function refuseRejectedGetAtt(
  resolver: IntrinsicFunctionResolver,
  resourceType: string,
  logicalId: string,
  attributeName: string,
  context: ResolverContext | undefined
): void {
  if (isRejectedGetAtt(resourceType, attributeName)) {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${displayMasked(resolver, resourceType, context)}: ` +
          `CloudFormation does not support this attribute in Fn::GetAtt. ` +
          (resourceType === 'AWS::CloudFormation::Stack'
            ? `Remove the reference; a nested stack supports only Outputs.<Key> attributes.`
            : `Remove the reference.`)
      )
    );
  }
}

/**
 * go-to-k/cdkd#6655: the AWS-minted identity id cdkd records for its own
 * delete and re-adopt checks (`SURVIVOR_IDENTITY_ATTRIBUTES`) is NOT
 * always a CloudFormation attribute. `AWS::DynamoDB::Table` exposes only `Arn`
 * and `StreamArn`, so CloudFormation rejects `Fn::GetAtt [Table, TableId]`;
 * served from the record, the same template deployed under cdkd, and a missing
 * record fell through to the physical-id fallback instead. Refused here, BEFORE
 * the record is read and whatever `--strict-getatt` says, so a template cdkd
 * accepts is one CloudFormation accepts. An id the type does expose (`RoleId`,
 * `PolicyId`, `DbiResourceId`, `DBClusterResourceId`) is untouched, and so is
 * every other recorded attribute: the committed schema's list is short of the
 * resource specification's for a few types, so it can certify an identity key
 * as unexposed but not refuse an arbitrary one.
 *
 * `cdkd orphan`'s attribute fetcher takes the same check
 * (`analyzer/orphan-rewriter/attribute-fetcher.ts`). cdkd's own identity
 * readers (`recorded-identity.ts`, the rollback re-adopt check) read
 * `attributes` directly and never come through either.
 */
export function refuseUnexposedRecordedIdentity(
  resolver: IntrinsicFunctionResolver,
  resourceType: string,
  logicalId: string,
  attributeName: string,
  context: ResolverContext | undefined
): void {
  if (!isUnexposedRecordedIdentity(resourceType, attributeName)) return;
  // `markNonRetryable`: the verdict is the template's own spelling, which no
  // retry changes, and the message interpolates template text.
  throw markNonRetryable(
    new IntrinsicResolutionRefusalError(
      `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ` +
        `${displayMasked(resolver, attributeName, context)}] for ${displayMasked(resolver, resourceType, context)}: ` +
        `CloudFormation does not expose ${displayMasked(resolver, attributeName, context)} as an attribute ` +
        `of this type and rejects the template. cdkd records it for its own identity checks only. ` +
        `Read an attribute the type exposes, or use Ref.`
    )
  );
}
