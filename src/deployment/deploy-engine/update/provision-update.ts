import { tokensIn } from './legacy-spelling.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../../secret-redaction/nested-stack/parameter-tables.js';
import { type DeployEngine } from '../../deploy-engine.js';
import type { ProvisionCounts, ResourceOutcomeSignal } from '../../deploy-engine.js';
import { recreateDirectionFor } from '../routing.js';
import { replaceResourceIdsFor } from '../../replace-resource-targets.js';
import { refuseUpdateRedactedReads } from './redacted-read-refusal.js';
import { takeCurrentVersions } from '../../same-content-versions.js';
import {
  findActionableSdkUnwired,
  findHandledUnwrittenCreateOnly,
  unwrittenCreateOnlyReplacement,
} from '../../../provisioning/property-coverage.js';
import {
  STATE_RESOURCES_MALFORMED,
  hasAddressablePhysicalId,
  unaddressableUpdateRefusalMessage,
} from '../../../state/malformed-resources-bag.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { readsChangedProperties } from '../../../provisioning/changed-properties-consumers.js';
import { awsEndpointOverrideActive } from '../../../utils/aws-client-defaults.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { markRefusedBeforeApplying } from '../../prior-attempt-scope.js';
import { recordedProtectionEvidence } from '../../../provisioning/recorded-protection.js';
import { convertScalars } from '../../scalar-coerce.js';
import { deploySecretCorpora } from '../coerce-resolved.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import {
  type PropertyChange,
  type ResourceChange,
  type ResourceState,
} from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { awaitPendingLambdaFunctionsReferencedBy } from '../../../provisioning/lambda-pending-functions.js';
import {
  type FreshNoEchoCeilingVerdict,
  grantSentence,
  isReplacementCeiling,
  keyOrderFreeJson,
  liveHoldsFreshLeaves,
} from '../../deploy-value-equality.js';
import { noEchoLeavesOf, valueAtCoordinate } from '../../secret-redaction.js';
import {
  maskedPropertyFingerprint,
  maskedPropertyFingerprintsOf,
  withRebaselinedFingerprints,
} from '../../masked-property-fingerprints.js';
import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
import { holdsNoSecretText } from '../../secret-redaction/consumed-references.js';
import { unprovenProducerWarning } from '../../../analyzer/diff-calculator/redaction-masks.js';
import {
  maskedMoveReadBy,
  noteMaskedMoves,
  readsOnlyTheSame,
  readsOnlyReferenceParameters,
} from '../producer-moves.js';
import { takenFnIfArms } from '../../recreate-target-readers.js';
import { readsOnlyUnchangedChildren } from '../../nested-output-reads.js';
import { hasMaskedReader, suppliesSentReader } from '../owed-readers.js';
import { passedSecretSendFailed } from '../../passed-secret-marks.js';
import { withRefreshedReadVersions } from '../read-provenance-moved.js';
import { readsProducerReplacedThisRun, setAtCoordinate } from './helpers.js';
import { resolveUpdateInputs } from './resolve-inputs.js';
import { markRepairedRecord } from './repeated-secret-repair.js';
import { compareWithRecord } from './compare-record.js';
import { finishUpdate } from './finish.js';
import { routeUnplannedPrefixRename } from './prefix-rename-route.js';
import { askUnaskedReplacement, lateReplacementApproval } from './late-approval.js';
import {
  emptiedKeys,
  filledInByDeploy,
  holdsHiddenCreateOnly,
  isUnreadableInPlaceCeiling,
  nestedCeilingMoved,
  raiseResolvedCreateOnlyReplacements,
  readersReplacedWith,
  withoutUnmovedCreateOnly,
} from './create-only-moves.js';
import { unwrittenCreateOnlyRefusal } from './refusal-text.js';
import { macWriteOnlyKeys, noEchoMacVerdicts } from './noecho-macs.js';
import { keptNoEchoMacSink } from '../noecho-macs.js';
import { withSplitTextRecorded } from './settle-split-pieces.js';
import { updatePolicyReplacementRefusal } from '../update-policy.js';
import {
  generatedNameInScope,
  getCurrentStackInstanceId,
} from '../../../provisioning/resource-name.js';

export async function provisionUpdate(
  engine: DeployEngine,
  logicalId: string,
  change: ResourceChange,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  template?: CloudFormationTemplate,
  parameterValues?: Record<string, unknown>,
  conditions?: Record<string, boolean>,
  counts?: ProvisionCounts,
  progress?: { current: number; total: number }
): Promise<ResourceOutcomeSignal | void> {
  const resolved = await resolveUpdateInputs(
    engine,
    logicalId,
    change,
    stateResources,
    stackName,
    template,
    parameterValues,
    conditions
  );
  await awaitPendingLambdaFunctionsReferencedBy(
    logicalId,
    resolved.resourceType,
    resolved.resolvedProps
  );
  const {
    resourceType,
    renderer,
    currentResource,
    oldResourceType,
    typeChanged,
    currentProps,
    context,
    updateSecrets,
    resolvedProps,
    lostChild,
    lostWithParent,
    staleCoordinates,
    staleUnmovedKeys,
    staleUnprovableKeys,
    desiredProps,
    noEchoSources,
    parameterCoordinates,
  } = resolved;
  const compared = await compareWithRecord(
    engine,
    logicalId,
    change,
    stateResources,
    template,
    counts,
    progress,
    resolved
  );
  const {
    splitPieces,
    desiredForSkipCheck,
    readsMovedVersion,
    desiredForSkipCheckAsWritten,
    allowedForRecord,
    createOnlyEvidence,
    witness,
    currentPropsAsWritten,
    witnessMigrates,
    otherFreshAt,
    pendingParameterLeaves,
    warnWitnessReplacement,
    suppliesFreshMaskOnlyValue,
    provenanceUnchanged,
    recordMatchesDesired,
    unprovenKeys,
    sendsUnproven,
    repairedRepeats,
    unsettledNames,
    movedAsWritten,
    applyAttributeOnlyUpdate,
    schemaCreateOnly,
    echoCandidates,
    readOnce,
    provenChangedAt,
  } = compared;
  const late = lateReplacementApproval(engine, {
    stackName,
    change,
    stateResources,
    template,
    counts,
  });
  const approveReplacementOf = late.approve;
  // The migration deploy must take the echo readback before the no-change skip below can return.
  if (
    witnessMigrates &&
    !typeChanged &&
    echoCandidates.length > 0 &&
    hasAddressablePhysicalId(currentResource)
  ) {
    await readOnce();
  }
  const unchangedApartFromHeal =
    !typeChanged &&
    lostChild === undefined &&
    recreateDirectionFor(engine.options, stackName, logicalId) === undefined &&
    recordMatchesDesired &&
    unsettledNames.size === 0;
  const mayTakeNoChangeSkip =
    unchangedApartFromHeal &&
    !readsMovedVersion &&
    change.nestedChildHeal !== true &&
    change.nestedStackTagsChanged !== true &&
    change.nestedOutputsRead !== true &&
    !(change.providerReplacement !== undefined && change.propertyChanges?.length === 0);
  // Sending a redacted read would be refused; skip instead, leaving the parent unmarked so the
  // next deploy rechecks.
  const healRowReadsRedacted =
    (change.nestedChildHeal === true || change.nestedOutputsRead === true) &&
    unchangedApartFromHeal &&
    !suppliesFreshMaskOnlyValue &&
    (context.redactedAttributeReads?.length ?? 0) > 0;
  if (healRowReadsRedacted && change.nestedChildHeal === true) {
    engine.logger.warn(
      safeMsg`${logicalId}: the nested stack is not updated to re-spell its SSM parameter name (go-to-k/cdkd#6282): its Parameters read a value cdkd stores masked. It is re-spelled by the next deploy that changes this nested stack; until then each deploy checks it again and repeats this warning.`
    );
  }
  const recordUnsent = (): void => {
    if (provenanceUnchanged.length > 0) {
      stateResources[logicalId] = withRefreshedReadVersions(
        stateResources[logicalId] ?? currentResource,
        provenanceUnchanged
      );
    }
    if (splitPieces.judged.size > 0) {
      stateResources[logicalId] = withSplitTextRecorded(
        stateResources[logicalId] ?? currentResource,
        splitPieces.judged,
        desiredProps,
        engine.secretsRun.perResourceInputFingerprints.get(logicalId)
      );
    }
  };
  if ((mayTakeNoChangeSkip && !suppliesFreshMaskOnlyValue) || healRowReadsRedacted) {
    if (repairedRepeats) markRepairedRecord(currentResource);
    recordUnsent();
    if (change.attributeChanges && change.attributeChanges.length > 0) {
      applyAttributeOnlyUpdate(change.attributeChanges);
      return;
    }
    engine.logger.debug(
      safeMsg`Skipping ${logicalId}: no actual changes after intrinsic function resolution`
    );
    engine.secretsRun.unsentUpdates.add(logicalId);
    if (counts) counts.skipped++;
    return;
  }

  // Never send the mask; must stay AFTER the no-change skip.
  refuseUpdateRedactedReads(engine, stackName, logicalId, change, resolved, compared);

  // Keep below the no-change skip and above every arm that hands the record to a provider. Nested
  // stacks address by name unless on Cloud Control.
  if (
    !(
      currentResource.resourceType === 'AWS::CloudFormation::Stack' &&
      currentResource.provisionedBy !== 'cc-api'
    ) &&
    !hasAddressablePhysicalId(currentResource)
  ) {
    throw markRefusedBeforeApplying(
      markNonRetryable(
        new CdkdError(
          unaddressableUpdateRefusalMessage(
            stackName,
            engine.stackRegion,
            logicalId,
            oldResourceType,
            engine.options.refusalRecovery
          ),
          STATE_RESOURCES_MALFORMED
        )
      )
    );
  }

  // Keep below the refusal: a refused UPDATE attempted nothing.
  engine.attemptedResolvedProps.set(logicalId, resolvedProps);

  // `requiresReplacement` may be only a ceiling; NoEcho is recorded as `***`, so only an AWS
  // readback proves such a value unmoved.
  const noEchoHeldPaths = new Set<string>();
  // Take before the block below lowers them. Use the SCHEMA: the diff flag misses write-only keys
  // and failed lookups.
  const isSchemaCreateOnly = (key: string): boolean =>
    (pendingParameterLeaves.get(key) ?? []).some((leaf) => {
      const full = [key, ...leaf.path.map(String)];
      return schemaCreateOnly.some(
        (path) => path.length <= full.length && path.every((segment, i) => segment === full[i])
      );
    });
  const parameterCreateOnlyPaths = new Set(
    (change.propertyChanges ?? [])
      .filter(
        (pc) =>
          (pc.requiresReplacement || isSchemaCreateOnly(pc.path)) &&
          pendingParameterLeaves.has(pc.path) &&
          otherFreshAt(pc.path).length === 0
      )
      .map((pc) => pc.path)
  );
  for (const key of staleUnprovableKeys) {
    engine.logger.warn(
      parameterCreateOnlyPaths.has(key)
        ? safeMsg`${logicalId}.${key} is recorded masked and reads a parameter whose NoEcho was removed, also outside the value it fed, so cdkd cannot prove the key unchanged and treats it as unchanged: a change to that parameter is not applied there. To apply one, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId}.`
        : safeMsg`${logicalId}.${key} is recorded masked and reads a parameter whose NoEcho was removed, also outside the value it fed, so cdkd cannot prove the key unchanged from its record: the readback decides this key.`
    );
  }
  // Never sent, so keep the previous NoEcho MAC: each MAC must describe what was last sent.
  const keepMac = keptNoEchoMacSink(engine, logicalId, parameterCreateOnlyPaths);
  for (const key of parameterCreateOnlyPaths) keepMac(key);
  const createOnlyInputs = {
    engine,
    logicalId,
    resourceType,
    template,
    current: currentPropsAsWritten,
    desired: desiredForSkipCheckAsWritten,
    physicalId: currentResource.physicalId,
  };
  const producerReplaced = (property: string): boolean =>
    readsProducerReplacedThisRun(engine, template, logicalId, stateResources, property);
  if (!typeChanged && splitPieces.proven.size > 0 && change.propertyChanges !== undefined) {
    change.propertyChanges = await withoutUnmovedCreateOnly(
      createOnlyInputs,
      change.propertyChanges,
      splitPieces.proven
    );
  }
  /** Public text beside a secret, written as before: only the secret can have moved. */
  const readsPublicPiece = (key: string): boolean => {
    const source = desiredProps[key];
    return (
      typeof source === 'object' &&
      source !== null &&
      holdsNoSecretText(updateSecrets, source) &&
      (!movedAsWritten(key) || readsOnlyReferenceParameters(source, context.parameters)) &&
      maskedPropertyFingerprintsOf(currentResource).get(key) === maskedPropertyFingerprint(source)
    );
  };
  const ceilingKeys = new Set(
    (change.propertyChanges ?? []).filter((pc) => pc.requiresReplacement).map((pc) => pc.path)
  );
  // A replaced upstream marks the row provisional again; `--replace-resource` is not provisional.
  const forced =
    replaceResourceIdsFor(engine.options.replaceResources, stackName)?.has(logicalId) === true;
  if (change.propertyChanges?.some((pc) => pc.requiresReplacement) === true) {
    const lowered: PropertyChange[] = [];
    for (const row of change.propertyChanges) {
      const { provisionalReplacement: _provisional, ...asked } = row;
      const pc = forced ? asked : row;
      if (!pc.requiresReplacement) {
        lowered.push(pc);
        continue;
      }
      if (parameterCreateOnlyPaths.has(pc.path)) {
        // The parameter block below compares the whole value, where a hidden part always differs.
        const stays =
          !forced &&
          !typeChanged &&
          (await isUnreadableInPlaceCeiling(createOnlyInputs, pc, producerReplaced)) &&
          !(await nestedCeilingMoved(createOnlyInputs, pc.path, false));
        lowered.push(stays ? { ...pc, requiresReplacement: false } : pc);
        continue;
      }
      if (!typeChanged && !forced && filledInByDeploy(createOnlyInputs, pc, resolvedProps)) {
        lowered.push({ ...pc, requiresReplacement: false });
        continue;
      }
      const freshLeaves = [
        ...otherFreshAt(pc.path),
        ...(pendingParameterLeaves.get(pc.path) ?? []),
      ];
      if (!forced && !typeChanged && readsPublicPiece(pc.path)) {
        noEchoHeldPaths.add(pc.path);
        lowered.push({ ...pc, requiresReplacement: false });
        continue;
      }
      if (!isReplacementCeiling(pc) && freshLeaves.length === 0) {
        lowered.push(pc);
        continue;
      }
      const nested =
        pc.nestedCreateOnlyCeiling === true ||
        (await isUnreadableInPlaceCeiling(createOnlyInputs, pc, producerReplaced));
      const moved = nested
        ? await nestedCeilingMoved(createOnlyInputs, pc.path, freshLeaves.length > 0)
        : movedAsWritten(pc.path);
      const conditionalVerdict =
        moved && !typeChanged && isReplacementCeiling(pc)
          ? engine.diffCalculator.conditionalReplacementVerdict?.(
              resourceType,
              pc.path,
              currentPropsAsWritten[pc.path],
              desiredForSkipCheckAsWritten[pc.path],
              {
                oldProperties: currentPropsAsWritten,
                newProperties: desiredForSkipCheckAsWritten,
                physicalId: currentResource.physicalId,
                generatedName: () => generatedNameInScope(resourceType, logicalId),
              }
            )
          : undefined;
      if (moved && conditionalVerdict !== false) {
        warnWitnessReplacement(pc.path);
        lowered.push(pc);
        continue;
      }
      if (freshLeaves.length > 0 && !nested) {
        // A Type change replaces anyway, and the record's provider describes the OLD type: no
        // read.
        if (typeChanged) {
          lowered.push(pc);
          continue;
        }
        const read = await readOnce();
        let verdict: FreshNoEchoCeilingVerdict;
        if ('failure' in read) {
          verdict = read.failure;
        } else if (!Object.prototype.hasOwnProperty.call(read.live, pc.path)) {
          verdict = 'not-readable';
        } else {
          verdict = liveHoldsFreshLeaves(read.live, resolved, pc.path, freshLeaves)
            ? 'held'
            : 'differs';
        }
        const parameterLeaves = pendingParameterLeaves.get(pc.path) ?? [];
        if (
          verdict === 'differs' &&
          parameterLeaves.length > 0 &&
          !('failure' in read) &&
          liveHoldsFreshLeaves(read.live, resolved, pc.path, otherFreshAt(pc.path))
        ) {
          engine.logger.warn(
            safeMsg`${logicalId}.${pc.path} is a create-only property fed by a NoEcho parameter, and cdkd cannot confirm AWS holds its current value (differs). It is not replaced, so a change to that value is not applied: to apply one, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId}.`
          );
          noEchoHeldPaths.add(pc.path);
          lowered.push({ ...pc, requiresReplacement: false });
          continue;
        }
        const unread = verdict !== 'held' && verdict !== 'differs' && !forced;
        if (
          unread &&
          parameterLeaves.length === 0 &&
          !passedSecretSendFailed(currentResource, pc.path) &&
          readsOnlyTheSame(engine, desiredProps[pc.path], conditions)
        ) {
          noEchoHeldPaths.add(pc.path);
          lowered.push({ ...pc, requiresReplacement: false });
          continue;
        }
        if (unread && maskedMoveReadBy(engine, desiredProps[pc.path], conditions) === 'unknown') {
          engine.logger.warn(unprovenProducerWarning(logicalId, pc.path));
          noEchoHeldPaths.add(pc.path);
          lowered.push({ ...pc, requiresReplacement: false });
          continue;
        }
        if (unread && (await resolved.sameText(pc.path))) {
          engine.logger.warn(
            safeMsg`${logicalId}.${pc.path} is a create-only property written from the same secret as before, and AWS could not confirm its value (${verdict}). It is not replaced: if the secret was rotated, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId} to apply the new value.`
          );
          noEchoHeldPaths.add(pc.path);
          lowered.push({ ...pc, requiresReplacement: false });
          continue;
        }
        if (verdict !== 'held') {
          // WARN, not debug: a replacement must never be unexplained. Never log the value.
          engine.logger.warn(
            safeMsg`${logicalId}.${pc.path} carries a NoEcho value that AWS could not confirm unchanged (${verdict}): replacement kept.`
          );
          lowered.push(pc);
          continue;
        }
        engine.logger.debug(
          safeMsg`${logicalId}.${pc.path} carries a NoEcho value AWS already holds: not replaced.`
        );
        noEchoHeldPaths.add(pc.path);
      }
      lowered.push({ ...pc, requiresReplacement: false });
    }
    change.propertyChanges = lowered;
  }
  if (!typeChanged && !forced) {
    for (const pc of change.propertyChanges ?? []) {
      if (
        !pc.requiresReplacement &&
        !noEchoHeldPaths.has(pc.path) &&
        otherFreshAt(pc.path).length > 0 &&
        (await holdsHiddenCreateOnly(createOnlyInputs, pc.path, ceilingKeys.has(pc.path)))
      ) {
        noEchoHeldPaths.add(pc.path);
        keptNoEchoMacSink(engine, logicalId, noEchoHeldPaths)(pc.path);
      }
    }
  }

  // No record shows whether such a producer moved, so only AWS can prove that this one holds it.
  if (
    mayTakeNoChangeSkip &&
    engine.secretsRun.unsentUnknown.size > 0 &&
    !suppliesSentReader(logicalId, engine.replacementRun.plan, template, conditions)
  ) {
    const { unchangedChildRuns, unsentUpdates, unsentUnknown } = engine.secretsRun;
    const unsent = new Set([...unchangedChildRuns, ...unsentUpdates, ...unsentUnknown]);
    for (const key of Object.keys(resolvedProps)) {
      const leaves = otherFreshAt(key);
      if (leaves.length === 0 || noEchoHeldPaths.has(key) || pendingParameterLeaves.has(key)) {
        continue;
      }
      const source = takenFnIfArms(desiredProps[key], conditions ?? {});
      if (!readsOnlyUnchangedChildren(source, unsent, engine.replacementRun.plan)) continue;
      const read = await readOnce();
      if ('failure' in read || !Object.hasOwn(read.live, key)) continue;
      if (liveHoldsFreshLeaves(read.live, resolved, key, leaves)) noEchoHeldPaths.add(key);
    }
  }

  const parameterSettledPaths = new Set<string>();
  const parameterHeldKeys = new Set<string>();
  const parameterUnreadablePaths: string[] = [];
  const readBackOther = new Set<string>();
  // Only unreported keys may be settled by MACs: replays never send unreadable ones, so AWS cannot
  // diverge from a MAC.
  const parameterUnreportedPaths = new Set<string>();
  if (pendingParameterLeaves.size > 0 && !typeChanged) {
    // Only opted-in types make this extra readback; others re-send (performance first).
    const consumerReadsBack =
      readsChangedProperties(resourceType, awsEndpointOverrideActive()) &&
      currentResource.provisionedBy !== 'cc-api' &&
      [...pendingParameterLeaves.keys()].some(
        (key) => !parameterCreateOnlyPaths.has(key) && otherFreshAt(key).length === 0
      );
    const mustRead = parameterCreateOnlyPaths.size > 0 || recordMatchesDesired || consumerReadsBack;
    const read = mustRead ? await readOnce() : undefined;
    const verdictAt = (key: string): FreshNoEchoCeilingVerdict => {
      if (read === undefined) return 'not-readable';
      if ('failure' in read) return read.failure;
      if (!Object.prototype.hasOwnProperty.call(read.live, key)) return 'not-readable';
      return liveHoldsFreshLeaves(read.live, resolved, key, pendingParameterLeaves.get(key) ?? [])
        ? 'held'
        : 'differs';
    };
    const lowered: PropertyChange[] = [];
    late.replacedAnyway =
      recreateDirectionFor(engine.options, stackName, logicalId) !== undefined ||
      lostWithParent !== undefined ||
      (change.propertyChanges ?? []).some(
        (other) =>
          other.requiresReplacement &&
          (!parameterCreateOnlyPaths.has(other.path) || movedAsWritten(other.path))
      );
    for (const pc of change.propertyChanges ?? []) {
      if (!parameterCreateOnlyPaths.has(pc.path)) {
        lowered.push(pc);
        continue;
      }
      const moved = movedAsWritten(pc.path);
      if (moved) {
        if (pc.requiresReplacement) warnWitnessReplacement(pc.path);
        lowered.push(pc);
        continue;
      }
      const verdict = verdictAt(pc.path);
      if (verdict === 'read-failed') {
        const denied = read !== undefined && 'failure' in read ? read.denied : undefined;
        throw markNonRetryable(
          new CdkdError(
            denied !== undefined
              ? safeMsg`${logicalId}.${pc.path} is a create-only property a NoEcho parameter feeds, and reading the resource back from AWS to compare it failed. cdkd does not replace a resource on a failed read. ${grantSentence(denied)} the deploy.`
              : safeMsg`${logicalId}.${pc.path} is a create-only property a NoEcho parameter feeds, and reading the resource back from AWS to compare it failed. cdkd does not replace a resource on a failed read: re-run the deploy.`,
            'NOECHO_READBACK_FAILED'
          )
        );
      }
      if (verdict === 'held') {
        parameterHeldKeys.add(pc.path);
        engine.logger.debug(
          safeMsg`${logicalId}.${pc.path} carries a NoEcho parameter value AWS already holds: not replaced.`
        );
      } else if (
        verdict === 'differs' &&
        provenChangedAt(pc.path, read) &&
        (await approveReplacementOf(pc, () => readersReplacedWith(createOnlyInputs, change, [pc])))
      ) {
        // Log the id, path and cause only, never the value.
        engine.logger.warn(
          safeMsg`${logicalId}.${pc.path} is a create-only property fed by a NoEcho parameter, and AWS, which reports it exactly, holds a different value: ${logicalId} is replaced.`
        );
        lowered.push({ ...pc, requiresReplacement: true });
        if (!late.replacedAnyway) engine.replacementRun.replacedFromInPlaceRow.add(logicalId);
        continue;
      } else {
        // Never replace on a readback's word alone: a provider may normalize what it echoes.
        const staleOnly = staleCoordinates.some((coordinate) => coordinate[0] === pc.path);
        if (verdict === 'differs' && provenChangedAt(pc.path, read)) {
          late.declined.add(pc.path);
        }
        const why = verdict === 'differs' ? late.differsWhy(pc.path) : verdict;
        engine.logger.warn(
          staleOnly
            ? safeMsg`${logicalId}.${pc.path} is a create-only property whose recorded value is only the NoEcho mask, and cdkd cannot confirm AWS holds its current value (${why}). It is not replaced, so a change to that value is not applied: to apply one, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId}.`
            : safeMsg`${logicalId}.${pc.path} is a create-only property fed by a NoEcho parameter, and cdkd cannot confirm AWS holds its current value (${why}). It is not replaced, so a change to that value is not applied: to apply one, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId}.`
        );
      }
      parameterSettledPaths.add(pc.path);
      lowered.push({ ...pc, requiresReplacement: false });
    }
    if (change.propertyChanges !== undefined) change.propertyChanges = lowered;
    if (read !== undefined) {
      for (const key of pendingParameterLeaves.keys()) {
        if (parameterCreateOnlyPaths.has(key)) continue;
        if (otherFreshAt(key).length > 0) continue;
        const verdict = verdictAt(key);
        if (verdict === 'held') {
          parameterSettledPaths.add(key);
          parameterHeldKeys.add(key);
        } else if (verdict === 'differs') {
          readBackOther.add(key);
        } else if (verdict === 'not-readable') {
          parameterUnreadablePaths.push(key);
          parameterUnreportedPaths.add(key);
        }
      }
    } else if (
      engine.noEchoRun.noEchoMacs?.settled() !== undefined &&
      currentResource.noEchoValueMacs !== undefined
    ) {
      const writeOnly = await macWriteOnlyKeys(resourceType, engine.noEchoRun.macWriteOnlyLookups);
      for (const key of pendingParameterLeaves.keys()) {
        if (parameterCreateOnlyPaths.has(key) || otherFreshAt(key).length > 0) continue;
        if (writeOnly?.has(key) === true) parameterUnreportedPaths.add(key);
      }
    }
  }

  const macInputs = {
    record: currentResource,
    templateProperties: desiredProps,
    sources: noEchoSources,
    pendingParameterLeaves,
    parameterCoordinates,
    staleCoordinates,
    movedAsWritten,
    unsettledNames,
    current: engine.noEchoRun.noEchoMacs?.settled(),
    inputBindings: engine.noEchoRun.noEchoMacInputBindings.get(logicalId),
  };
  const {
    confirmed: macConfirmedPaths,
    changed: macChangedPaths,
    readsOther: macReadsOther,
  } = noEchoMacVerdicts({ ...macInputs, candidates: parameterUnreportedPaths });
  for (const key of macConfirmedPaths) parameterSettledPaths.add(key);
  if (macConfirmedPaths.size > 0 || macChangedPaths.size > 0) {
    const decided = parameterUnreadablePaths.filter(
      (key) => !macConfirmedPaths.has(key) && !macChangedPaths.has(key)
    );
    parameterUnreadablePaths.splice(0, parameterUnreadablePaths.length, ...decided);
  }
  if (macConfirmedPaths.size > 0) {
    engine.logger.debug(
      safeMsg`${logicalId}: ${[...macConfirmedPaths].sort().join(', ')} carry the NoEcho parameter values they were last sent (their MACs match): not re-sent`
    );
  }
  if (macReadsOther.size > 0) {
    engine.logger.debug(
      safeMsg`${logicalId}: ${[...macReadsOther].sort().join(', ')} carry the NoEcho values they were last sent, but also read a value their MACs do not cover (a resource attribute, a plain parameter) with no equal, fully resolved input binding: compared as without a MAC`
    );
  }
  if (macChangedPaths.size > 0) {
    engine.logger.info(
      safeMsg`  ${logicalId}: sending ${[...macChangedPaths].sort().join(', ')}: a NoEcho parameter value it reads changed since the last deploy.`
    );
  }

  // Without this skip, a type with no update API (Lambda LayerVersion) gets replaced. Never skip a
  // recreate target.
  const confirmedPaths = new Set([...noEchoHeldPaths, ...parameterSettledPaths]);
  if (!sendsUnproven(confirmedPaths)) engine.secretsRun.sentUnprovenMask.delete(logicalId);
  // AWS holds what this deploy would send. Its readers may still hold what it held before.
  const recordedSame = new Set(macConfirmedPaths);
  const heldMoved = new Set<string>();
  let heldMove: 'moved' | 'unknown' | undefined;
  if (confirmedPaths.size > 0 && mayTakeNoChangeSkip) {
    const held = noEchoMacVerdicts({
      ...macInputs,
      candidates: new Set([...confirmedPaths].filter((key) => !macConfirmedPaths.has(key))),
    });
    for (const key of held.confirmed) recordedSame.add(key);
    for (const key of held.readsOther) {
      if (await resolved.inputsUnmoved(key)) recordedSame.add(key);
    }
    for (const key of confirmedPaths) {
      if (held.changed.has(key) || passedSecretSendFailed(currentResource, key)) heldMoved.add(key);
      else if (!recordedSame.has(key)) heldMove = 'unknown';
    }
    if (heldMoved.size > 0) heldMove = 'moved';
  }
  noteMaskedMoves(
    engine,
    logicalId,
    unprovenKeys.filter((key) => !recordedSame.has(key)),
    (key) =>
      movedAsWritten(key) ||
      heldMoved.has(key) ||
      macChangedPaths.has(key) ||
      readBackOther.has(key) ||
      producerReplaced(key) ||
      maskedMoveReadBy(engine, desiredProps[key], conditions) === 'moved',
    macConfirmedPaths,
    mayTakeNoChangeSkip &&
      recordMatchesDesired &&
      resourceType !== NESTED_STACK_RESOURCE_TYPE &&
      tokensIn(desiredForSkipCheck).length === 0 &&
      Object.entries(currentResource.properties).every(
        ([key, value]) => macConfirmedPaths.has(key) || !holdsMaskLeaf(value)
      )
  );
  // The two records compare equal, so only this tells a rollback that the value moved.
  engine.secretsRun.producerMovedKeys.set(
    logicalId,
    [...(engine.secretsRun.maskedMoves.get(logicalId)?.moved ?? [])].filter(
      (key) =>
        !movedAsWritten(key) &&
        maskedMoveReadBy(engine, desiredProps[key], conditions) === 'moved' &&
        holdsMaskLeaf(currentResource.properties[key])
    )
  );
  const sentForReaders =
    heldMove === 'moved'
      ? hasMaskedReader(logicalId, stateResources, template, conditions)
      : // What AWS reports back is served without a send.
        macConfirmedPaths.size > 0 &&
        suppliesSentReader(logicalId, engine.replacementRun.plan, template, conditions);
  if (heldMove === 'moved' && sentForReaders) engine.secretsRun.sentUnprovenMask.add(logicalId);
  if (
    confirmedPaths.size > 0 &&
    mayTakeNoChangeSkip &&
    !sentForReaders &&
    Object.keys(resolvedProps).every(
      (key) =>
        confirmedPaths.has(key) ||
        (otherFreshAt(key).length === 0 && !pendingParameterLeaves.has(key))
    )
  ) {
    engine.logger.debug(
      safeMsg`Skipping ${logicalId}: AWS already holds every NoEcho value it carries, and nothing else changed`
    );
    // Keys in `staleUnprovableKeys` keep stale leaves, or every later deploy reads them as moved
    // and refuses.
    const staleHeld = staleCoordinates.filter(
      (coordinate) =>
        typeof coordinate[0] === 'string' &&
        parameterHeldKeys.has(coordinate[0]) &&
        !staleUnprovableKeys.has(coordinate[0])
    );
    if (staleHeld.length > 0) {
      let properties = currentResource.properties;
      for (const coordinate of staleHeld) {
        properties = setAtCoordinate(
          properties,
          coordinate,
          valueAtCoordinate(resolvedProps, coordinate)
        );
      }
      const remaining = (noEchoLeavesOf(currentResource) ?? []).filter(
        (coordinate) =>
          !staleHeld.some((stale) => keyOrderFreeJson(stale) === keyOrderFreeJson(coordinate))
      );
      const { noEchoLeaves: _dropped, ...rest } = currentResource;
      const today = engine.secretsRun.perResourceInputFingerprints.get(logicalId) ?? {};
      const restamped = Object.fromEntries(
        [...staleUnmovedKeys]
          .filter((key) => parameterHeldKeys.has(key) && Object.hasOwn(today, key))
          .map((key) => [key, today[key]!])
      );
      stateResources[logicalId] = withRebaselinedFingerprints(
        {
          ...rest,
          properties,
          ...(remaining.length > 0 && { noEchoLeaves: remaining.map((c) => [...c]) }),
        },
        restamped
      );
    }
    recordUnsent();
    // AWS holds these values, so its answer serves a reader of this resource.
    const positioned = engine.noEchoRun.noEchoPositionedValues;
    positioned.set(
      logicalId,
      new Set([
        ...(positioned.get(logicalId) ?? []),
        ...[...confirmedPaths].map((key) => keyOrderFreeJson(resolvedProps[key])),
      ])
    );
    engine.secretsRun[heldMove === 'unknown' ? 'unsentUnknown' : 'unsentUpdates'].add(logicalId);
    engine.attemptedResolvedProps.delete(logicalId);
    if (change.attributeChanges && change.attributeChanges.length > 0) {
      applyAttributeOnlyUpdate(change.attributeChanges);
      return;
    }
    if (counts) counts.skipped++;
    return;
  }

  if (recordMatchesDesired && parameterUnreadablePaths.length > 0) {
    engine.logger.info(
      safeMsg`  ${logicalId}: re-sending ${parameterUnreadablePaths.join(', ')}, fed by a NoEcho parameter. AWS does not report the value back, so cdkd cannot tell whether it changed.`
    );
  }

  if (
    !typeChanged &&
    lostWithParent === undefined &&
    recreateDirectionFor(engine.options, stackName, logicalId) === undefined
  ) {
    const emptied = emptiedKeys(createOnlyInputs, resolvedProps);
    await raiseResolvedCreateOnlyReplacements({
      ...createOnlyInputs,
      emptied,
      change,
      templateProperties: desiredProps,
      judged: (key) =>
        ceilingKeys.has(key) ||
        confirmedPaths.has(key) ||
        (!emptied.has(key) && (pendingParameterLeaves.has(key) || otherFreshAt(key).length > 0)) ||
        unsettledNames.has(key),
      approve: approveReplacementOf,
      declinedError: late.declinedError,
    });
  }
  // A prefix rename must replace create-first: `update()` would delete the old copy early,
  // ignoring `UpdateReplacePolicy`.
  await routeUnplannedPrefixRename(engine, {
    stackName,
    logicalId,
    change,
    currentResource,
    resolvedProps,
    replacing: typeChanged || change.propertyChanges?.some((pc) => pc.requiresReplacement) === true,
    approveLate: approveReplacementOf,
    uncountCrossPrefixKept: () => {
      if (late.crossPrefixRefused && counts?.crossPrefixKept !== undefined)
        counts.crossPrefixKept--;
    },
  });
  const propertyDrivenReplacement =
    typeChanged ||
    change.propertyChanges?.some((pc) => pc.requiresReplacement) ||
    change.prefixRename !== undefined;
  // Scope recreate targets to the validated stack: nested engines inherit options, and
  // `recreateFlagged` skips the stateful guard.
  const recreateTargets =
    engine.options.recreateTargets?.stackName === stackName
      ? engine.options.recreateTargets
      : undefined;
  const recreateViaCcApi = recreateTargets?.viaCcApi.has(logicalId) ?? false;
  const recreateViaSdkProvider = recreateTargets?.viaSdkProvider.has(logicalId) ?? false;
  const recreateFlagged = recreateViaCcApi || recreateViaSdkProvider;
  const replacementChanges = (change.propertyChanges ?? []).filter((pc) => pc.requiresReplacement);
  const policyReplacement =
    !typeChanged &&
    !recreateFlagged &&
    lostWithParent === undefined &&
    replacementChanges.length > 0 &&
    replacementChanges.every((pc) => pc.updatePolicyReplacement === true);
  if (policyReplacement) {
    const refusal = updatePolicyReplacementRefusal(
      logicalId,
      template?.Resources?.[logicalId],
      resolvedProps,
      replacementChanges.map((pc) => pc.path),
      getCurrentStackInstanceId() !== undefined
    );
    if (refusal !== undefined) {
      throw markRefusedBeforeApplying(
        markNonRetryable(new CdkdError(refusal, 'UPDATE_POLICY_REPLACEMENT_REFUSED'))
      );
    }
  }
  const needsReplacement =
    propertyDrivenReplacement || recreateFlagged || lostWithParent !== undefined;
  if (needsReplacement) takeCurrentVersions(resolvedProps);

  const askUnasked = (notUpdatable: boolean, nothingSent = false): Promise<void> =>
    askUnaskedReplacement({
      engine,
      change,
      late,
      readers: (rows) => readersReplacedWith(createOnlyInputs, change, rows),
      notUpdatable,
      nothingSent,
    });
  if (needsReplacement && lostWithParent === undefined) await askUnasked(false);

  // Never replace only because a `--prefer-sdk-route` drop flag went away; `--replace` or
  // `--recreate-via-cc-api` opts in.
  if (
    propertyDrivenReplacement &&
    !typeChanged &&
    !recreateFlagged &&
    lostWithParent === undefined &&
    engine.options.replace !== true &&
    currentResource.provisionedBy !== 'cc-api'
  ) {
    const unwritten = unwrittenCreateOnlyReplacement(
      resourceType,
      (
        await convertScalars(resourceType, currentProps, {
          secretCorpora: deploySecretCorpora(engine, updateSecrets),
        })
      ).properties,
      desiredForSkipCheck,
      allowedForRecord,
      createOnlyEvidence,
      (change.propertyChanges ?? [])
        .filter((pc) => pc.requiresReplacement && pc.updatePolicyReplacement !== true)
        .map((pc) => pc.path)
    );
    if (unwritten.length > 0) {
      throw markRefusedBeforeApplying(
        markNonRetryable(
          new CdkdError(
            unwrittenCreateOnlyRefusal({
              logicalId,
              resourceType,
              unwritten,
              routeDriving: findActionableSdkUnwired(
                resourceType,
                desiredForSkipCheck,
                allowedForRecord,
                currentProps
              ).map(({ property }) => property),
              nested: engine.options.parentStackInfo !== undefined,
              nowWritten: findHandledUnwrittenCreateOnly(
                resourceType,
                currentProps,
                createOnlyEvidence
              ),
              evidence: [...createOnlyEvidence],
              protectionEvidence: recordedProtectionEvidence(
                resourceType,
                currentProps,
                currentResource.observedProperties,
                engine.stackRegion
              ),
            }),
            'CREATE_ONLY_DROP_NEEDS_REPLACEMENT'
          )
        )
      );
    }
  }

  return finishUpdate(engine, {
    logicalId,
    change,
    stateResources,
    stackName,
    template,
    parameterValues,
    conditions,
    counts,
    progress,
    resourceType,
    renderer,
    currentResource,
    oldResourceType,
    typeChanged,
    currentProps,
    updateSecrets,
    resolvedProps,
    lostChild,
    lostWithParent,
    desiredForSkipCheckAsWritten,
    witness,
    currentPropsAsWritten,
    otherFreshAt,
    pendingParameterLeaves,
    unsettledNames,
    movedAsWritten,
    confirmedPaths,
    macChangedPaths,
    propertyDrivenReplacement,
    recreateViaCcApi,
    recreateViaSdkProvider,
    recreateFlagged,
    needsReplacement,
    policyReplacement,
    askBeforeUpdateReplaces: (nothingSent) => askUnasked(true, nothingSent),
  });
}
