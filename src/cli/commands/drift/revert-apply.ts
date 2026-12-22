/**
 * `cdkd drift`: `--revert`: one resource's `provider.update` and the state record it leaves.
 * Split out of `../drift.ts`, which re-exports the public names.
 */
import { convertReplayedScalars } from '../../../deployment/scalar-coerce.js';
import { differingIdentityWarning } from '../../../provisioning/recorded-identity.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { ResourceUpdateNotSupportedError } from '../../../utils/error-handler.js';
import {
  REVERT_RECREATE_REMEDY,
  isRevertOwnedRefusal,
} from '../../../provisioning/revert-no-replace.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { updatePartialReason, updatePartialMessage } from '../../../deployment/update-outcome.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { recordAfterRollbackUpdate } from '../../../deployment/rollback-executor/replay-retry.js';
import { withRetry } from '../../../deployment/retry.js';
import { isUpdateUnsupportedError } from '../../../deployment/retryable-errors.js';
import {
  revertStackRecordsView,
  withStackRecords,
} from '../../../deployment/stack-records-scope.js';
import { maskingRetryLogger } from '../../../deployment/masking-retry-logger.js';
import {
  createSecretMasker,
  keepRecordedLiteralLeaves,
  maskSecretsInText,
  redactForState,
  recordNoEchoAttributeValues,
  maskWholeValue,
} from '../../../deployment/secret-redaction.js';
import { noEchoAttributeNamesOf } from '../../../deployment/deploy-engine/noecho.js';
import {
  settleUnsettledPrevious,
  withUnprovenUnsettled,
} from '../../../deployment/unsettled-convergence.js';
import {
  unsettledPropertiesOf,
  unsettledItemsOf,
  withoutUnsettledProperties,
} from '../../../state/unsettled-properties.js';
import {
  declaredEmptyProperties,
  declaredSetProperties,
  declaredTrueProperties,
} from './baseline-keys.js';
import { natSecondaryReadback, natSecondaryRevert } from './nat-secondary-readback.js';
import { siblingRecordedSgRuleIds } from '../../../provisioning/sg-sibling-rules.js';
import { refuseCcGroupRevertChangingRules } from '../../../provisioning/providers/ec2/sg-revert-guard.js';
import { recordedInstanceImageId } from '../../../provisioning/providers/ec2/instance-volume-identity.js';
import { keepBaselineAtUncertifiedPaths } from './revert-live-values.js';
import {
  collectNarrowedTopLevelKeys,
  keepRecordedAttributesOverMask,
  sameRecordedJson,
} from './revert-payload.js';
import type { ApplyRevertUpdateArgs } from './revert-outcome.js';
import type { ResourceUpdateResult } from '../../../types/resource.js';
import { sentDiffPaths } from './revert-verify.js';
import { scalarTypeTreeFor } from '../../../provisioning/schema-scalar-coerce.js';
import { withWriteOnlyGapsFilled, withoutUnreadWriteOnlyLeaves } from './write-only-gaps.js';
import {
  offFeatureWithheld,
  revertBagWithoutOffFeatureSettings,
} from './revert-off-feature-settings.js';
import { unappliedMarkKeys, withUnappliedMarksKept } from './revert-unapplied-mark.js';
import {
  siblingRevertRefusal,
  stackResourceTypes,
  otherStackTypesNaming,
  siblingRecordEntries,
  siblingRevertWarning,
} from './revert-sibling.js';

/**
 * The `provider.update` half of {@link revertDriftedOutcome}: send the revert
 * payload, then record what the update returned.
 *
 * go-to-k/cdkd#6734: under a view of the stack's IAM principal records, so an
 * IAM policy's revert compares each in-stack principal's recorded id before
 * it puts, attaches, removes or detaches its policy by name, as a deploy
 * does. Only the principal records: every other reader of the scope keeps
 * its unbound behavior ({@link revertStackRecordsView}).
 */
export function applyRevertUpdate(args: ApplyRevertUpdateArgs): Promise<void> {
  return withStackRecords(revertStackRecordsView(args.report.state.resources), () =>
    applyRevertUpdateInScope(args)
  );
}

async function applyRevertUpdateInScope(args: ApplyRevertUpdateArgs): Promise<void> {
  const {
    logger,
    tally,
    report,
    narrowedByLogicalId,
    settledByRevert,
    outcome,
    stateResource,
    provider,
    secrets,
    revertBaseline,
    newProperties,
  } = args;
  // go-to-k/cdkd#8610: keys AWS was never seen taking are neither re-read as
  // the previous side nor settled here; the revert sent nothing for them.
  const keptMarks = await unappliedMarkKeys(stateResource, provider);
  const convergeNames = new Set(
    [...unsettledPropertiesOf(stateResource)].filter((n) => !keptMarks.includes(n))
  );
  try {
    // go-to-k/cdkd#5487: the deploy's convergence step. The
    // previous side is already AWS's; this refuses a name AWS is
    // still changing (the catch below reports it) and re-reads
    // the unsettled ones.
    const revertPrevious = await settleUnsettledPrevious({
      provider,
      logicalId: outcome.logicalId,
      physicalId: stateResource.physicalId,
      resourceType: outcome.resourceType,
      recordedProperties: stateResource.properties ?? {},
      names: convergeNames,
      attemptedItems: unsettledItemsOf(stateResource),
      previous: outcome.awsProperties,
      desired: newProperties,
    });
    // go-to-k/cdkd#6641: a group provisioned through Cloud Control is updated
    // by the Cloud Control provider, which knows nothing of the stack's
    // standalone rules and replaces a changed rule list WHOLE, without the
    // sibling rules the drift strip left out. Such a revert refuses, before
    // the update, whenever the group has a standalone rule record and a rule
    // list would change.
    if (
      outcome.resourceType === 'AWS::EC2::SecurityGroup' &&
      stateResource.provisionedBy === 'cc-api'
    ) {
      refuseCcGroupRevertChangingRules(
        outcome.logicalId,
        stateResource.physicalId,
        outcome.resourceType,
        newProperties,
        revertPrevious,
        siblingRecordEntries(report, outcome.logicalId),
        revertPrevious['GroupName'] ?? stateResource.properties?.['GroupName']
      );
    }
    // go-to-k/cdkd#8427: an SDK route's write-only gaps, filled on both sides
    // from the template (the Cloud Control route grafted its own already).
    const gaps = withWriteOnlyGapsFilled(
      newProperties,
      revertPrevious,
      args.writeOnlyGaps?.resolved,
      args.writeOnlyGaps?.names ?? [],
      args.writeOnlyGaps?.paths ?? [],
      args.writeOnlyGaps?.unreadable ?? [],
      // go-to-k/cdkd#8430: a schema-typed scalar pairs by its text.
      await scalarTypeTreeFor(outcome.resourceType)
    );
    if (gaps.skipped.length > 0) {
      logger.warn(
        safeMsg`  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): did not ` +
          `fill in the template's write-only fields of ` +
          safeMsg`${maskSecretsInText(gaps.skipped.join(', '), secrets)} — the recorded value there ` +
          `did not resolve, or the action or object holding it is not the template's. Where the ` +
          `update sends that object whole, AWS may refuse it.`
      );
    }
    // go-to-k/cdkd#7896: sent in the schema's scalar types, as a deploy sends a
    // bag: a baseline an older cdkd (or `cdkd import`) recorded as the template
    // spelled it is otherwise refused by Cloud Control and the JSON-protocol
    // SDKs. Never refused here; a key a secret served is sent as resolved.
    let sentProperties = await convertReplayedScalars(outcome.resourceType, gaps.desired, [
      secrets,
    ]);
    // go-to-k/cdkd#8016: the previous side converted as the desired side is.
    let previousSent = await convertReplayedScalars(
      outcome.resourceType,
      natSecondaryReadback(outcome.resourceType, gaps.previous, stateResource.properties),
      [secrets]
    );
    if (
      outcome.resourceType === 'AWS::EC2::NatGateway' &&
      stateResource.provisionedBy === 'cc-api'
    ) {
      ({ desired: sentProperties, previous: previousSent } = natSecondaryRevert(
        sentProperties,
        previousSent,
        stateResource.properties
      ));
    }
    // A write-only graft can replace a whole list outside the planned paths,
    // and an unsettled key can have a newer previous value than detection saw.
    const refusal = siblingRevertRefusal(
      outcome,
      args.stackTypes ?? stackResourceTypes(report),
      { previous: previousSent, desired: sentProperties },
      otherStackTypesNaming(report, outcome.logicalId)
    );
    if (refusal) {
      tally.totalSiblingRefused++;
      logger.warn(siblingRevertWarning(report, outcome, refusal));
      return;
    }
    // go-to-k/cdkd#8807: the read-back bag carries a measured setting the Cloud
    // Control read model keeps after its feature is off (a Redshift cluster's
    // LoggingProperties), and the update would turn the feature back on. Where
    // the template sets none and the feature's own API says it is off, the
    // revert sends it removed; on, it goes as read.
    let offFeatureDropped: readonly string[] = [];
    if (args.routedThroughCloudControl === true) {
      const off = await revertBagWithoutOffFeatureSettings({
        resourceType: outcome.resourceType,
        physicalId: stateResource.physicalId,
        region: report.region,
        desired: sentProperties,
        template: stateResource.properties ?? {},
      });
      if (off.kind === 'unreadable') {
        // Not an AWS update failure: no update was sent (go-to-k/cdkd#8807).
        tally.totalFeatureStatusUnread = (tally.totalFeatureStatusUnread ?? 0) + 1;
        logger.debug(
          safeMsg`  ${report.stackName}/${outcome.logicalId}: the feature-status read failed: ${maskSecretsInText(off.detail, secrets)}`
        );
        logger.warn(
          safeMsg`  ⊘ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): could not revert — ${off.refusal}`
        );
        return;
      }
      sentProperties = off.desired;
      offFeatureDropped = off.dropped;
      if (off.dropped.length > 0) {
        logger.info(
          safeMsg`  ${report.stackName}/${outcome.logicalId}: ${off.dropped.join(', ')} goes out removed: its feature is off and Cloud Control's read model keeps the setting (go-to-k/cdkd#8807)`
        );
      }
    }
    const updateResult = await withRetry(
      () =>
        provider.update(
          outcome.logicalId,
          stateResource.physicalId,
          outcome.resourceType,
          sentProperties,
          previousSent,
          // The desired bag here is `observedProperties ?? properties`
          // overlaid onto the AWS-current snapshot — an AWS READBACK, not
          // a template (issue #1732). Several `readCurrentState`
          // implementations spell "this feature is not set" as an EMPTY
          // collection rather than an absent key, so without this flag a
          // provider cannot tell "restore the unset state" (delete) from
          // a template's condition-collapsed array (leave the live value
          // alone), and picking either arm breaks the other caller.
          //
          // `maskSecrets` (issue #1932 item 3) is the THIRD caller of the
          // provider masking contract, alongside `deploy-engine.ts` and
          // `rollback-executor.ts`, and it is not optional here: the bag
          // this call carries was re-resolved from state back to
          // PLAINTEXT a few hundred lines up (`resolveStateSecretExpressions`,
          // the counterpart of the rollback replay's `resolveReplayProps`),
          // so it provably holds the concrete secret whenever the resource
          // has one. Without it, a provider warning that names a
          // mis-shaped property value — e.g. a state record holding
          // `EnabledMfas: "{{resolve:secretsmanager:...}}"`, which
          // re-resolves to a plaintext string and so is `not a list` —
          // prints that plaintext on `cdkd drift --revert`.
          //
          // Bound to `secrets`, the SAME map `resolveStateSecretExpressions`
          // resolved into and the retry logger below masks with, so the
          // masker and that logger can never disagree about what this call
          // considers secret.
          //
          // `expectedRegion` (issue #2301 item 1) is `report.region` --
          // the region segment of the state key this report was built
          // from, i.e. where the record says its resources live. It is
          // NOT necessarily where the ambient clients point: this command
          // installs its clients ONCE (the `setAwsClients` call at the top
          // of `runDrift`) and then loops over stacks in whatever regions
          // `listStacks()` returned, so a `--revert` for a stack outside
          // the ambient region was previously issued against the ambient
          // one -- a write addressed by a state-recorded physical id, in
          // the wrong region, which is exactly the hazard the guard
          // exists for. With this threaded, a Cloud-Control-routed
          // resource in that position REFUSES instead. Same-region
          // reverts, which is every ordinary run, are unaffected.
          //
          // `recordedAttributes` (issue #4051): the identity evidence of
          // the record `stateResource.physicalId` came from.
          {
            desiredFromAwsReadback: true,
            // go-to-k/cdkd#4884: what the template declares, beside
            // the readback baseline.
            declaredEmptyProperties: declaredEmptyProperties(stateResource.properties),
            // go-to-k/cdkd#5707: which flags the template turns
            // on, so a feature it declares can be restored while
            // one only the readback holds stays as it is. With no
            // observed baseline the desired bag is built on `properties`,
            // so the set constrains only observed-baseline records.
            declaredTrueProperties: declaredTrueProperties(stateResource.properties),
            // go-to-k/cdkd#7779: which members the template declares with a
            // value, so a revert never clears one an older baseline records
            // as unset.
            declaredSetProperties: declaredSetProperties(stateResource.properties),
            // go-to-k/cdkd#6641: a group's revert never revokes a rule a
            // standalone rule record holds by id.
            ...(outcome.resourceType === 'AWS::EC2::SecurityGroup' && {
              siblingSgRuleIds: new Set(
                siblingRecordedSgRuleIds(
                  stateResource.physicalId,
                  siblingRecordEntries(report, outcome.logicalId)
                ).keys()
              ),
            }),
            // go-to-k/cdkd#8452: the template the comparison projected the
            // read against, for the DeleteOnTermination gate.
            ...(outcome.resourceType === 'AWS::EC2::Instance' && {
              revertTemplateProperties: {
                BlockDeviceMappings: stateResource.properties?.['BlockDeviceMappings'],
                LaunchTemplate: stateResource.properties?.['LaunchTemplate'],
              },
              // go-to-k/cdkd#8463: the launched image, never the read's.
              revertRecordedImageId: recordedInstanceImageId(
                stateResource.properties,
                stateResource.observedProperties
              ),
            }),
            // go-to-k/cdkd#8490: the passwords the template declares, which
            // the read never returns, so a revert never clears one.
            ...(outcome.resourceType === 'AWS::Glue::Connection' && {
              revertTemplateProperties: {
                ConnectionInput: stateResource.properties?.['ConnectionInput'],
              },
            }),
            // go-to-k/cdkd#8845: the destination members the template declares,
            // which a revert never clears (read for presence only).
            ...(outcome.resourceType === 'AWS::KinesisFirehose::DeliveryStream' && {
              revertTemplateProperties: stateResource.properties ?? {},
            }),
            maskSecrets: createSecretMasker(secrets),
            expectedRegion: report.region,
            recordedAttributes: stateResource.attributes,
            recordedCreateOnlyDrops: stateResource.acceptedCreateOnlyDrops,
            // Issue #1160: nothing reads as REMOVED here, so no
            // provider `removalDefaults` value is injected. Removal is
            // judged template-vs-template, and the previous side above
            // is an AWS readback, never a template declaration.
            removedProperties: new Set<string>(),
          }
        ),
      outcome.logicalId,
      // Issue #1914: the retry logger echoes the failing call's AWS error
      // verbatim, and this call's payload now carries RESOLVED secrets —
      // an AWS validation error routinely quotes the offending property
      // value. Same fence `deploy-engine.ts` puts on its own provider
      // calls. No-op when the op resolved no secret.
      // `warn` is threaded too (issue #2018): without it the
      // give-up summary for an exhausted IAM-propagation retry is
      // dropped on THIS path only, so `cdkd drift --revert` would keep
      // the pre-fix behavior of rethrowing the raw AWS error with no
      // sign that cdkd had retried for ~48s. It goes through the SAME
      // mask as `debug` rather than straight to `logger.warn` -- the
      // summary interpolates the AWS message verbatim, so an unmasked
      // forward would defeat the #1914 fence at a HIGHER log level than
      // the one that fence was written for.
      //
      // The object itself now comes from `masking-retry-logger.ts` — this
      // was one of three byte-identical eager copies (issue #2038).
      { logger: maskingRetryLogger(logger, secrets) }
    );
    // go-to-k/cdkd#6638: a revert never replaces a resource. Each provider
    // whose update() can re-create the resource refuses on a revert before any
    // call (`provisioning/revert-no-replace.ts`); this is the backstop for one
    // that does not. The replacement has already happened, so it fails LOUDLY
    // (counted failed, exit non-zero) and the record still takes the identity
    // AWS now holds: keeping the old id would name a resource that is gone and
    // orphan the new one.
    const replacedBy = revertReplacementOf(
      stateResource.physicalId,
      updateResult,
      stateResource.resourceType
    );
    if (replacedBy !== undefined) {
      tally.totalFailed++;
      logger.error(
        safeMsg`  ✗ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): the provider REPLACED the resource or changed its identity instead of reverting it in place (${maskSecretsInText(replacedBy, secrets)}). A drift revert must never replace a resource — this is a cdkd bug, please report it. State records the identity the provider returned for a replacement, so it is not orphaned; check its consumers.`
      );
      recordReturnedIdentity(args, updateResult, 'replaced');
      return;
    }
    tally.totalSucceeded++;
    // go-to-k/cdkd#5380: AWS now holds the baseline, so what a
    // failed deploy left unsettled here is settled.
    // A key AWS is still changing stays (go-to-k/cdkd#5380).
    // Settled only on proof (go-to-k/cdkd#5487): AWS no longer
    // changing the name and holding the reverted value under
    // drift's comparator, as on the deploy side.
    const unsettledNames = convergeNames;
    if (unsettledNames.size > 0) {
      const converged = await withUnprovenUnsettled(
        withoutUnsettledProperties(stateResource),
        {
          provider,
          logicalId: outcome.logicalId,
          physicalId: stateResource.physicalId,
          resourceType: outcome.resourceType,
          recordedProperties: stateResource.properties ?? {},
          names: unsettledNames,
          desired: newProperties,
          attemptedItems: unsettledItemsOf(stateResource),
        },
        (message) => logger.warn(maskSecretsInText(message, secrets))
      );
      const settled = withUnappliedMarksKept(converged, keptMarks);
      if (unsettledPropertiesOf(converged).size < unsettledNames.size) {
        settledByRevert.set(outcome.logicalId, settled);
      }
    }
    // Issue #1819: the revert landed, but the provider may have left
    // something behind (a replacement whose old resource survives). The
    // revert still counts as succeeded — the resource IS at the desired
    // state — so this annotates the line rather than failing it; dropping
    // the reason would put `drift --revert` back where the deploy path
    // was before the channel existed.
    const revertPartial = updatePartialReason(updateResult);
    if (revertPartial !== undefined) {
      logger.warn(
        `  ✓ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): reverted, ` +
          `${maskSecretsInText(updatePartialMessage(revertPartial), secrets)}`
      );
    } else {
      logger.info(
        `  ✓ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): reverted.`
      );
    }
    // Issue #1644: keep whatever the provider says it ACTUALLY delivered,
    // so a narrowing does not re-surface as drift on the next run.
    let narrowedKeys: readonly string[] = [];
    //
    // AFTER the success accounting, and in its OWN try: the AWS update
    // has already landed, so a throw in here (a provider handing back a
    // cyclic / non-comparable bag) must not be caught by the outer
    // handler and re-reported as `AWS update failed`, flipping a
    // succeeded revert to exit 2.
    // go-to-k/cdkd#8533: the drifted baseline keys the provider's pair
    // canonicalizer rewrote in the bag this revert sent (`revert-outcome.ts`);
    // recorded only once the revert landed whole, redacted and written with a
    // narrowing below.
    const pairDelta: Record<string, unknown> =
      revertPartial === undefined ? (args.pairRewritten ?? {}) : {};
    try {
      if (updateResult?.effectiveProperties || Object.keys(pairDelta).length > 0) {
        // go-to-k/cdkd#8427: a filled write-only member is one the read never
        // returns, so it never enters a baseline from a provider's echo.
        const reported = updateResult?.effectiveProperties;
        const effective =
          reported && args.writeOnlyGaps
            ? withoutUnreadWriteOnlyLeaves(reported, {}, args.writeOnlyGaps.paths)
            : reported;
        const narrowed = effective
          ? collectNarrowedTopLevelKeys(
              args.writeOnlyGaps
                ? withoutUnreadWriteOnlyLeaves(newProperties, {}, args.writeOnlyGaps.paths)
                : newProperties,
              effective
            )
          : {};
        narrowedKeys = Object.keys(narrowed);
        const delta = { ...pairDelta, ...narrowed };
        if (Object.keys(delta).length > 0) {
          // Issue #1914: the delta is the provider's echo of a bag we
          // just resolved secrets INTO, and it is persisted below — so
          // this is a state-write surface, and fixing the revert without
          // it would have moved the disclosure rather than closed it.
          //
          // A reference cdkd never RESOLVED has no map entry, so the
          // provider's echo of AWS's value at its position cannot be
          // masked by value. That needs no mask (issue #2102): since
          // issue #2482 every CloudFormation service resolves, so what
          // AWS holds at a surviving token's span is ordinary data. A
          // MIXED leaf the payload kept LIVE was kept only because its
          // resolved halves equal what cdkd resolved
          // (`liveMatchesUnresolvedTokenFrame`), so the plaintext an
          // echo carries there is a map entry, and the source side's
          // mixed leaf is substituted over the echo by the readback
          // refusal below anyway.
          //
          // Positioned against `revertBaseline` — the SAME bag
          // `desiredProperties` was resolved from — and not against
          // `properties`, which is a different bag whenever an observed
          // capture exists.
          //
          // `STATE_SOURCED_READBACK_RULES`, NOT the `STATE_DERIVED_RULES`
          // that `redactRollbackRecord` uses on its own echo. Both grant
          // `trustAnyExpression`, which is right here for the same reason
          // it is right there: a persisted record holds no PUBLIC
          // expression, so any `{{resolve:...}}` leaf in the source is by
          // construction a secret. They differ on ARRAY descent, and the
          // rollback's justification for it does not carry over. There
          // the whole bag descends from resolving the journaled one, so
          // the two have identical structure; here `collectNarrowedTopLevelKeys`
          // derives the delta from `newProperties`, which is
          // `buildRevertNewProperties`'s merge of the AWS-CURRENT
          // snapshot with the resolved desired subtrees — so a top-level
          // key that did not drift comes from AWS and may be reordered.
          // BLIND positional descent over an equal-length,
          // differently-ordered array would write a sibling's expression
          // onto the wrong element: the #1904 wrong-reference class, on a
          // write path. Those leaves fall to the value scan instead,
          // which the `properties`-side map completion above keeps
          // complete.
          //
          // BLIND is load-bearing, and this paragraph used to omit it.
          // `descendArrays: false` refuses to pair by INDEX ALONE; it is
          // not a claim that cdkd never walks a readback array by index,
          // which has been false since the anchor pass for issue #2012.
          // This very constant selects that pass —
          // `isReadbackProjectedFromState` is exactly
          // `trustAnyExpression && !descendArrays && sourceIsSameGeneration`,
          // which `STATE_SOURCED_READBACK_RULES` satisfies — so the two
          // `redactSecretsForState` calls in this file that pass a SOURCE
          // (`--accept`'s new baseline and this one) run
          // `refuseUncertifiedReadbackPositions` after the path pass, and
          // its unkeyed-array arm DOES pair element i with element i.
          // What licenses that is `unkeyedArrayPairsByAnchors`: the index
          // counts match, every position whose SOURCE subtree carries no
          // dynamic reference is deep-equal on both sides, every
          // reference-bearing element carries a distinguishing anchor of
          // its own (or, being a bare reference leaf with no interior,
          // leans on the array's literal frame), and no two
          // reference-bearing elements share an order-insensitive anchor
          // signature. AWS's own unrewritten values are the evidence, so
          // the ORDER objection above is ANSWERED rather than assumed
          // away — a different argument from this flag's, not a
          // relaxation of it. Where the corroboration fails the array is
          // returned untouched BY THAT PASS and keeps whatever the path
          // pass left it, i.e. the value scan named above — with one
          // further qualifier, since `secrets` at this site is often
          // EMPTY (see the note below): on an empty map
          // `deriveReadbackNeedles` learns needles from the positions the
          // pass DID certify and `preferPositionDecisions` merges them
          // over the refused array, so "untouched" is true of the
          // position pass and not of the whole call. The sibling copies
          // of this rationale in `secret-redaction.ts` were corrected in
          // the #2012 lane; see `unkeyedArrayPairsByAnchors` for the two
          // measured shapes behind the last two conditions — a
          // `{Name:'db'} / {Name:''}` pair for the per-element evidence
          // rule, and `AWS::AmazonMQ::Broker.Users` for the pairwise
          // distinguishability one. Only the second is AmazonMQ.
          // (Until issue #2482 `preserveLiveValuesAtUnresolvedTokens`
          // was a second source, registering every live value it copied
          // in over an `ssm-secure` survivor; a survivor is no longer a
          // secret, so the value it copies needs no entry.) Since issue
          // #1944 the path pass DOES reach a KEY-IDENTIFIABLE array
          // element — an ECS `ContainerDefinitions[].Environment[]`, the
          // shape this advisory keeps landing in, is keyed by `Name` at
          // both levels — so the value scan is what covers the arrays
          // that carry no such key, which reach neither pass and would
          // land in `state.json` as plaintext without it.
          narrowedByLogicalId.set(
            outcome.logicalId,
            // Since issue #1926 this rules constant ALSO runs the
            // module's readback refusal, which substitutes a MIXED source
            // leaf (a reference embedded in surrounding text) over the
            // value this payload was about to persist. That is the right
            // default here for the same reason it is elsewhere — the
            // alternative is persisting a decrypted secret — but note
            // this site has no equivalent of the `--accept` arm's
            // post-write re-check above, so a leaf that a PUBLIC
            // reference reached through `cdkd import`'s warn path is
            // corrected silently rather than warned about -- UNLESS the
            // pass proved it public. `secrets` at this site stays empty
            // for a resource carrying no secret reference (the common
            // shape), so the populated-map decline does not apply; but it
            // is the SAME bag `resolveStateSecretExpressions` resolved the
            // baseline into, and the resolver files a per-bag proof for
            // each plain `ssm:` token whose parameter answered `String` /
            // `StringList` (issue #2036). A mixed leaf whose every token
            // is proven keeps the value AWS reported; any other still
            // takes the source expression.
            //
            // THE RULES CONSTANT FOLLOWS THE DESTINATION, as at the
            // `--accept` site (issue #2939 — the sibling question that
            // issue asked to be answered rather than assumed). A VALUE
            // from this delta is persisted ONLY into `observedProperties`
            // (the write loop below records a value against an observed
            // baseline and never into `properties`, which takes drops
            // alone), so wherever a redacted value lands it lands in a
            // drift baseline — the fail-closed constant's one
            // destination. The mask costs the same here as it does for
            // `cdkd import` / `refresh-observed`: a masked position
            // reports as drift, `--accept` refuses it and `--revert`
            // preserves the live value there, until a deploy rewrites the
            // baseline. The alternative at an uncertifiable position is
            // persisting the provider's echo of a DECRYPTED value. The
            // merge provenance of this bag (AWS-current non-drifted keys,
            // resolved desired subtrees) changes how OFTEN a position is
            // uncertifiable — a reordered echo of a non-drifted key —
            // never what a mask costs, and the refusal masks only where
            // the source spells a reference, so a reordered literal list
            // is untouched. On the `properties` arm the redacted values
            // are discarded by the loop below, so the non-failing
            // constant there changes nothing.
            //
            // go-to-k/cdkd#7353: a narrowed list that no longer pairs with
            // the baseline (AWS kept `upgrade` beside the reverted
            // `postgresql`) is value-scanned, which re-spells a literal the
            // record's `properties` hold in the clear; such a leaf is put
            // back BEFORE the uncertified-path overlay below.
            keepBaselineAtUncertifiedPaths(
              keepRecordedLiteralLeaves(
                delta,
                redactForState(delta, {
                  provenance:
                    stateResource.observedProperties !== undefined
                      ? 'state-baseline'
                      : 'state-readback',
                  secrets: secrets,
                  source: revertBaseline,
                }),
                stateResource.properties ?? {}
              ),
              [
                ...outcome.uncertifiedPaths,
                ...(outcome.noEchoParameterPaths ?? []),
                ...(outcome.derivedSecretPaths ?? []),
              ],
              // An uncertified path must keep the stored mask, even where
              // drift compared a legacy Method list against the template.
              stateResource.observedProperties ?? stateResource.properties ?? {}
            )
          );
        }
      }
    } catch (captureErr) {
      logger.warn(
        `  ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): reverted, but ` +
          `the provider's reported effective properties could not be read — ` +
          `${maskSecretsInText(describeAwsFailure(captureErr).detail, secrets)}`
      );
    }
    // go-to-k/cdkd#7025 step 6: the paths the post-revert verification
    // re-reads. A key the provider reported narrowing is left out: its
    // answer says what AWS applied there (a value it kept on purpose, as an
    // RDS cluster's withheld `EnableHttpEndpoint`, go-to-k/cdkd#5707), so it
    // is not a value AWS ignored. The value is recorded only against an
    // `observedProperties` baseline (see `runRevert`); without one, the next
    // `cdkd drift` reports the key again, as before this check existed.
    const verifiedPaths = outcome.changes
      .map((change) => change.path)
      .filter((path) => !narrowedKeys.includes(path.split('.', 1)[0] ?? ''));
    // go-to-k/cdkd#8430: the payload's schema-typed scalars, as the API stores them.
    const sentScalarTypes = await scalarTypeTreeFor(outcome.resourceType);
    tally.reverted.push({
      stackName: report.stackName,
      region: report.region,
      logicalId: outcome.logicalId,
      resourceType: outcome.resourceType,
      paths: verifiedPaths,
      driftedBefore: outcome.changes.map((change) => change.path),
      ...((updateResult?.withheld !== undefined || offFeatureDropped.length > 0) && {
        withheld: [...(updateResult?.withheld ?? []), ...offFeatureWithheld(offFeatureDropped)],
      }),
      differsFromSent: (live) =>
        sentDiffPaths(
          newProperties,
          live,
          verifiedPaths,
          provider,
          outcome.resourceType,
          stateResource.properties ?? {},
          sentScalarTypes
        ),
    });
    recordReturnedIdentity(args, updateResult, 'reverted');
  } catch (err) {
    // Distinguish "the AWS update failed" from "this resource type
    // does not support in-place update at all". The latter cannot be
    // fixed by retrying, nor by a deploy: after a drift the template still
    // matches state, so a deploy (`--replace` or not) plans no change for it.
    if (err instanceof ResourceUpdateNotSupportedError) {
      tally.totalUnsupported++;
      // go-to-k/cdkd#7362: only a refusal marked revert-owned
      // (`markRevertOwnedRefusal`: every `revertReplacementRefusal`, the
      // security-group revert guards, the ECS launch-type revert arm) words
      // the revert's remedy. Any other one (the class default, a provider's
      // create-only refusal) names a DEPLOY-path remedy (`--replace`, a new
      // resource version) that changes nothing here, so its text goes to the
      // debug log and the line names the re-create.
      let detail: string;
      if (isRevertOwnedRefusal(err)) {
        detail = maskSecretsInText(err.message, secrets);
      } else {
        logger.debug(
          safeMsg`  ${report.stackName}/${outcome.logicalId}: the provider's refusal: ${maskSecretsInText(err.message, secrets)}`
        );
        detail = maskSecretsInText(
          `${outcome.resourceType} (${outcome.logicalId}) cannot be updated in place, so reverting it would ` +
            `replace it, and a drift revert never replaces a resource. Nothing was changed; ${REVERT_RECREATE_REMEDY}.`,
          secrets
        );
      }
      logger.warn(
        safeMsg`  ⊘ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): could not revert — ${detail}`
      );
      return;
    }
    // go-to-k/cdkd#7357: a Cloud Control type with NO update handler (every
    // property create-only, e.g. `AWS::Lambda::LayerVersionPermission`) is
    // the same class: no retry can revert it, and the only change AWS accepts
    // is a replacement, which a drift revert never runs. Classified by the
    // structured signal the deploy engine's update-failure fallback reads
    // (exception name / async code down the cause chain, anchored on this
    // logical id), never by AWS's prose.
    //
    // No single deploy flag is the remedy: after a drift the template still
    // matches state, so a deploy (`--replace` or not) plans no change for the
    // resource, and `--recreate-via-cc-api` refuses a target already on Cloud
    // Control (`recreate-targets/validate.ts`): `REVERT_RECREATE_REMEDY`.
    if (isUpdateUnsupportedError(err, outcome.logicalId)) {
      tally.totalUnsupported++;
      const remedy = maskSecretsInText(
        `${outcome.resourceType} has no in-place update in Cloud Control (the type ships no UPDATE handler), ` +
          `so reverting it would replace the resource, which a drift revert never does: ${REVERT_RECREATE_REMEDY}.`,
        secrets
      );
      logger.warn(
        safeMsg`  ⊘ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): could not revert — ${remedy}`
      );
      return;
    }
    tally.totalFailed++;
    // Masked (issue #1914): this is the error from a call whose payload
    // carried resolved secrets, and AWS quotes the offending value.
    const msg = maskSecretsInText(describeAwsFailure(err).detail, secrets);
    logger.error(
      `  ✗ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): AWS update failed — ${msg}`
    );
  }
}

/**
 * What a revert's `update()` result says about a REPLACEMENT, or `undefined`
 * when the resource kept its identity: `wasReplaced`, or a physical id other
 * than the recorded one (go-to-k/cdkd#6638). Exported for the unit test.
 */
export function revertReplacementOf(
  recordedPhysicalId: string,
  updateResult: ResourceUpdateResult | undefined,
  resourceType: string
): string | undefined {
  if (updateResult === undefined) return undefined;
  const idChanged =
    typeof updateResult.physicalId === 'string' &&
    updateResult.physicalId !== '' &&
    updateResult.physicalId !== recordedPhysicalId;
  // Shown masked: a returned id is in no bag yet (go-to-k/cdkd#6716).
  const recordedShown = displayPhysicalId(resourceType, recordedPhysicalId);
  if (idChanged) {
    return `physical id ${recordedShown} became ${displayPhysicalId(resourceType, updateResult.physicalId)}`;
  }
  return updateResult.wasReplaced === true
    ? `reported a replacement under the same physical id ${recordedShown}`
    : undefined;
}

/** Record the identity and attributes a revert's `update()` returned. */
function recordReturnedIdentity(
  args: ApplyRevertUpdateArgs,
  updateResult: ResourceUpdateResult | undefined,
  verdict: 'reverted' | 'replaced'
): void {
  const { logger, report, reRecordedByLogicalId, outcome, stateResource, secrets, newProperties } =
    args;
  // go-to-k/cdkd#4476: the record takes the identity `update()`
  // returned, as the rollback replay's does (go-to-k/cdkd#4434): an
  // in-place update can return new attributes, and the #6638 backstop's
  // replacement a new physical id, which the record must name or
  // `cdkd export` and a later `Fn::GetAtt` read what AWS no longer has. `recordAfterRollbackUpdate` owns the
  // merge (wholesale on `wasReplaced`, key-wise in place, untouched
  // when none is returned, and the replaced physical id). Only its
  // `physicalId` and `attributes` are taken: this command records a
  // narrowing per key above, never the `properties` bag wholesale.
  //
  // In its own try: AWS has already been written, so a throw here must not
  // be re-reported as `AWS update failed`.
  try {
    if (updateResult !== undefined) {
      // A `NoEcho` declaration becomes mask-only needles BEFORE the
      // redaction below, as the deploy engine and the rollback
      // replay register it, or a custom resource's masked `Data`
      // lands in `state.json` in the clear.
      const noEchoDeclared = recordNoEchoAttributeValues(updateResult, secrets, newProperties);
      // go-to-k/cdkd#6655: a recorded identity id is kept; another one answered is warned.
      const next = recordAfterRollbackUpdate(stateResource, updateResult, (key) =>
        logger.warn(differingIdentityWarning(outcome.logicalId, outcome.resourceType, key))
      );
      // The attributes alone are scrubbed, by value, with the
      // revert's resolved secrets — `scrubResourceRecord`'s
      // `attributes` arm. The rest of the record is the one state
      // already holds, redacted when it was written.
      const keptAttributes =
        next.attributes === undefined
          ? undefined
          : keepRecordedAttributesOverMask(
              redactForState(next.attributes, {
                provenance: 'value-scan',
                secrets: secrets,
              }),
              next.attributes,
              stateResource.attributes,
              noEchoDeclared
            );
      // go-to-k/cdkd#4043 (review LOW-7): an attribute the record
      // declares `NoEcho` (`noEchoAttributeNames`) is kept `***`
      // whatever its type or length, as the deploy's save keeps
      // it; the value scan above cannot key a number or a short
      // value.
      const declaredNames = noEchoAttributeNamesOf(stateResource) ?? [];
      const attributes =
        keptAttributes === undefined || declaredNames.length === 0
          ? keptAttributes
          : Object.fromEntries(
              Object.entries(keptAttributes).map(([name, value]) => [
                name,
                declaredNames.includes(name) ? maskWholeValue(value) : value,
              ])
            );
      if (
        next.physicalId !== stateResource.physicalId ||
        !sameRecordedJson(attributes, stateResource.attributes)
      ) {
        reRecordedByLogicalId.set(outcome.logicalId, {
          physicalId: next.physicalId,
          attributes,
        });
      }
    }
  } catch (recordErr) {
    logger.warn(
      safeMsg`  ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ${verdict}, but the attributes the provider returned could not be recorded — ${maskSecretsInText(describeAwsFailure(recordErr).detail, secrets)}`
    );
  }
}
