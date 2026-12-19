import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { displayMasked, logOperand, logRender, maskValueLeaves } from './masking-display.js';
import type { ResourceState } from '../../types/state.js';
import {
  AccountIdUnavailableError,
  IntrinsicResolutionRefusalError,
} from '../../utils/error-handler.js';
import { derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { isLogRedactedAttribute, stringifyAttributeForLog } from '../../utils/stringify.js';
import {
  type AwsAccountInfo,
  type ResolverContext,
  effectiveAccountInfoRegion,
  embedsAccountId,
  getAccountInfo,
  isStructured,
} from './support.js';
import {
  type RecordedSecretValues,
  SECRET_MASK,
  carriesSecretMask,
  hasMaskableValues,
  redactForState,
  withPhysicalNameCopies,
} from '../secret-redaction.js';
import {
  type StaleAttributeHealOutcome,
  StaleAttributeMissSignal,
  readHealedAttribute,
} from '../stale-attribute-heal.js';
import { describeFailureObserved } from './getatt-refusals.js';
import { warnAnomalyDetectorDescriptorServed } from './getatt/anomaly-detector-fallback.js';
import { constructAttribute, noteAttributeSecrecy } from './getatt.js';
import { assembleFlatObjectAttribute } from './getatt/flat-object-attributes.js';
import { needsStaleShapeRead, staleShapeAbsenceIsStale } from './getatt-stale-shape.js';

/**
 * The remedy half of a STALE-RECORD refusal (issue
 * [#1852](https://github.com/go-to-k/cdkd/issues/1852)), worded from what the
 * heal observed, and from whether the healer writes (a `readOnly` one does
 * not), so it is true on the path taken.
 *
 * The sentence it replaces — "deploy the stack again so the resource's next
 * update heals the record" — was false for the commonest case: a deploy that
 * changes none of the resource's own properties takes the no-change skip and
 * never runs `update()`, so "again" healed nothing.
 *
 * Every clause is cdkd-authored; AWS's text stays behind `--verbose`
 * ({@link describeFailureObserved}), because a denied read quotes the
 * caller's account, role and session.
 */
export function staleRecordRemedy(
  resolver: IntrinsicFunctionResolver,
  outcome: StaleAttributeHealOutcome | undefined,
  context?: ResolverContext
): string {
  const touch =
    `change any property of the resource so its next update re-records the attributes, ` +
    `or re-import it with ${proseQuoted(cdkdRemedy('cdkd import'))}`;
  if (outcome === undefined) {
    return (
      `Run ${proseQuoted(cdkdRemedy('cdkd deploy'))}: it re-reads a stale record's attributes from AWS and heals the ` +
      `record. Otherwise ${touch}.`
    );
  }
  // A read-only healer (`cdkd diff`'s) writes nothing, so its read heals no
  // record: word the outcome as the preview's own read, not a heal attempt.
  const preview = context?.attributeHealer?.readOnly === true;
  const attempted = preview
    ? `This preview re-read the attributes from AWS`
    : `cdkd tried to re-read the attributes from AWS to heal the record`;
  switch (outcome.kind) {
    case 'failed':
      return (
        `${attempted}, but ` +
        `${describeFailureObserved(resolver, 'the provider read', outcome.error, context)}. ` +
        (preview
          ? `A preview writes nothing to state; 'cdkd deploy' issues the same read and records ` +
            `the attribute once the read returns it. Fix the read (a missing read permission is the ` +
            `usual cause), or ${touch}.`
          : `Fix that (a missing read permission is the usual cause) and deploy again — cdkd ` +
            `retries the read on every deploy until the record is healed — or ${touch}.`)
      );
    case 'not-found':
      return (
        `${attempted}, but AWS reports no ` +
        `resource behind the recorded physical id — it was probably deleted outside cdkd. ` +
        `Check it with ${proseQuoted(cdkdRemedy('cdkd drift'))}, then re-create it (change the resource so it is replaced) ` +
        `or remove it from state.`
      );
    case 'read':
      if ((outcome.withheldKeys?.length ?? 0) > 0) return withheldRemedy(resolver, context);
      return preview
        ? `This preview re-read the resource from AWS and the read reports no usable value ` +
            `for this attribute either; ${touch}.`
        : `cdkd re-read the resource from AWS and the read reports no usable value for this ` +
            `attribute either, so there is nothing to heal the record with; ${touch}.`;
    case 'not-attempted':
      return (
        // No reason in the preview: "written by this deploy" is false there,
        // and naming another would claim to know why the healer declined.
        (preview
          ? `cdkd did not re-read it from AWS for this preview; `
          : `cdkd did not re-read it from AWS (the record was written by this deploy, or this ` +
            `resource type has no read-only lookup); `) + `${touch}.`
      );
  }
}

/**
 * The remedy half of the "not enriched" refusal. The pre-#1852 sentence,
 * plus what the heal established: a completed re-read that reports no such
 * attribute CONFIRMS the type does not supply it; a context with no healer
 * re-read nothing, so the record may merely predate the enrichment and
 * `cdkd deploy` is what heals it.
 */
export function unenrichedRemedy(
  resolver: IntrinsicFunctionResolver,
  resourceType: string,
  attributeName: string,
  outcome: StaleAttributeHealOutcome | undefined,
  context?: ResolverContext
): string {
  // The type through the builder (issue #3441): `guardedPhysicalIdFallback`
  // is the arm a type NO routing table matched lands on, so it is arbitrary
  // template text here.
  const fileIssue =
    `Avoid this Fn::GetAtt, or file an issue at https://github.com/go-to-k/cdkd/issues ` +
    `so cdkd can enrich ${displayMasked(resolver, resourceType, context)}.${displayMasked(resolver, attributeName, context)}.`;
  if (outcome === undefined) {
    // The hint goes FIRST: the sentence ends on the attribute name, which
    // `intrinsic-resolver-name-argument-log-twin.test.ts` anchors on.
    return (
      `If this record was written by an older cdkd that did not record the attribute yet, ` +
      `'cdkd deploy' re-reads it from AWS and heals the record. ${fileIssue}`
    );
  }
  if (outcome.kind === 'read') {
    if (healWithheld(resolver, outcome, attributeName)) return withheldRemedy(resolver, context);
    return (
      `cdkd re-read the resource's attributes from AWS and the read reports none by that ` +
      `name. ${fileIssue}`
    );
  }
  return fileIssue;
}

/** Did the heal's read report this attribute (by its top-level key) and cdkd withhold it as masked? */
export function healWithheld(
  _resolver: IntrinsicFunctionResolver,
  outcome: Extract<StaleAttributeHealOutcome, { kind: 'read' }>,
  attributeName: string
): boolean {
  const head = attributeName.split('.')[0];
  return outcome.withheldKeys?.some((key) => key === attributeName || key === head) ?? false;
}

/**
 * The remedy when the re-read DID report a value and cdkd withheld it: Cloud
 * Control's read-back is masked wherever cdkd cannot certify a key as a
 * read-only attribute, which is every key when `DescribeType` is unavailable.
 * "The read reports none ... file an issue" would be false here.
 *
 * A `readOnly` healer's read (`cdkd diff`'s) ran under the preview's own
 * credentials, not the deploy role's, so that remedy names those instead.
 */
export function withheldRemedy(
  _resolver: IntrinsicFunctionResolver,
  context?: ResolverContext
): string {
  const confirm =
    `it could not confirm that this is a read-only attribute of the type, and an ` +
    `unconfirmed value is never used.`;
  if (context?.attributeHealer?.readOnly === true) {
    return (
      `This preview re-read the resource through Cloud Control, but withheld the value: ` +
      `${confirm} Grant the credentials the preview runs with cloudformation:DescribeType ` +
      `and run the diff again (a deploy's own read needs the same permission); if they ` +
      `already have it, the name is a writable property rather ` +
      `than an attribute — reference the value the template sets instead.`
    );
  }
  return (
    `cdkd re-read the resource through Cloud Control, but withheld the value: ${confirm} ` +
    `Grant the deploy role cloudformation:DescribeType and deploy again; if the ` +
    `role already has it, the name is a writable property rather than an attribute — ` +
    `reference the value the template sets instead.`
  );
}

/**
 * Ask the context's healer (issue #1852) — `undefined` when it has none. The
 * healer is contracted never to throw; the `catch` makes that a property of
 * THIS call site rather than of every supplier, because a throw here would
 * fail a deploy the pre-#1852 code passed (the warn-and-return fallback).
 */
export async function healStaleAttributes(
  _resolver: IntrinsicFunctionResolver,
  logicalId: string,
  resource: ResourceState,
  context: ResolverContext
): Promise<StaleAttributeHealOutcome | undefined> {
  if (context.attributeHealer === undefined) return undefined;
  try {
    return await context.attributeHealer(logicalId, resource);
  } catch (error) {
    return { kind: 'failed', error };
  }
}

/**
 * The attribute out of a heal's read-back, or `undefined` when the read does
 * not supply a USABLE one. A value carrying `SECRET_MASK` is not usable:
 * `CloudControlProvider.import` masks what it cannot certify, and serving
 * that would send the literal mask to AWS.
 */
export function usableHealedAttribute(
  _resolver: IntrinsicFunctionResolver,
  outcome: StaleAttributeHealOutcome | undefined,
  attributeName: string,
  resourceType?: string
): unknown {
  if (outcome?.kind !== 'read') return undefined;
  // go-to-k/cdkd#6242: an object the record serves by assembling flat members
  // (`assembleFlatObjectAttribute`) is assembled from the read the same way.
  const value =
    readHealedAttribute(outcome.attributes, attributeName) ??
    (resourceType === undefined
      ? undefined
      : assembleFlatObjectAttribute(resourceType, attributeName, outcome.attributes));
  return value === undefined || carriesSecretMask(value) ? undefined : value;
}

/** Serve a value the #1852 heal just read from AWS, logging it like a cached read. */
export function serveHealedAttribute(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  attributeName: string,
  value: unknown,
  context: ResolverContext,
  resourceType: string
): unknown {
  // Through the same note as every value served from the recorded bag. A
  // healer is contracted to drop masked keys and `usableHealedAttribute`
  // refuses one here too, so this is the third layer, not the first: a mask
  // that still got through is RECORDED as a redacted read and the engine
  // refuses the consumer rather than sending `***` to AWS. Noted BEFORE the
  // log line (go-to-k/cdkd#3659), as every serving branch is.
  const noted = noteAttributeSecrecy(resolver, logicalId, attributeName, value, context);
  resolver.logger.debug(
    `Resolved Fn::GetAtt from a re-read of AWS (the state record lacked it): ${logRender(resolver, logicalId, context)}.${logRender(resolver, attributeName, context)} resolved to ${logOperand(resolver, stringifyAttributeForLog(attributeName, maskValueLeaves(resolver, value, context), resourceType), context, { structured: isStructured(value), redacted: isLogRedactedAttribute(resourceType, attributeName) })}`
  );
  return noted;
}

/**
 * {@link constructGuardedAttribute}, healing a STALE state record first when
 * the construction is about to take `guardedPhysicalIdFallback` (issue
 * [#1852](https://github.com/go-to-k/cdkd/issues/1852)).
 *
 * Three passes at most, and an AWS call on none of them unless the fallback
 * is actually reached:
 *
 * 1. PROBE — construct under a derived context whose fallback raises
 *    {@link StaleAttributeMissSignal} instead of deciding. Every per-type arm
 *    that CAN answer (the ~40 constructed ARNs, the live-read arms) returns
 *    here exactly as before — except the heal-first arms
 *    ({@link healBeforeConstructing}, issue #3627), which raise the signal
 *    too because their answer may be wrong for a record lacking the value.
 * 2. HEAL — only on the signal: ask the context's healer, which re-reads the
 *    record's attributes through its provider once per deploy. A value for
 *    this attribute is served from that read.
 * 3. SETTLE — otherwise construct again under a context carrying the heal's
 *    outcome, so the fallback decides exactly as it always has (refuse an
 *    `*Arn` / `*ARN` / `*Url` / `*URL` shape, refuse under `--strict-getatt`, else warn and
 *    return the physical id) and words a refusal from what was observed.
 *
 * The phase rides a DERIVED context, never a field of this resolver: one
 * resolver instance serves every concurrently resolving resource of a stack.
 * A context with no healer skips all of it.
 */
export async function constructWithStaleRecordHeal(
  resolver: IntrinsicFunctionResolver,
  resource: ResourceState,
  attributeName: string,
  context: ResolverContext,
  logicalId: string
): Promise<unknown> {
  if (context.attributeHealer === undefined) {
    warnAnomalyDetectorDescriptorServed(
      resolver,
      resource,
      logicalId,
      attributeName,
      undefined,
      context
    );
    return constructGuardedAttribute(resolver, resource, attributeName, context, logicalId);
  }
  try {
    return await constructGuardedAttribute(
      resolver,
      resource,
      attributeName,
      { ...context, staleAttributeHeal: { phase: 'probe' } },
      logicalId
    );
  } catch (error) {
    if (!(error instanceof StaleAttributeMissSignal)) throw error;
  }
  // go-to-k/cdkd#6940: a record this deploy wrote under `--no-wait` lacks
  // what its resource reports only once ready. Wait for that readiness (one
  // shared wait per resource), then read the record again. A resource that
  // ends failed fails this resolution with the resource's own error, as the
  // default mode's create would have failed: no value is substituted.
  const ready = context.deferredReadiness?.awaitReady(
    logicalId,
    `Fn::GetAtt ${displayMasked(resolver, attributeName, context)} needs a value it reports only once ready`
  );
  if (ready !== undefined) {
    await ready;
    const readOutcome = await context.deferredReadiness!.readAfterReady(logicalId, resource);
    const readValue = usableHealedAttribute(
      resolver,
      readOutcome,
      attributeName,
      resource.resourceType
    );
    if (readValue !== undefined) {
      return serveHealedAttribute(
        resolver,
        logicalId,
        attributeName,
        readValue,
        context,
        resource.resourceType
      );
    }
    return constructGuardedAttribute(
      resolver,
      resource,
      attributeName,
      { ...context, staleAttributeHeal: { phase: 'settled', outcome: readOutcome } },
      logicalId
    );
  }
  const outcome = (await healStaleAttributes(resolver, logicalId, resource, context)) ?? {
    kind: 'not-attempted' as const,
  };
  const healed = usableHealedAttribute(resolver, outcome, attributeName, resource.resourceType);
  if (healed !== undefined) {
    return serveHealedAttribute(
      resolver,
      logicalId,
      attributeName,
      healed,
      context,
      resource.resourceType
    );
  }
  warnAnomalyDetectorDescriptorServed(
    resolver,
    resource,
    logicalId,
    attributeName,
    outcome,
    context
  );
  return constructGuardedAttribute(
    resolver,
    resource,
    attributeName,
    { ...context, staleAttributeHeal: { phase: 'settled', outcome } },
    logicalId
  );
}

/**
 * Stand-in account id {@link constructGuardedAttribute} builds with (issue
 * #1730). Never served: a value that embeds it gets the real account
 * substituted, or is refused when there is none; one that does not never
 * needed the account. A NUL cannot occur in an AWS physical id, so a match is
 * always this stand-in.
 */
const UNKNOWN_ACCOUNT_STAND_IN = '\u0000cdkd-unknown-account\u0000';

/**
 * Construct resource attribute value based on resource type, refusing a value
 * that needs an account id STS could not report (issue #1730).
 *
 * Thin wrapper over {@link constructAttribute}. ~30 branches there build
 * `arn:<partition>:<svc>:<region>:<accountId>:...`, and `getAccountInfo`
 * REFUSES when STS cannot name the account and `AWS_ACCOUNT_ID` is unset —
 * there is no placeholder account to build from. Refusing every
 * `Fn::GetAtt` on that refusal would also fail the values the account is NOT
 * in, so the construction runs against {@link UNKNOWN_ACCOUNT_STAND_IN}, and
 * the account is asked for only when the result EMBEDS that stand-in.
 *
 * The test is on the CONSTRUCTED VALUE, not on the attribute NAME, and that
 * precision is the whole point: `AWS::S3::Bucket`'s `Arn` is
 * `arn:aws:s3:::<bucket>` with no account field, so a name-based `*Arn` guard
 * would refuse a value that needs no account. Everything the account id does
 * not appear in — `DomainName`, `Endpoint`, `WebsiteURL` — keeps resolving.
 * The match is a BARE substring rather than the colon-delimited `:<id>:` an
 * ARN uses, because not every account embedding is an ARN field:
 * `AWS::ECR::Repository`'s `RepositoryUri` is
 * `<accountId>.dkr.ecr.<region>.amazonaws.com/<repo>`.
 *
 * The refusal is an {@link IntrinsicResolutionRefusalError}, so `resolveSub`
 * re-raises it rather than keeping a literal `${Resource.Attribute}`.
 *
 * NOTE the naming: the per-type construction below KEEPS the name
 * `constructAttribute` and this guard takes a new one, rather than the other
 * way round. `scripts/gen-sdk-attr-coverage.ts` collects the set of resource
 * types `constructAttribute` references to decide which `*Arn` attributes the
 * resolver can already answer, so renaming that method emptied its walk.
 */
export async function constructGuardedAttribute(
  resolver: IntrinsicFunctionResolver,
  resource: ResourceState,
  attributeName: string,
  context: ResolverContext,
  logicalId: string
): Promise<unknown> {
  // Built against the stand-in FIRST, so a value the account is not in never
  // asks STS at all: during an outage every such `Fn::GetAtt` (probe and
  // settle) would otherwise spend the SDK's own retry chain on a lookup it
  // does not need. Region and partition are what `getAccountInfo` would
  // derive (`accountInfoFor`).
  const region = effectiveAccountInfoRegion(resolver.resolverRegion);
  const standIn: AwsAccountInfo = {
    accountId: UNKNOWN_ACCOUNT_STAND_IN,
    region,
    partition: derivePartitionAndUrlSuffix(region).partition,
  };
  const value = await constructAttribute(
    resolver,
    resource,
    attributeName,
    context,
    logicalId,
    standIn
  );
  if (!embedsAccountId(value, UNKNOWN_ACCOUNT_STAND_IN)) return value;

  let accountId: string;
  try {
    accountId = (await getAccountInfo(resolver.resolverRegion)).accountId;
  } catch (error) {
    if (!(error instanceof AccountIdUnavailableError)) throw error;
    // `attributeName` masked for the reason its nested-stack sibling above
    // states (issue #2827 review). The type too (issue #3441): this guard vets
    // EVERY constructed value, and for a type no arm matched that value is the
    // physical id, so the type is arbitrary template text. The account
    // refusal's own message is cdkd-authored and withholds AWS-authored STS
    // message text, so it is appended as written, and NOT passed as
    // `cause`, which `formatError` would print a second time. NOT
    // `markNonRetryable`: a failed lookup is never cached, so a later attempt
    // can heal.
    throw new IntrinsicResolutionRefusalError(
      `Cannot resolve Fn::GetAtt [${displayMasked(resolver, logicalId, context)}, ${displayMasked(resolver, attributeName, context)}] for ${displayMasked(resolver, resource.resourceType, context)}: ` +
        `the value embeds this deploy's account id. ${error.message}`
    );
  }
  // The stand-in cannot occur in a physical id (it carries NULs), so replacing
  // it is exact: the result is what a build with the real account produces,
  // without repeating any live read the construction made.
  return withAccountId(value, accountId);
}

/** Replace {@link UNKNOWN_ACCOUNT_STAND_IN} in a constructed string or string list. */
function withAccountId(value: unknown, accountId: string): unknown {
  if (typeof value === 'string') return value.replaceAll(UNKNOWN_ACCOUNT_STAND_IN, accountId);
  if (Array.isArray(value)) {
    return value.map((entry: unknown) =>
      typeof entry === 'string' ? entry.replaceAll(UNKNOWN_ACCOUNT_STAND_IN, accountId) : entry
    );
  }
  return value;
}

/**
 * Route an arm that ANSWERS without the record through the #1852 heal first.
 *
 * The heal runs only when a construction raises
 * {@link StaleAttributeMissSignal}, which only `guardedPhysicalIdFallback`
 * did — so an arm that returned `undefined` (DynamoDB `StreamArn`, IAM
 * `RoleId`) or built a path-less IAM ARN never healed a record that lacks
 * the attribute, such as one `cdkd import` wrote before issue #3627's
 * read-backs. Under the probe phase this raises the signal; in the settled
 * phase (the read found nothing) or with no healer it returns, and the arm
 * answers: the IAM arms with their path-less ARN, the `StreamArn` / `RoleId`
 * arms with a refusal worded from the heal's outcome (issue #4077,
 * `refuseUnconstructibleAttribute`).
 */
export function healBeforeConstructing(
  _resolver: IntrinsicFunctionResolver,
  context: ResolverContext
): void {
  if (context.staleAttributeHeal?.phase === 'probe') throw new StaleAttributeMissSignal();
}

/**
 * The ARN prefix allowed before a name-identified record's own id
 * ({@link isMaskedOwnIdCopy}): partition, service, region, account and at most
 * one resource-type token (`function:`, `table/`), nothing else.
 */
const OWN_ID_ARN_PREFIX =
  /^arn:aws(?:-[a-z]+)*:[a-z0-9-]+:(?:[a-z]{2}(?:-[a-z]+)+-\d+)?:(?:\d{12})?:(?:[A-Za-z0-9-]+[:/])?$/;

/**
 * go-to-k/cdkd#4849: may a re-read value replace the `***` a record holds at
 * `key`? An earlier cdkd masked a copy of the record's own physical id (the
 * `TopicArn` of a topic named from a `NoEcho` value, a function's `Arn`), and a
 * reader of it could not deploy. The read is accepted when it EQUALS the
 * physical id, which state already holds in plaintext, or is an ARN ENDING in
 * it whose prefix holds only an ARN's public fields ({@link OWN_ID_ARN_PREFIX})
 * and is left unchanged by the producer's own redaction with that id exempted
 * (`producerSecrets`, this run's bag, which must hold a maskable value). The
 * shape is what bounds an earlier generation's secret the bag no longer
 * records: nothing but partition, service, region, account and one
 * resource-type token sits beside the id. Anything else (the name
 * attribute, which IS the value) stays masked, and so does an attribute the
 * producer declared `NoEcho` (a malformed declaration reads as declared).
 * Shared by the resolver's serve and the persist merge.
 */
export function isMaskedOwnIdCopy(
  record: ResourceState,
  key: string,
  recorded: unknown,
  healed: unknown,
  producerSecrets?: RecordedSecretValues
): boolean {
  if (recorded !== SECRET_MASK || typeof healed !== 'string') return false;
  const physicalId = record.physicalId as unknown;
  if (typeof physicalId !== 'string' || physicalId === '' || !healed.includes(physicalId)) {
    return false;
  }
  const declared = record.noEchoAttributeNames as unknown;
  if (
    declared !== undefined &&
    !(Array.isArray(declared) && declared.every((n) => typeof n === 'string' && n !== key))
  ) {
    return false;
  }
  if (healed === physicalId) return true;
  if (!healed.endsWith(physicalId)) return false;
  if (!OWN_ID_ARN_PREFIX.test(healed.slice(0, healed.length - physicalId.length))) return false;
  if (producerSecrets === undefined || !hasMaskableValues(producerSecrets)) return false;
  return (
    withPhysicalNameCopies(producerSecrets, [physicalId], () =>
      redactForState(healed, { provenance: 'value-scan', secrets: producerSecrets })
    ) === healed
  );
}

/**
 * go-to-k/cdkd#7015: a `Fn::GetAtt` of an attribute the record's own
 * properties contradict (a pre-#7006 RDS DB instance record still holding the
 * port, CA or Multi-AZ zone from before an in-place modify,
 * {@link needsStaleShapeRead}) re-reads the record through the #1852 heal and
 * serves what AWS reports, as CloudFormation's read after its update would. The
 * deploy then persists the read (`withHealedAttributes`) and, while the
 * disagreement stays, stamps the record so it is not re-read for it again.
 *
 * `undefined` (synchronously for every other record, or when the heal read
 * nothing usable: a denied read, a resource gone, a value withheld as masked)
 * serves the recorded value exactly as before. A COMPLETED read that does not
 * report the secondary zone of a record with Multi-AZ off answers `absent`:
 * the recorded value is the stale one, so the caller resolves it as a miss,
 * and the persist merge drops it. Any other member missing from the read is
 * served as recorded.
 */
export function healStaleShapeAttribute(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  resource: ResourceState,
  attributeName: string,
  context: ResolverContext
):
  | Promise<
      { readonly kind: 'served'; readonly value: unknown } | { readonly kind: 'absent' } | undefined
    >
  | undefined {
  if (context.attributeHealer === undefined || !needsStaleShapeRead(resource, attributeName)) {
    return undefined;
  }
  return (async () => {
    const outcome = await healStaleAttributes(resolver, logicalId, resource, context);
    if (outcome?.kind !== 'read') return undefined;
    const healed = usableHealedAttribute(resolver, outcome, attributeName, resource.resourceType);
    if (healed !== undefined) {
      return {
        kind: 'served' as const,
        value: serveHealedAttribute(
          resolver,
          logicalId,
          attributeName,
          healed,
          context,
          resource.resourceType
        ),
      };
    }
    // Only Multi-AZ's secondary zone is proven stale by its absence; any
    // other member keeps being served as recorded.
    if (!staleShapeAbsenceIsStale(resource, attributeName)) return undefined;
    // A pending change is no proof either (go-to-k/cdkd#7015).
    if (outcome.pendingKeys?.includes(attributeName) === true) return undefined;
    // Reported but unusable (a masked value, or a key a Cloud Control read-back
    // withheld, the attribute's own members included) is no proof of absence.
    const reported =
      readHealedAttribute(outcome.attributes, attributeName) !== undefined ||
      Object.keys(outcome.attributes).some((key) => key.startsWith(`${attributeName}.`)) ||
      healWithheld(resolver, outcome, attributeName) ||
      (outcome.withheldKeys ?? []).some((key) => key.startsWith(`${attributeName}.`));
    return reported ? undefined : { kind: 'absent' as const };
  })();
}

/**
 * go-to-k/cdkd#4849: a `Fn::GetAtt` of an attribute the record holds as `***`
 * re-reads the record through the #1852 heal and serves the read when it is
 * the record's own physical id, or carries it and no other recorded secret ({@link isMaskedOwnIdCopy}); the deploy
 * then persists it in place of the mask (`withHealedAttributes`). `undefined`
 * (synchronously, for every other stored value) leaves the masked-read refusal
 * as it was.
 */
export function healMaskedOwnIdAttribute(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  resource: ResourceState,
  attributeName: string,
  stored: unknown,
  context: ResolverContext
): Promise<unknown> | undefined {
  if (stored !== SECRET_MASK || context.attributeHealer === undefined) return undefined;
  return (async () => {
    const outcome = await healStaleAttributes(resolver, logicalId, resource, context);
    const healed = usableHealedAttribute(resolver, outcome, attributeName);
    const producer = context.producerSecrets?.(logicalId);
    if (!isMaskedOwnIdCopy(resource, attributeName, stored, healed, producer)) return undefined;
    return serveHealedAttribute(
      resolver,
      logicalId,
      attributeName,
      healed,
      context,
      resource.resourceType
    );
  })();
}
