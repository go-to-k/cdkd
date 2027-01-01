import { resetRemovedKeys } from './removed-key-resets.js';
import { appendSettingsUpdater } from './shared-data-lake-settings.js';
import {
  CLASSIC_ELB_STICKINESS_SENT_PATH,
  classicElbRecordedPolicySides,
} from './elb-classic-held-before.js';
import type { CloudControlProvider } from '../cloud-control-provider.js';
import { UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { isDeepStrictEqual } from 'node:util';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  CC_SILENT_NOOP_TAG,
  failsOnUnappliedUpdate,
  keepStepUnapplied,
  formatUnappliedPath,
  resender,
  unappliedTopLevelNames,
  unappliedDeclaredPaths,
  withPreviousAtPaths,
} from './unapplied-update.js';
import {
  NETWORK_INTERFACE_TYPE,
  SECONDARY_ADDRESS_KEY,
  applyUnappliedSecondaryAddresses,
  secondaryAddressesNeedApplying,
} from './eni-secondary-addresses.js';
import { assertEksAutoModeToggleComplete } from './eks-auto-mode-toggle.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { withGuardDutyDetectorReadBackOps } from '../guardduty-detector-patch.js';
import { withServiceAddedEntriesKept } from '../cc-service-added-entries.js';
import { withListenerRuleConditionOps } from '../elbv2-listener-rule-patch.js';
import { withChangedElbv2Attributes } from '../elbv2-attributes-patch.js';
import {
  describeNonModifiableOptionSettings,
  withRdsOptionGroupReadBackSettingsPruned,
} from '../rds-option-group-patch.js';
import {
  hasCcReadBackDefaultPaths,
  staleCopiesPurpose,
  withCcReadBackDefaultRemovals,
} from '../cc-read-back-default-paths.js';
import {
  hasCcReadBackEmptyKeys,
  withCcReadBackEmptyKeyRemovals,
} from '../cc-read-back-empty-keys.js';
import { withCcReadBackExclusiveKeyRemovals } from '../cc-read-back-exclusive-keys.js';
import { withCcReadBackShapeKeyRemovals as shapeKeyRemovals } from '../cc-read-back-shape-keys.js';
import {
  markAttemptedAliasEntries,
  withAliasesLeftUnsettled,
  withCcReadModelAliasOps,
} from '../cc-read-model-aliases.js';
import { retryDebugLogs, sendWithEmptyKeyRetry } from '../cc-model-validation-empty-key-retry.js';
import {
  isApiGatewayV2Import,
  splitApiGatewayV2ImportPatch,
} from '../apigwv2-body-import-patch.js';
import { onlySecretReferencesDiffer } from '../secret-reference-immutable.js';
import { adoptUnchangedCreateOnly } from './unchanged-create-only.js';
import { maskDeep, maskerOrIdentity } from '../masked-retry-logger.js';
import {
  getTopLevelKeysHoldingUnreadableCreateOnly,
  getSettledWriteOnlyPropertyPaths,
  getWriteOnlyKeysKeptWhenOmitted,
  isWriteOnlyKeyRefusedOnUpdate,
} from '../write-only-properties.js';
import {
  getReadOnlyPropertyPaths,
  getTopLevelDeployAttributeNames,
} from '../read-only-properties.js';
import { getCreateOnlyPropertyPaths } from '../create-only-properties.js';
import { identifierMover, markMovedIdentifier } from './moved-identifier.js';
import {
  nestedCreateOnlyGaps,
  nestedReadOnlyGaps,
  withCarriedCreateOnlyMembers,
  withMeasuredRemovedObjects,
  writesTopLevelObject,
} from '../cc-nested-create-only-patch.js';
import { patchWrittenTopLevelKeys } from '../cc-readback-omitted-removals.js';
import { markTouched, markTouchedKeysOnFailure, notingRequest } from './failed-update-marks.js';
import { sendWithoutRefusedUnchanged, unchangedResentKeys, type UpdateMarks } from './unchanged-write-only-resend.js'; // prettier-ignore
import { resendWhileInstanceChanges } from './replication-instance-resend.js';
import { retryHandlerToken } from './handler-token-retry.js';
import { settleSecondCallRefusal } from './feature-group-second-call.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { stringifyJsonProperties, stripNullValues } from './shared.js';
import { withDeclaredSubscription, withoutWhatInlineChildHolds } from './inline-parent-hold.js';
import { withSnsClientInCcRegion } from './sns-topic-subscriptions.js';
import { settleLatticeTargets } from './lattice-draining-targets.js';
import { IdScrubLog, inIdLogScope, holdsSecretDerivedLeaf } from './id-log.js';
import { shiftAliasThroughCodeDeploy } from './codedeploy-alias-update.js';
import { runUpdateSteps } from './update-steps.js';
import { addHiddenSent, serviceStepOf, strippable, takeStepResult } from './service-steps.js';
import { fitUpdate } from './oversized-update.js';
import { applyRefusedUpdate, explainRefusedUpdate } from './service-tag-types.js';
import { applyOmicsWorkflowUpdate } from './omics-workflow-update.js';
import { noteRefusal, objectResendOf, stopInterruptedResend } from './whole-object-resend.js';
import { applyRemovalAfterUpdate } from './after-update-steps.js';
import { settleSystemTableKey } from './redshift-system-tables.js';
import { confirmNatClear } from './nat-clear.js';
import { readCcResourceModelOutcome } from './read.js';
import { classicElbPoliciesHeld, confirmedUpdate } from './late-apply-settle.js';
import { CLASSIC_ELB_RESOURCE_TYPE } from './elb-classic-policy-detach.js';
import { awaitRefusalEdgeTarget } from '../deferred-refusal-edges.js';
import { cfnIgnoredKeysOf, cfnIgnoredKeysWarning, withoutKeys } from './cfn-ignored-keys.js';
import { sendWithoutMootRemovals } from '../cc-moot-removals.js';
import { sendOneConfigurationAtATime } from './lone-configuration-resend.js';
import { resendWhileSecretNameHeld, withDataSyncSecretMove } from './datasync-secret-move.js';
import { ccKeptRemovalKeysToOmit } from '../cc-top-level-removals.js';
import { dropUnsentReadds } from '../cc-kept-removal-revert.js';
import { restoreCognitoVerification, withCognitoRemovals } from '../cc-cognito-removals.js';
import { withDeclaredTokenLifetimes } from '../cc-cognito-token-units.js';
import { withNatGatewayRulesRemoved } from '../cc-switch-removals.js';
import { withCcRemovalReadBackResets } from '../cc-eni-allocation-removals.js';
import { dropDeclaredReadOnlyPaths } from '../cc-declared-read-only-paths.js';
import { withReadOnlyElementPaths } from './declared-read-only.js';
import {
  carryPurpose,
  requireFeatureKeysModel,
  exclusiveKeysModel,
  requireModelBeforeSend,
  updateLiveModelOf,
  writeOnlyPropertiesOrRefuse,
} from './update-live-read.js';
import { ccS3SwitchKeepsWarning } from '../firehose-s3-switch.js';
import { withInstanceDeleteOnTerminationOps } from './ec2-instance-block-devices.js';
import { keysCarryingNoWriteOnlyValue, writeOnlyKeysSent } from './nested-write-only-keys.js';
import { withMaskedReadMembersResent, withoutMaskedPlaceholders } from './read-masked-members.js';
import {
  applyClearedSiblings,
  clearedSiblingBudgetOf,
  settleClearedSiblings,
} from './cleared-sibling-resend.js';
import {
  absentDeclaredKeyResendLine,
  absentDeclaredKeyResender,
  absentKeyBudgetOf,
} from './update-absent-declared-keys.js';

export {
  reimportApiGatewayV2,
  readApiGatewayV2DefinitionObject,
} from './update-apigwv2-reimport.js';
import { forgetSecretsWrittenThrough } from '../secret-written-versions.js';

export async function update(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  declared: Record<string, unknown>,
  recordedPrevious: Record<string, unknown>,
  recordedContext?: UpdateContext
): Promise<ResourceUpdateResult> {
  forgetSecretsWrittenThrough(resourceType, [physicalId, declared['SecretId']]);
  const updater = await appendSettingsUpdater(
    resourceType,
    declared,
    recordedPrevious,
    recordedContext
  );
  if (updater !== undefined) {
    return updater.update(logicalId, physicalId, resourceType, declared, recordedPrevious, recordedContext); // prettier-ignore
  }
  await awaitRefusalEdgeTarget(logicalId, resourceType, declared);
  // Every line that can name the identifier, and the thrown error, must go through `idLog`.
  const mask = maskerOrIdentity(recordedContext?.maskSecrets);
  const idLog = new IdScrubLog(
    this.logger,
    mask,
    holdsSecretDerivedLeaf(declared, mask) || holdsSecretDerivedLeaf(recordedPrevious, mask)
  );
  idLog.addId(physicalId);
  return inIdLogScope(idLog, async () => {
    const checkRegion = (): Promise<void> =>
      this.assertRecordedRegionAgainstClient(
        'pre-update',
        recordedContext?.expectedRegion,
        resourceType,
        logicalId,
        physicalId
      );
    const {
      properties,
      previous: previousProperties,
      context,
    } = await withoutWhatInlineChildHolds(
      {
        resourceType,
        logicalId,
        clients: {
          ec2: async () => {
            await checkRegion();
            return this.ec2ClientInCcRegion(resourceType, logicalId, physicalId);
          },
          sns: async (use) => {
            await checkRegion();
            return withSnsClientInCcRegion(this, use);
          },
        },
        logger: idLog,
      },
      physicalId,
      declared,
      recordedPrevious,
      recordedContext
    );
    const result = await confirmedUpdate(
      this,
      {
        logicalId,
        resourceType,
        physicalId,
        desired: properties,
        previous: previousProperties,
        context,
        log: idLog,
      },
      async (previous = previousProperties, id = physicalId) => {
        const result = await this.updateInIdLogScope(
          logicalId,
          id,
          resourceType,
          properties,
          previous,
          context,
          idLog
        );
        return applyRemovalAfterUpdate(resourceType, previous, properties, {
          logicalId,
          physicalId: id,
          context,
          result,
          region: () => this.cloudControlClient.config.region(),
          cloudControl: this.cloudControlClient,
          debug: (message) => idLog.debug(message),
          warn: (message) => idLog.warn(message),
        });
      }
    );
    const left = withAliasesLeftUnsettled(
      resourceType,
      result,
      { previous: previousProperties, desired: properties },
      context
    );
    return properties === declared ? left : withDeclaredSubscription(left, declared);
  });
}

export async function applyUpdateInIdLogScope(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context: UpdateContext | undefined,
  idLog: IdScrubLog
): Promise<ResourceUpdateResult> {
  idLog.debug(`Updating resource ${logicalId} (${resourceType}), physical ID: ${physicalId}`);

  // Must run before every AWS call, including DescribeType.
  await this.assertRecordedRegionAgainstClient(
    'pre-update',
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId
  );

  assertEksAutoModeToggleComplete({
    resourceType,
    logicalId,
    physicalId,
    properties,
    previousProperties,
  });

  // `target.physicalId` follows a send that moved the identifier; later reads and errors must use
  // the moved id.
  const [sentTo, target] = [physicalId, { logicalId, physicalId, resourceType }];
  try {
    const ignoredKeys = await cfnIgnoredKeysOf(resourceType, [properties, previousProperties]);
    const ignoredWarning = cfnIgnoredKeysWarning(logicalId, resourceType, properties, ignoredKeys);
    if (ignoredWarning !== undefined) idLog.warn(ignoredWarning);
    const kept = ccKeptRemovalKeysToOmit(resourceType, properties, previousProperties);
    const omit = new Set([...ignoredKeys, ...kept]);
    const cleanPreviousProperties = stringifyJsonProperties(
      resourceType,
      withoutKeys(stripNullValues(previousProperties) as Record<string, unknown>, omit)
    );
    const cleanProperties = stringifyJsonProperties(
      resourceType,
      withoutKeys(stripNullValues(properties) as Record<string, unknown>, omit)
    );

    const moveTarget = identifierMover(target, cleanPreviousProperties, cleanProperties, idLog);
    await settleSystemTableKey(
      target,
      cleanProperties,
      cleanPreviousProperties,
      context,
      () => this.cloudControlClient.config.region(),
      (message) => idLog.warn(message)
    );
    const live = updateLiveModelOf(this, target, idLog);
    if (resourceType === 'AWS::Cognito::UserPool') {
      await restoreCognitoVerification(
        previousProperties,
        cleanProperties,
        cleanPreviousProperties,
        physicalId,
        context,
        () => live.readRequired('restore the Cognito verification settings', true),
        () =>
          idLog.warn(
            `${logicalId}: rollback could not verify the prior WebAuthnUserVerification setting. Check the user pool and restore its verification requirement before retrying.`
          )
      );
    }
    dropUnsentReadds(resourceType, context, properties, previousProperties, cleanProperties);
    addHiddenSent(resourceType, cleanPreviousProperties, cleanProperties, context);

    const cleaned = { previous: cleanPreviousProperties, desired: cleanProperties };
    await resetRemovedKeys(resourceType, cleaned, context, () => live.read());

    await adoptUnchangedCreateOnly(
      resourceType,
      cleanPreviousProperties,
      cleanProperties,
      context?.maskSecrets
    );
    const resend = objectResendOf(idLog, resourceType);
    const gen = resender(this.patchGenerator, cleanProperties, context, ...resend);

    const shifted =
      (await shiftAliasThroughCodeDeploy(this, {
        logicalId,
        physicalId,
        resourceType,
        properties: cleanProperties,
        previousProperties: cleanPreviousProperties,
        context,
        mask: maskerOrIdentity(context?.maskSecrets),
      })) === 'shifted';
    if (shifted) cleanPreviousProperties['FunctionVersion'] = cleanProperties['FunctionVersion'];
    // CodeDeploy wrote the alias, so an empty patch still sent something.
    const sentNothing = shifted ? {} : { sentNothing: true as const };

    let patch = gen(cleanPreviousProperties);

    if (patch.length === 0) {
      this.logger.debug(`No property changes detected for ${logicalId}, skipping update`);
      return { physicalId, wasReplaced: false, ...sentNothing };
    }
    const readOnly = withReadOnlyElementPaths(resourceType, await getReadOnlyPropertyPaths(resourceType)); // prettier-ignore
    const bags = [cleanPreviousProperties, cleanProperties];
    if (dropDeclaredReadOnlyPaths(bags, readOnly, { resourceType, logicalId, physicalId })) {
      patch = gen(cleanPreviousProperties);
      if (patch.length === 0) return { physicalId, wasReplaced: false, ...sentNothing };
    }

    let changesBeforeReplay = patch;
    // CC's read model lacks write-only props: strip them from previous so they are re-added,
    // except unchanged ones CC refuses or the handler keeps when omitted.
    const attributeNamesLookup = getTopLevelDeployAttributeNames(resourceType);
    const writeOnlyProperties = await writeOnlyPropertiesOrRefuse(
      resourceType,
      logicalId,
      physicalId
    );
    const readable = keysCarryingNoWriteOnlyValue(resourceType, cleanProperties, context);
    const resentWriteOnly = new Set([...writeOnlyProperties].filter((k) => !readable.has(k)));
    if (writeOnlyProperties.size > 0) {
      // These stripped copies serve only the tag-only comparison, never the wire patch.
      if (resourceType === 'AWS::EC2::Volume' && context?.desiredFromAwsReadback) {
        const previous = { ...cleanPreviousProperties };
        const desired = { ...cleanProperties };
        const paths = getSettledWriteOnlyPropertyPaths(resourceType).map((path) => path.join('.'));
        if (dropDeclaredReadOnlyPaths([previous, desired], paths)) {
          changesBeforeReplay = resender(this.patchGenerator, desired, context, ...resend)(previous); // prettier-ignore
        }
      }
      const keptWhileUnchanged = new Set([
        ...getTopLevelKeysHoldingUnreadableCreateOnly(resourceType, cleanProperties),
        ...readable,
      ]);
      const keptWhenOmitted = getWriteOnlyKeysKeptWhenOmitted(
        resourceType,
        cleanProperties,
        cleanPreviousProperties,
        writeOnlyKeysSent(writeOnlyProperties, readable, cleanProperties, cleanPreviousProperties)
      );
      const previousWithoutWriteOnly = { ...cleanPreviousProperties };
      // A write-only secret ref never compares equal: the engine names those left unchanged.
      const unchangedSecret = context?.unchangedWriteOnlySecretProperties;
      for (const propertyName of strippable(resourceType, writeOnlyProperties, cleanProperties)) {
        const previous = cleanPreviousProperties[propertyName];
        const desired = cleanProperties[propertyName];
        if (
          unchangedSecret?.has(propertyName) === true &&
          keptWhenOmitted.has(propertyName) &&
          onlySecretReferencesDiffer(desired, previous, context?.maskSecrets)
        ) {
          previousWithoutWriteOnly[propertyName] = desired;
          idLog.debug(
            `${logicalId}: ${propertyName} is left out of the patch: its secret version is the one last sent`
          );
          continue;
        }
        if (
          (keptWhileUnchanged.has(propertyName) || keptWhenOmitted.has(propertyName)) &&
          isDeepStrictEqual(previous, desired)
        ) {
          continue;
        }
        if (
          keptWhenOmitted.has(propertyName) &&
          isWriteOnlyKeyRefusedOnUpdate(resourceType, propertyName) &&
          onlySecretReferencesDiffer(desired, previous, context?.maskSecrets)
        ) {
          previousWithoutWriteOnly[propertyName] = desired;
          continue;
        }
        delete previousWithoutWriteOnly[propertyName];
      }
      patch = gen(previousWithoutWriteOnly);
      if (patch.length === 0) {
        this.logger.debug(
          `Only removed write-only properties detected for ${logicalId}, skipping update`
        );
        return { physicalId, wasReplaced: false, ...sentNothing };
      }
    }
    const sides = { desired: cleanProperties, previous: cleanPreviousProperties };
    const site = { logicalId, physicalId, resourceType, warn: (m: string) => idLog.warn(m) };
    patch = await withInstanceDeleteOnTerminationOps(patch, sides, context, live, site);
    if (patch.length === 0) return { physicalId, wasReplaced: false, ...sentNothing };

    patch = withGuardDutyDetectorReadBackOps(
      resourceType,
      patch,
      cleanProperties,
      context?.desiredFromAwsReadback === true ? { previous: cleanPreviousProperties } : undefined
    );

    patch = await withServiceAddedEntriesKept(resourceType, patch, cleanProperties, (purpose) =>
      requireModelBeforeSend(idLog, purpose)
    );
    patch = withListenerRuleConditionOps(resourceType, patch, cleanProperties);
    patch = withCcReadModelAliasOps(resourceType, patch, cleanPreviousProperties, cleanProperties);
    if (context?.desiredFromAwsReadback === true) {
      patch = await withChangedElbv2Attributes(resourceType, patch, live);
      if (patch.length === 0) return { physicalId, wasReplaced: false, ...sentNothing };
    }

    const readLiveModel = (): Promise<Record<string, unknown> | undefined> => live.read();
    if (hasCcReadBackEmptyKeys(resourceType)) {
      patch = withCcReadBackEmptyKeyRemovals(
        resourceType,
        patch,
        cleanProperties,
        await readLiveModel()
      );
      if (patch.length === 0) return { physicalId, wasReplaced: false, ...sentNothing };
    }
    if (hasCcReadBackDefaultPaths(resourceType, patch, cleanProperties)) {
      const stale = staleCopiesPurpose(resourceType, patch, cleanProperties);
      if (stale !== undefined) await requireModelBeforeSend(idLog, stale);
      patch = withCcReadBackDefaultRemovals(
        resourceType,
        patch,
        cleanProperties,
        await readLiveModel(),
        context?.desiredFromAwsReadback === true,
        context,
        changesBeforeReplay
      );
    }

    if (context?.desiredFromAwsReadback === true) {
      patch = await withRdsOptionGroupReadBackSettingsPruned(
        resourceType,
        patch,
        readLiveModel,
        async (engineName, majorEngineVersion) => {
          let region: string | undefined;
          try {
            region = canonicalizeRegion((await this.cloudControlClient.config.region())?.trim());
          } catch {
            region = undefined;
          }
          if (region === undefined || region === '') {
            this.logger.warn(
              safeMsg`${logicalId}: cdkd could not resolve the Cloud Control client's region, so it ` +
                `sends the option settings RDS reports non-modifiable as recorded. Re-run with ` +
                `--region set to the stack's region.`
            );
            return undefined;
          }
          try {
            return await describeNonModifiableOptionSettings(
              region,
              engineName,
              majorEngineVersion
            );
          } catch (error) {
            this.logger.warn(
              safeMsg`${logicalId}: RDS DescribeOptionGroupOptions failed, so cdkd sends the option ` +
                `settings RDS reports non-modifiable as recorded and RDS may refuse them. Grant ` +
                safeMsg`rds:DescribeOptionGroupOptions and re-run: ${describeAwsFailure(error).detail}`
            );
            return undefined;
          }
        }
      );
    }
    patch = await withCcReadBackExclusiveKeyRemovals(resourceType, patch, cleanProperties, exclusiveKeysModel(live, idLog), context, cleanPreviousProperties); // prettier-ignore
    patch = await shapeKeyRemovals(resourceType, patch, cleanProperties, readLiveModel, context);
    patch = withNatGatewayRulesRemoved(resourceType, physicalId, patch, cleanPreviousProperties, cleanProperties, context); // prettier-ignore
    patch = withDeclaredTokenLifetimes(resourceType, patch, cleanProperties);
    if (resourceType === 'AWS::Cognito::UserPool') {
      patch = await withCognitoRemovals(
        patch,
        cleanPreviousProperties,
        cleanProperties,
        physicalId,
        () => live.readRequired('identify the Cognito verification settings to remove', true),
        context
      );
      if (patch.length === 0) return { physicalId, wasReplaced: false, ...sentNothing };
    }

    let keptAllocations: Map<string, unknown> | undefined;
    const recordAllocations = (result: ResourceUpdateResult): ResourceUpdateResult => {
      if (!keptAllocations) return result;
      const effective = { ...(result.effectiveProperties ?? properties) };
      for (const [key, value] of keptAllocations) {
        if (value === undefined) delete effective[key];
        else effective[key] = value;
      }
      return { ...result, effectiveProperties: effective };
    };
    if (patch.length > 0 || resourceType === NETWORK_INTERFACE_TYPE) {
      patch = await withCcRemovalReadBackResets(
        resourceType,
        patch,
        cleanProperties,
        (purpose) => live.readRequired(purpose),
        context,
        (list, entries, dropCount) => {
          keptAllocations ??= new Map();
          if (dropCount) keptAllocations.set(dropCount, undefined);
          keptAllocations.set(list, entries.length ? entries : undefined);
          idLog.warn(
            `${logicalId}: the previous ${list} allocation is unknown. Rollback kept the current allocation. Only confirmed template addresses are recorded. Check the network interface before redeploying.`
          );
        },
        cleanPreviousProperties
      );
      if (patch.length === 0)
        return recordAllocations({ physicalId, wasReplaced: false, ...sentNothing });
    }

    // Write removal defaults before the gap check: a nested removal needs them even with no
    // read-only gap.
    patch = withMeasuredRemovedObjects(patch, cleanPreviousProperties, resourceType, context);
    patch = await withDataSyncSecretMove(
      resourceType,
      patch,
      cleanProperties,
      (purpose) => live.readRequired(purpose),
      site,
      context
    );
    if (writesTopLevelObject(patch)) {
      const [createOnlyPaths, readOnlyPaths] = await Promise.all([
        getCreateOnlyPropertyPaths(resourceType),
        getReadOnlyPropertyPaths(resourceType),
      ]);
      if (readOnlyPaths === undefined) {
        this.logger.warn(
          safeMsg`Could not resolve the read-only properties of ${resourceType} ` +
            `(cloudformation:DescribeType failed and cdkd's bundled schema snapshot lacks the type), ` +
            safeMsg`so no nested read-only member is carried into the update of ${logicalId}. ` +
            `If Cloud Control refuses it over a read-only property, re-run once DescribeType succeeds.`
        );
      }
      const gaps = [
        ...nestedCreateOnlyGaps(patch, createOnlyPaths),
        ...nestedReadOnlyGaps(
          patch,
          (readOnlyPaths ?? []).map((path) => path.split('.')),
          cleanPreviousProperties
        ),
      ];
      if (gaps.length > 0) {
        const liveModel = await live.readRequired(carryPurpose(gaps));
        if (liveModel !== undefined) {
          patch = withCarriedCreateOnlyMembers(patch, gaps, liveModel);
        }
      }
    }

    let reimported = false;
    if (isApiGatewayV2Import(resourceType, cleanProperties)) {
      const split = splitApiGatewayV2ImportPatch(patch, cleanPreviousProperties, cleanProperties);
      patch = split.rest;
      if (split.reimport !== undefined) {
        await this.reimportApiGatewayV2(logicalId, physicalId, resourceType, split.reimport);
        reimported = true;
        live.invalidate();
      } else if (patch.length === 0) {
        this.logger.debug(`No property changes detected for ${logicalId}, skipping update`);
        return { physicalId, wasReplaced: false, sentNothing: true };
      }
    }

    patch = withMaskedReadMembersResent(resourceType, patch, cleanProperties);
    // Log op paths only, never values (they can be resolved secrets); mask before stringifying.
    this.logger.debug(
      `Generated ${patch.length} patch operations for ${logicalId}: ${JSON.stringify(
        maskDeep(
          patch.map((op) => {
            const anyOp = op as { op?: unknown; path?: unknown };
            return { op: anyOp.op, path: anyOp.path };
          }),
          maskerOrIdentity(context?.maskSecrets)
        )
      )}`
    );

    await requireFeatureKeysModel(target, patch, cleanProperties, context, live, idLog);
    const submitOnce = async (ops: readonly JsonPatchOp[], marks: UpdateMarks) => {
      const fitted = await fitUpdate(ops, { ...instance, resourceType, physicalId: target.physicalId, context, region: () => this.cloudControlClient.config.region() }); // prettier-ignore
      if ('applied' in fitted) return fitted.applied;
      const ids = { TypeName: resourceType, Identifier: target.physicalId };
      const command = new UpdateResourceCommand({ ...ids, PatchDocument: fitted.document });
      const response = await notingRequest(this.cloudControlClient.send(command), context);
      const token = response.ProgressEvent?.RequestToken;
      if (!token) {
        throw new ProvisioningError(
          `Failed to update resource ${logicalId}: No request token received`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      this.logger.debug(`Update request submitted for ${logicalId}, token: ${token}`);
      markAttemptedAliasEntries(resourceType, ops, cleanProperties, context);
      const wait = settleSecondCallRefusal(
        this.waitForOperation(token, logicalId, 'UPDATE', resourceType),
        {
          logicalId,
          resourceType,
          patch: ops,
          desired: cleanProperties,
          read: () => this.readCcResourceModel(resourceType, target.physicalId, idLog),
          sleep: (ms) => this.sleep(ms),
          debug: (message) => idLog.debug(message),
        }
      );
      const event = await markTouchedKeysOnFailure(wait, ops, marks);
      await moveTarget();
      return event;
    };
    const debug = (message: string) => idLog.debug(message);
    const unchanged = unchangedResentKeys(resourceType, patch, cleanProperties, cleanPreviousProperties, context); // prettier-ignore
    const instance = { logicalId, desired: cleanProperties, info: (m: string) => idLog.info(m), read: () => readCcResourceModelOutcome.call(this, resourceType, target.physicalId, idLog, { retryThrottles: true }) }; // prettier-ignore
    const sendOnce = (ops: readonly JsonPatchOp[], marks: UpdateMarks) =>
      resendWhileInstanceChanges(resourceType, ops, () => retryHandlerToken(resourceType, () => submitOnce(ops, marks), { sleep: (ms) => this.sleep(ms), debug }), instance); // prettier-ignore
    const submit = (ops: readonly JsonPatchOp[], written?: string[]) =>
      sendWithoutRefusedUnchanged(ops, { unchanged, written, debug, marks: context }, sendOnce);
    const sent: string[] = [];
    const stepUnapplied: string[][] = [];
    let preSendLive: Record<string, unknown> | undefined;
    let preSendTaken = false;
    let updateSent = false;
    let segment: Awaited<ReturnType<typeof applyOmicsWorkflowUpdate>>;
    const progressEvent = await runUpdateSteps(
      this,
      {
        logicalId,
        physicalId,
        resourceType,
        properties: cleanProperties,
        previousProperties: cleanPreviousProperties,
        desiredFromAwsReadback: context?.desiredFromAwsReadback,
        previousPoliciesReadBack: classicElbRecordedPolicySides(context),
        classicElbAttachedPorts: context?.classicElbAttachedPorts,
        replaying: context?.replayingState === true,
        markAttempted: context?.markAttempted,
        noteAccepted: () => context?.noteRequest?.(Promise.resolve(true)),
        markTouched: () => markTouched(patch, context),
        stickinessSentBefore: context?.unsettledItems?.get(CLASSIC_ELB_STICKINESS_SENT_PATH),
        log: idLog,
        patch,
        live,
        stepUnapplied,
      },
      async () => {
        if (reimported && patch.length === 0) return undefined;
        const step = serviceStepOf(resourceType);
        // prettier-ignore
        const stepInput = {
          logicalId, physicalId, live, context, patch, unapplied: stepUnapplied,
          previous: cleanPreviousProperties, desired: cleanProperties,
          region: () => this.cloudControlClient.config.region(),
          warn: (message: string) => idLog.warn(message),
          sleep: (ms: number) => this.sleep(ms),
        };
        if (step) {
          segment = await step(stepInput);
          if (segment) {
            if (segment.sent)
              sent.push(...(segment.written ?? patchWrittenTopLevelKeys(patch.filter((op) => op.path === '/Tags')))); // prettier-ignore
            if (!segment.rest) return undefined;
          }
        }
        const rest = segment?.rest;
        const sendOps = (ops: readonly JsonPatchOp[]) =>
          sendWithEmptyKeyRetry({
            patch: ops,
            desired: cleanProperties,
            resourceType,
            desiredIsReadBack: context?.desiredFromAwsReadback === true,
            retryNamedUndeclaredMembers: context?.desiredFromAwsReadback !== true,
            ...{ declaredMembers: context?.declaredMembers, declaredBag: context?.declaredBag },
            readLiveModel,
            provenOmitted: context?.readModelOmittedKeys,
            // Must stay innermost, so its one re-send precedes the retries above.
            send: absentDeclaredKeyResender({
              desired: cleanProperties,
              previous: cleanPreviousProperties,
              writeOnly: resentWriteOnly,
              schema: async () => {
                const [createOnly, readOnly] = await Promise.all([
                  getCreateOnlyPropertyPaths(resourceType),
                  getReadOnlyPropertyPaths(resourceType),
                ]);
                return readOnly === undefined
                  ? undefined
                  : { createOnly, readOnly: readOnly.map((path) => path.split('.')) };
              },
              readLiveModel,
              onResend: (keys) => idLog.debug(absentDeclaredKeyResendLine(logicalId, keys)),
              // One id log per update(), so a confirmation re-run shares the one re-send budget.
              budget: absentKeyBudgetOf(idLog),
              attempts: context,
              ...(context?.desiredFromAwsReadback === true ? {} : { resourceType }),
              send: (ops) => {
                if (!preSendTaken) [preSendTaken, preSendLive] = [true, live.peek?.()];
                updateSent = true;
                live.invalidate();
                const submitRecorded = (patch: readonly JsonPatchOp[]) => {
                  stopInterruptedResend(idLog);
                  return submit(patch, sent);
                };
                const submitHeld = (patch: readonly JsonPatchOp[]) =>
                  resendWhileSecretNameHeld(resourceType, patch, submitRecorded, {
                    owner: idLog,
                    logicalId,
                    sleep: (ms) => this.sleep(ms),
                    info: (message) => idLog.info(message),
                    warn: (message) => idLog.warn(message),
                    declaresKmsKey: cleanProperties['CmkSecretConfig'] !== undefined,
                  });
                return sendOneConfigurationAtATime({
                  ...{ resourceType, patch: ops, send: submitHeld, context, sentKeys: sent },
                  desired: cleanProperties,
                  previous: cleanPreviousProperties,
                  debug: (line) => idLog.debug(`${logicalId}: ${line}`),
                });
              },
            }),
            ...retryDebugLogs(logicalId, idLog.debug.bind(idLog), idLog.warn.bind(idLog), idLog),
          });
        const event = await sendWithoutMootRemovals(
          rest?.patch ?? patch,
          sendOps,
          readLiveModel,
          () => void (sent.length = 0),
          (line) => idLog.debug(`${logicalId}: ${line}`)
        ).catch(async (error: unknown) => {
          segment = await applyRefusedUpdate(resourceType, error, stepInput);
          if (!segment) throw noteRefusal(idLog, explainRefusedUpdate(resourceType, error));
          if (segment.sent) idLog.debug(`${logicalId}: Cloud Control refused its own read model; updated through the service's API`); // prettier-ignore
          sent.splice(0, sent.length, ...(segment.sent ? segment.written ?? patchWrittenTopLevelKeys(patch) : [])); // prettier-ignore
          return undefined;
        });
        if (rest) {
          // AWS holds these now. At --resource-timeout the engine saves the marks at once, not when
          // the tag calls end; a success clears them.
          markTouched([...rest.patch, { op: 'replace', path: '/Tags' }], context);
          segment = await rest.finish();
          if (segment?.sent)
            sent.push(...patchWrittenTopLevelKeys(patch.filter((op) => op.path === '/Tags')));
        }
        return event;
      }
    );

    this.logger.debug(`Updated resource ${logicalId}`);
    const keeps = ccS3SwitchKeepsWarning(logicalId, resourceType, properties, previousProperties);
    if (keeps !== undefined) idLog.warn(keeps);
    physicalId = target.physicalId;
    const result: ResourceUpdateResult = { physicalId, wasReplaced: false, sentTopLevelKeys: sent };

    if (segment) {
      if (takeStepResult(result, segment)) return result;
    } else if (progressEvent?.ResourceModel) {
      result.attributes = this.parseResourceModel(progressEvent.ResourceModel, idLog);
    }

    result.attributes = await this.mergeSparseModelReadback(
      resourceType,
      physicalId,
      result.attributes || {},
      idLog
    );

    if (progressEvent !== undefined) {
      if (resourceType === 'AWS::EC2::NatGateway' && context?.desiredFromAwsReadback === true) {
        const ips = cleanProperties['SecondaryPrivateIpAddresses'];
        if (
          Array.isArray(ips) &&
          ips.length === 0 &&
          sent.includes('SecondaryPrivateIpAddresses')
        ) {
          const cleared = await confirmNatClear(
            result.attributes,
            () => readCcResourceModelOutcome.call(this, resourceType, physicalId, idLog),
            (ms) => this.sleep(ms)
          );
          if (!cleared)
            throw markNonRetryable(
              new ProvisioningError(
                `Failed to update resource ${logicalId}: Cloud Control reported success but cdkd could not confirm removal of the secondary NAT gateway addresses. Check the gateway in EC2, then repeat the drift check.`,
                resourceType,
                logicalId,
                physicalId
              )
            );
          result.attributes = cleared;
        }
      }
      let unapplied = unappliedDeclaredPaths(resourceType, {
        physicalId,
        previous: cleanPreviousProperties,
        desired: cleanProperties,
        live: withoutMaskedPlaceholders(resourceType, result.attributes),
        writeOnly: writeOnlyProperties,
        update: { logicalId, context, warn: (message) => idLog.warn(message) },
      });
      ({ live: result.attributes, unapplied } = await settleLatticeTargets(
        resourceType,
        { previous: cleanPreviousProperties, desired: cleanProperties },
        { live: result.attributes, unapplied },
        {
          physicalId,
          region: () => this.cloudControlClient.config.region(),
          debug: (message) => idLog.debug(message),
          warn: (message) => idLog.warn(message),
        }
      ));
      // The read model spells Classic ELB policies apart from the template; the settle confirms their ports with ELB.
      if (
        resourceType === CLASSIC_ELB_RESOURCE_TYPE &&
        context?.unsettledProperties?.has('Policies') === true &&
        unapplied.some((path) => path[0] === 'Policies') &&
        classicElbPoliciesHeld(cleanProperties, result.attributes, cleanPreviousProperties, context)
      ) {
        unapplied = unapplied.filter((path) => path[0] !== 'Policies');
      }
      // Also compare when undetected: after a half-failed run or an out-of-band address.
      if (
        resourceType === NETWORK_INTERFACE_TYPE &&
        (unapplied.some((path) => path[0] === SECONDARY_ADDRESS_KEY) ||
          secondaryAddressesNeedApplying(
            cleanPreviousProperties,
            cleanProperties,
            result.attributes
          ))
      ) {
        const fresh = await applyUnappliedSecondaryAddresses({
          previous: cleanPreviousProperties,
          desired: cleanProperties,
          live: result.attributes,
          ids: { logicalId, physicalId },
          regionOf: () => this.cloudControlClient.config.region(),
          reread: () => this.readCcResourceModel(resourceType, physicalId, idLog),
          debug: (message) => idLog.debug(message),
        });
        if (fresh !== undefined) {
          result.attributes = { ...result.attributes, ...fresh };
          unapplied = unapplied.filter((path) => path[0] !== SECONDARY_ADDRESS_KEY);
        } else if (!unapplied.some((path) => path[0] === SECONDARY_ADDRESS_KEY)) {
          unapplied.push([SECONDARY_ADDRESS_KEY]);
        }
      }
      if (unapplied.length > 0) {
        // A revert also fails on unapplied members, else drift is recorded as baseline; a deploy
        // fails only on whole allow-listed keys.
        const escalated =
          context?.desiredFromAwsReadback === true
            ? unapplied
            : unapplied.filter(
                (path) => path.length === 1 && failsOnUnappliedUpdate(resourceType, path[0]!)
              );
        if (escalated.length > 0) {
          throw new ProvisioningError(
            `Failed to update resource ${logicalId}: ${CC_SILENT_NOOP_TAG} Cloud Control reported success but ${escalated.map(formatUnappliedPath).join(', ')} still holds its previous value on AWS (go-to-k/cdkd#7099). Other changes in this update may have applied; the record keeps the previous values.`,
            resourceType,
            logicalId,
            physicalId
          );
        }
        idLog.warn(
          `${CC_SILENT_NOOP_TAG} ${logicalId} (${resourceType}): Cloud Control reported success but ${unapplied.map(formatUnappliedPath).join(', ')} still holds its previous value; the record keeps the previous value and marks it unsettled, so the next deploy, or a rollback, sends it again (AWS may still apply this change after the read; go-to-k/cdkd#8098). If the template spells a value AWS normalizes, use AWS's spelling (go-to-k/cdkd#7099).`
        );
        result.effectiveProperties = withPreviousAtPaths(properties, previousProperties, unapplied, context); // prettier-ignore
        result.leftUnsettled = unappliedTopLevelNames([
          ...unapplied,
          ...(result.leftUnsettled ?? []).map((name) => [name]),
        ]);
      }
      const cleared = await settleClearedSiblings({
        logicalId,
        physicalId,
        resourceType,
        previous: cleanPreviousProperties,
        desired: cleanProperties,
        observedBefore: updateSent ? context?.observedBeforeUpdate : undefined,
        readModelOmitted: context?.readModelOmittedKeys,
        live: result.attributes,
        sent,
        writeOnly: resentWriteOnly,
        desiredFromAwsReadback: context?.desiredFromAwsReadback,
        replayLeftOut: context?.replayingState === true ? readable : undefined,
        budget: clearedSiblingBudgetOf(idLog),
        heldBeforeSend: context?.replayingState === true ? undefined : preSendLive,
        reread: () =>
          updateLiveModelOf(this, { logicalId, physicalId, resourceType }, idLog).read(),
        createOnlyKeys: async () =>
          new Set(
            (await getCreateOnlyPropertyPaths(resourceType))
              .filter((path) => path.length === 1)
              .map((path) => path[0]!)
          ),
        carried: absentKeyBudgetOf(idLog).learned,
        send: async (ops) => {
          await submit(withMaskedReadMembersResent(resourceType, ops, cleanProperties));
          return updateLiveModelOf(this, { logicalId, physicalId, resourceType }, idLog).read();
        },
        warn: (message) => idLog.warn(message),
        info: (message) => idLog.info(message),
        debug: (message) => idLog.debug(message),
      });
      applyClearedSiblings(result, sent, cleared);
    }
    keepStepUnapplied(result, properties, previousProperties, stepUnapplied, context);

    const modelKeys = Object.keys(result.attributes);

    result.attributes = await this.enrichResourceAttributes(
      resourceType,
      physicalId,
      result.attributes,
      idLog
    );

    result.attributes = await this.maskDeployedNonAttributeKeys(
      result.attributes,
      modelKeys,
      resourceType,
      physicalId,
      attributeNamesLookup,
      properties,
      maskerOrIdentity(context?.maskSecrets),
      idLog
    );

    return recordAllocations(result);
  } catch (error) {
    if (target.physicalId === sentTo)
      this.handleError(error, 'UPDATE', resourceType, logicalId, sentTo);
    markMovedIdentifier(error, logicalId, resourceType, target.physicalId);
    try {
      this.handleError(error, 'UPDATE', resourceType, logicalId, target.physicalId);
    } catch (wrapped) {
      throw wrapped instanceof Error ? markNonRetryable(wrapped) : wrapped; // Non-retryable: a retry would target the old identifier.
    }
  }
}
