import { clusterWrittenThrough } from '../../../provisioning/providers/rds/cluster-managed-member-keys.js';
import { ccBaselineOf } from '../../../deployment/complete-live-read.js';
import {
  withoutServiceAddedEntries,
  withServiceAddedDeciders,
} from '../../../provisioning/cc-service-added-entries.js';
import { buildReadCurrentStateContext } from '../../../deployment/read-current-state-context.js';
import {
  isHeldBeforePath,
  withoutHeldBeforeItems,
} from '../../../provisioning/cloud-control/elb-classic-held-before.js';
import { redactedSiblingsWithheld } from '../../../provisioning/sibling-owned-members/redacted-siblings.js';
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
  leftUnsettledItemsOf,
  owedItemsOf,
  owedMarks,
  unsettledItemsTopKey,
  withLeftUnsettled,
  withUnsettledItems,
  withUnsettledProperties,
  withoutUnsettledProperties,
} from '../../../state/unsettled-properties.js';
import {
  declaredEmptyProperties,
  declaredMembers,
  declaredSetProperties,
  declaredTrueProperties,
} from './baseline-keys.js';
import { natSecondaryReadback, natSecondaryRevert } from './nat-secondary-readback.js';
import { LIST_ENTRY_REMOVALS } from '../../../provisioning/cloud-control/list-entry-removals.js';
import { HIDDEN_PROPERTY } from '../../../provisioning/cloud-control/service-steps.js';
import { siblingRecordedSgRuleIds } from '../../../provisioning/sg-sibling-rules.js';
import { refuseCcGroupRevertChangingRules } from '../../../provisioning/providers/ec2/sg-revert-guard.js';
import { recordedInstanceImageId } from '../../../provisioning/providers/ec2/instance-volume-identity.js';
import { keepBaselineAtUncertifiedPaths } from './revert-live-values.js';
import {
  collectNarrowedTopLevelKeys,
  keepRecordedAttributesOverMask,
  sameRecordedJson,
} from './revert-payload.js';
import { ownArnsOf } from './compare-changes.js';
import type { ApplyRevertUpdateArgs } from './revert-outcome.js';
import type { ResourceUpdateResult } from '../../../types/resource.js';
import { sentDiffPaths } from './revert-verify.js';
import { orderableBefore } from './revert-own-order.js';
import { scalarTypeTreeFor } from '../../../provisioning/schema-scalar-coerce.js';
import { withWriteOnlyGapsFilled, withoutUnreadWriteOnlyLeaves } from './write-only-gaps.js';
import {
  offFeatureWithheld,
  revertBagWithoutOffFeatureSettings,
} from './revert-off-feature-settings.js';
import { unappliedMarkKeys } from '../../../deployment/deploy-engine/observed-capture-unapplied.js';
import { resentRemovalsOf, resentRemovalUpdate } from './revert-resend-removal.js';
import { keptPositions } from '../../../provisioning/kept-list-members.js';
import { withoutInjectedRemovals } from '../../../provisioning/update-removal.js';
import { maskedMarksNextDeploySends } from '../../../deployment/rollback-executor/masked-values-left.js';
import { refusedChangePaths, withUnappliedMarksKept } from './revert-unapplied-mark.js';
import {
  siblingRevertRefusal,
  stackResourceTypes,
  otherStackTypesNaming,
  siblingRecordEntries,
  siblingRevertWarning,
} from './revert-sibling.js';
import { tryGetTopLevelWriteOnlyProperties } from '../../../provisioning/write-only-properties.js';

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
  const hidden = HIDDEN_PROPERTY.get(outcome.resourceType);
  const entryLists = [
    ...(LIST_ENTRY_REMOVALS.get(outcome.resourceType)?.properties ?? []),
    ...(hidden === undefined ? [] : [hidden]),
  ];
  const keptMarks = [
    ...new Set([
      ...(await unappliedMarkKeys(stateResource, provider)),
      // A revert cannot see an entry a failed deploy added there, so the next deploy removes it.
      ...entryLists.filter((name) => unsettledPropertiesOf(stateResource).has(name)),
      ...maskedMarksNextDeploySends(stateResource, report.state.resources),
    ]),
  ];
  const convergeNames = new Set(
    [...unsettledPropertiesOf(stateResource)].filter((n) => !keptMarks.includes(n))
  );
  // A failed revert is asked for no other mark: a later --revert reads the rest from AWS.
  const owedByFailure = owedMarks();
  let sentByFailed: ReadonlyArray<Record<string, unknown>> = [];
  try {
    const readsHidden = convergeNames.size > 0 && provider.unsettledReadHides !== undefined;
    // Read before the revert is sent, as this can throw.
    const keepsLive =
      stateResource.provisionedBy !== 'cc-api' &&
      keptPositions(outcome.resourceType, newProperties).some(({ path }) =>
        convergeNames.has(String(path[0]))
      );
    if (readsHidden || keepsLive) {
      const journaled = await args.sentByFailedUpdates().catch((err: unknown) => {
        throw new Error(
          `nothing was sent: the rollback journal could not be read (${err instanceof Error ? err.message : String(err)})`,
          { cause: err }
        );
      });
      sentByFailed = journaled.get(outcome.logicalId) ?? [];
    }
    const revertPrevious = await settleUnsettledPrevious({
      provider,
      logicalId: outcome.logicalId,
      physicalId: stateResource.physicalId,
      resourceType: outcome.resourceType,
      recordedProperties: stateResource.properties ?? {},
      ccBaseline: ccBaselineOf(stateResource),
      names: convergeNames,
      attemptedItems: withoutHeldBeforeItems(unsettledItemsOf(stateResource)),
      previous: outcome.awsProperties,
      desired: newProperties,
      sent: readsHidden ? sentByFailed : [],
      warn: (message) => logger.warn(maskSecretsInText(message, secrets)),
    });
    // Cloud Control replaces each rule list it sends whole, dropping standalone sibling rules, so
    // refuse.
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
        revertPrevious['GroupName'] ?? stateResource.properties?.['GroupName'],
        await tryGetTopLevelWriteOnlyProperties(outcome.resourceType)
      );
    }
    const gaps = withWriteOnlyGapsFilled(
      newProperties,
      revertPrevious,
      args.writeOnlyGaps?.resolved,
      args.writeOnlyGaps?.names ?? [],
      args.writeOnlyGaps?.paths ?? [],
      args.writeOnlyGaps?.unreadable ?? [],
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
    // Older baselines may spell scalars as the template did, which Cloud Control and JSON-protocol
    // SDKs reject.
    let sentProperties = await convertReplayedScalars(outcome.resourceType, gaps.desired, [
      secrets,
    ]);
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
    ({ desired: sentProperties, previous: previousSent } = withServiceAddedDeciders(
      outcome.resourceType,
      { desired: sentProperties, previous: previousSent },
      stateResource.properties ?? {}
    ));
    // A write-only graft or a re-read unsettled key can change lists outside the planned paths.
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
    // Cloud Control's read can keep a setting after its feature is off (Redshift
    // LoggingProperties); sending it back re-enables it.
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
    const declaredBag =
      args.routedThroughCloudControl === true && stateResource.properties !== undefined
        ? await convertReplayedScalars(outcome.resourceType, stateResource.properties, [secrets])
        : undefined;
    const resentRemovals = resentRemovalsOf(outcome);
    const removal = resentRemovalUpdate(
      provider,
      outcome.resourceType,
      sentProperties,
      previousSent,
      resentRemovals
    );
    const sentResult = await withRetry(
      () =>
        provider.update(
          outcome.logicalId,
          stateResource.physicalId,
          outcome.resourceType,
          removal.properties,
          previousSent,
          // The desired bag is an AWS readback (empty may mean unset). expectedRegion is the state
          // key's region, which ambient clients may not match.
          {
            desiredFromAwsReadback: true,
            markAttempted: owedByFailure.markAttempted,
            declaredEmptyProperties: declaredEmptyProperties(stateResource.properties),
            declaredTrueProperties: declaredTrueProperties(stateResource.properties),
            declaredSetProperties: declaredSetProperties(stateResource.properties),
            // An unsettled record can lack a member the template declares.
            ...(unsettledPropertiesOf(stateResource).size === 0 &&
              stateResource.properties && {
                declaredMembers: declaredMembers(stateResource.properties),
                declaredBag,
              }),
            ...(outcome.resourceType === 'AWS::EC2::SecurityGroup' && {
              siblingSgRuleIds: new Set(
                siblingRecordedSgRuleIds(
                  stateResource.physicalId,
                  siblingRecordEntries(report, outcome.logicalId)
                ).keys()
              ),
            }),
            ...(outcome.resourceType === 'AWS::EC2::Instance' && {
              revertTemplateProperties: {
                BlockDeviceMappings: stateResource.properties?.['BlockDeviceMappings'],
                LaunchTemplate: stateResource.properties?.['LaunchTemplate'],
              },
              revertRecordedImageId: recordedInstanceImageId(
                stateResource.properties,
                stateResource.observedProperties
              ),
            }),
            ...(outcome.resourceType === 'AWS::Glue::Connection' && {
              revertTemplateProperties: {
                ConnectionInput: stateResource.properties?.['ConnectionInput'],
              },
            }),
            ...(outcome.resourceType === 'AWS::ApiGateway::Deployment' && {
              revertTemplateProperties: { StageName: stateResource.properties?.['StageName'] },
            }),
            ...(outcome.resourceType === 'AWS::DynamoDB::GlobalTable' &&
              unsettledPropertiesOf(stateResource).size === 0 && {
                revertTemplateProperties: { Replicas: stateResource.properties?.['Replicas'] },
              }),
            ...(outcome.resourceType === 'AWS::KinesisFirehose::DeliveryStream' && {
              revertTemplateProperties: stateResource.properties ?? {},
            }),
            maskSecrets: createSecretMasker(secrets),
            expectedRegion: report.region,
            recordedAttributes: stateResource.attributes,
            recordedCreateOnlyDrops: stateResource.acceptedCreateOnlyDrops,
            // The previous side is an AWS readback, not a template, so only a resent removal reads
            // as removed.
            removedProperties: removal.context.removedProperties,
          }
        ),
      outcome.logicalId,
      { logger: maskingRetryLogger(logger, secrets) }
    );
    const updateResult =
      removal.injected.length === 0
        ? sentResult
        : withoutInjectedRemovals(sentResult, removal.injected);
    // Backstop: a replacement already happened, so fail loudly but still record the new id, or the
    // new resource is orphaned.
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
          desired: withServiceAddedDeciders(
            outcome.resourceType,
            { desired: newProperties, previous: {} },
            stateResource.properties ?? {}
          ).desired,
          attemptedItems: withoutHeldBeforeItems(unsettledItemsOf(stateResource)),
          keptMembers: updateResult?.keptMembers,
          sent: sentByFailed,
        },
        (message) => logger.warn(maskSecretsInText(message, secrets))
      );
      // The revert was not told these, and its read cannot show them.
      const owed = owedItemsOf(stateResource);
      const owedNames = [...owed.keys()].map(unsettledItemsTopKey);
      // The proof read without the held-before evidence; a key it left unsettled keeps it.
      const stillUnsettled = unsettledPropertiesOf(converged);
      const keptItems = [...unsettledItemsOf(stateResource)].filter(
        ([path]) =>
          keptMarks.includes(unsettledItemsTopKey(path)) ||
          (isHeldBeforePath(path) && stillUnsettled.has(unsettledItemsTopKey(path)))
      );
      const settled = withUnsettledItems(
        withUnsettledProperties(
          withUnappliedMarksKept(converged, keptMarks, stateResource),
          owedNames
        ),
        new Map([...keptItems, ...owed])
      );
      const unproven = new Set([...unsettledPropertiesOf(converged), ...owedNames]);
      if (unproven.size < unsettledNames.size) {
        settledByRevert.set(outcome.logicalId, settled);
      }
    }
    const left = withLeftUnsettled([], updateResult);
    if (left.length > 0) {
      const base = settledByRevert.get(outcome.logicalId) ?? stateResource;
      settledByRevert.set(
        outcome.logicalId,
        withUnsettledItems(withUnsettledProperties(base, left), leftUnsettledItemsOf(updateResult))
      );
    }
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
    let narrowedKeys: readonly string[] = [];
    // Own try: AWS is already updated, so a throw here must not be reported as `AWS update
    // failed`.
    const pairDelta: Record<string, unknown> =
      revertPartial === undefined ? (args.pairRewritten ?? {}) : {};
    try {
      if (updateResult?.effectiveProperties || Object.keys(pairDelta).length > 0) {
        // A filled write-only member is never read back, so it must not enter a baseline from the
        // provider's echo.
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
          // The echo holds resolved secrets and is persisted below: redact it against
          // `revertBaseline`, the bag it was resolved from, not `properties`.
          narrowedByLogicalId.set(
            outcome.logicalId,
            // keepRecordedLiteralLeaves must run before the uncertified-path overlay.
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
                  resourceType: outcome.resourceType,
                }),
                stateResource.properties ?? {}
              ),
              [
                ...outcome.uncertifiedPaths,
                ...(outcome.noEchoParameterPaths ?? []),
                ...(outcome.derivedSecretPaths ?? []),
              ],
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
    const verifiedPaths = outcome.changes
      .map((change) => change.path)
      .filter((path) => !resentRemovals.includes(path.split('.', 1)[0] ?? ''))
      .concat(resentRemovals)
      .filter((path) => !narrowedKeys.includes(path.split('.', 1)[0] ?? ''));
    const sentScalarTypes = await scalarTypeTreeFor(outcome.resourceType);
    const keptForSiblings = redactedSiblingsWithheld(
      outcome.resourceType,
      stateResource.physicalId,
      revertBaseline ?? {},
      outcome.awsProperties,
      stateResource.properties,
      buildReadCurrentStateContext(
        report.state,
        outcome.logicalId,
        report.crossStackWriters?.siblings
      )
    );
    const withheld = [
      ...(updateResult?.withheld ?? []),
      ...offFeatureWithheld(offFeatureDropped),
      ...(args.nestedWithheld ?? []),
      ...keptForSiblings,
    ];
    const before = orderableBefore(stateResource, verifiedPaths, outcome.awsProperties);
    const cluster = clusterWrittenThrough(outcome, outcome.awsProperties, report.state.resources);
    tally.reverted.push({
      stackName: report.stackName,
      region: report.region,
      logicalId: outcome.logicalId,
      resourceType: outcome.resourceType,
      paths: verifiedPaths,
      ...(resentRemovals.length > 0 && { resentRemovals }),
      driftedBefore: [
        ...outcome.changes.map((change) => change.path),
        ...refusedChangePaths(outcome),
      ],
      ...(withheld.length > 0 && { withheld }),
      ...(before && { before }),
      // A kept member was sent back as it is, so only its path can show it still differs.
      differsFromSent: (live) => [
        ...sentDiffPaths(
          newProperties,
          withoutServiceAddedEntries(
            outcome.resourceType,
            live,
            newProperties,
            stateResource.properties ?? {}
          ),
          verifiedPaths,
          provider,
          outcome.resourceType,
          stateResource.properties ?? {},
          sentScalarTypes,
          stateResource.physicalId,
          ownArnsOf(stateResource),
          before
        ),
        ...keptForSiblings.map((kept) => kept.path),
      ],
      ...(cluster && { moves: cluster }),
    });
    recordReturnedIdentity(args, updateResult, 'reverted');
  } catch (err) {
    const kept = owedByFailure.keptOn(stateResource);
    if (kept !== stateResource) settledByRevert.set(outcome.logicalId, kept);
    if (err instanceof ResourceUpdateNotSupportedError) {
      tally.totalUnsupported++;
      // Only revert-owned refusals word a revert remedy; others name deploy-only remedies
      // (`--replace`) that change nothing here.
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
    // No deploy flag fixes this: the template still matches state, so a deploy plans no change.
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
    const msg = maskSecretsInText(describeAwsFailure(err).detail, secrets);
    logger.error(
      `  ✗ ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): AWS update failed — ${msg}`
    );
  }
}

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
  // Mask ids: a returned id is in no secret bag yet.
  const recordedShown = displayPhysicalId(resourceType, recordedPhysicalId);
  if (idChanged) {
    return `physical id ${recordedShown} became ${displayPhysicalId(resourceType, updateResult.physicalId)}`;
  }
  return updateResult.wasReplaced === true
    ? `reported a replacement under the same physical id ${recordedShown}`
    : undefined;
}

function recordReturnedIdentity(
  args: ApplyRevertUpdateArgs,
  updateResult: ResourceUpdateResult | undefined,
  verdict: 'reverted' | 'replaced'
): void {
  const { logger, report, reRecordedByLogicalId, outcome, stateResource, secrets, newProperties } =
    args;
  // Take only physicalId and attributes from the merge. Own try: AWS is already written, so a
  // throw is not an update failure.
  try {
    if (updateResult !== undefined) {
      // Register NoEcho values as mask needles before redaction, or they land in state.json in the
      // clear.
      const noEchoDeclared = recordNoEchoAttributeValues(updateResult, secrets, newProperties);
      const next = recordAfterRollbackUpdate(
        stateResource,
        updateResult,
        (key) =>
          logger.warn(differingIdentityWarning(outcome.logicalId, outcome.resourceType, key)),
        { held: stateResource, sent: newProperties }
      );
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
      // Declared NoEcho attributes are masked by name: the value scan misses numbers and short
      // values.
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
          ...(next.sameContentVersions && { sameContentVersions: next.sameContentVersions }),
        });
      }
    }
  } catch (recordErr) {
    logger.warn(
      safeMsg`  ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ${verdict}, but the attributes the provider returned could not be recorded — ${maskSecretsInText(describeAwsFailure(recordErr).detail, secrets)}`
    );
  }
}
