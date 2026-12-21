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
  unappliedUpdatePaths,
  withPreviousAtPaths,
} from './unapplied-update.js';
import {
  NETWORK_INTERFACE_TYPE,
  SECONDARY_ADDRESS_KEY,
  applyUnappliedSecondaryAddresses,
  normalizeRemovedPrivateAddresses,
  secondaryAddressesNeedApplying,
} from './eni-secondary-addresses.js';
import { assertEksAutoModeToggleComplete } from './eks-auto-mode-toggle.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { withGuardDutyDetectorReadBackOps } from '../guardduty-detector-patch.js';
import { withListenerRuleConditionOps } from '../elbv2-listener-rule-patch.js';
import { withChangedElbv2Attributes } from '../elbv2-attributes-patch.js';
import {
  describeNonModifiableOptionSettings,
  withRdsOptionGroupReadBackSettingsPruned,
} from '../rds-option-group-patch.js';
import {
  hasCcReadBackDefaultPaths,
  withCcReadBackDefaultRemovals,
} from '../cc-read-back-default-paths.js';
import {
  hasCcReadBackEmptyKeys,
  withCcReadBackEmptyKeyRemovals,
} from '../cc-read-back-empty-keys.js';
import { withCcReadBackExclusiveKeyRemovals } from '../cc-read-back-exclusive-keys.js';
import { withCcReadBackShapeKeyRemovals as shapeKeyRemovals } from '../cc-read-back-shape-keys.js';
import { withCcReadModelAliasOps } from '../cc-read-model-aliases.js';
import { retryDebugLogs, sendWithEmptyKeyRetry } from '../cc-model-validation-empty-key-retry.js';
import {
  isApiGatewayV2Import,
  splitApiGatewayV2ImportPatch,
} from '../apigwv2-body-import-patch.js';
import {
  onlySecretReferencesDiffer,
  unchangedBehindSecretReference,
} from '../secret-reference-immutable.js';
import { maskDeep, maskerOrIdentity } from '../masked-retry-logger.js';
import {
  getTopLevelKeysHoldingUnreadableCreateOnly,
  getSettledWriteOnlyPropertyPaths,
  getTopLevelWriteOnlyProperties,
  getWriteOnlyKeysKeptWhenOmitted,
  isWriteOnlyKeyRefusedOnUpdate,
  WriteOnlyLookupUnresolvedError,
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
import { markTouchedKeysOnFailure } from './failed-update-marks.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import type { JsonPatchOp } from '../json-patch-generator.js';
import { stringifyJsonProperties, stripNullValues } from './shared.js';
import { IdScrubLog, inIdLogScope, holdsSecretDerivedLeaf } from './id-log.js';
import { shiftAliasThroughCodeDeploy } from './codedeploy-alias-update.js';
import { runUpdateSteps } from './elb-classic-policy-detach.js';
import { applySegmentTags, SEGMENT_TYPE } from './segment-tags.js';
import { applyOmicsWorkflowUpdate, OMICS_WORKFLOW_FIELDS, serviceStepWholeKeys as whole } from './omics-workflow-update.js'; // prettier-ignore
import { confirmNatClear } from './nat-clear.js';
import { confirmedUpdate } from './late-apply-settle.js';
import { awaitRefusalEdgeTarget } from '../deferred-refusal-edges.js';
import { cfnIgnoredKeysOf, cfnIgnoredKeysWarning, withoutKeys } from './cfn-ignored-keys.js';
import { ccKeptRemovalKeysToOmit } from '../cc-top-level-removals.js';
import { dropUnsentReadds } from '../cc-kept-removal-revert.js';
import { restoreCognitoVerification, withCognitoRemovals } from '../cc-cognito-removals.js';
import { withCcRemovalReadBackResets } from '../cc-eni-allocation-removals.js';
import { dropDeclaredReadOnlyPaths } from '../cc-declared-read-only-paths.js';
import { carryPurpose, requireFeatureKeysModel, updateLiveModelOf } from './update-live-read.js';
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

// The ReimportApi half (go-to-k/cdkd#5260), split out for the size cap.
export {
  reimportApiGatewayV2,
  readApiGatewayV2DefinitionObject,
} from './update-apigwv2-reimport.js';

/** Update a resource using Cloud Control API */
export async function update(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  // go-to-k/cdkd#6962: an update AWS refuses until a --no-wait target is ready.
  await awaitRefusalEdgeTarget(logicalId, resourceType, properties);
  // Every line this update prints that can name the identifier, and the
  // error leaving it, go through `idLog` (go-to-k/cdkd#3869): the opening
  // line here, and the read-back / enrichment lines below, which
  // interpolate the id and values built from it (an ARN).
  const mask = maskerOrIdentity(context?.maskSecrets);
  const idLog = new IdScrubLog(
    this.logger,
    mask,
    holdsSecretDerivedLeaf(properties, mask) || holdsSecretDerivedLeaf(previousProperties, mask)
  );
  idLog.addId(physicalId);
  // go-to-k/cdkd#8098: an update re-sending an unsettled property is confirmed (see the helper).
  return inIdLogScope(idLog, () =>
    confirmedUpdate(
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
      (previous = previousProperties, id = physicalId) =>
        this.updateInIdLogScope(logicalId, id, resourceType, properties, previous, context, idLog)
    )
  );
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

  // Issue #2301 item 1. Ahead of EVERY call this method makes -- including
  // the `DescribeType` behind `getTopLevelWriteOnlyProperties` -- because a
  // refusal here should cost nothing and reach AWS with nothing.
  await this.assertRecordedRegionAgainstClient(
    'pre-update',
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId
  );

  // go-to-k/cdkd#7099: a lone EKS Auto Mode load-balancing toggle no route
  // applies; refused before any call (see the helper).
  assertEksAutoModeToggleComplete({
    resourceType,
    logicalId,
    physicalId,
    properties,
    previousProperties,
  });

  // #8695: `target.physicalId` follows a send that moved the identifier; every read after it uses
  // it, and a failure after such a send carries the moved id (#8701).
  const [sentTo, target] = [physicalId, { logicalId, physicalId, resourceType }];
  try {
    // Strip nulls, stringify JSON (fresh bags the #4275 loop may rewrite). Both sides drop
    // a key CloudFormation ignores (#7594) and a removal CloudFormation keeps that Cloud
    // Control cannot apply (#8169): no op names them, #7099 never sees them.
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
    // Lazy and shared by replay and patch corrections below.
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
    // A revert never re-adds a removal the forward update left unsent (#8765).
    dropUnsentReadds(resourceType, context, properties, previousProperties, cleanProperties);

    if (resourceType === NETWORK_INTERFACE_TYPE) {
      normalizeRemovedPrivateAddresses(cleanPreviousProperties, cleanProperties, context);
    }

    // go-to-k/cdkd#4275: state keeps a secret-derived leaf as its
    // `{{resolve:...}}` expression while `properties` holds the resolved
    // value, so an unchanged reference differs on every update. On a key
    // the engine replaces on any change (a create-only path), the engine
    // already decided this is no change, and an op there asks Cloud Control
    // to update what it cannot (after a rotation, to a value the resource
    // does not have): take the desired value as the previous one.
    for (const key of Object.keys(cleanPreviousProperties)) {
      if (!Object.prototype.hasOwnProperty.call(cleanProperties, key)) continue;
      const previous = cleanPreviousProperties[key];
      const desired = cleanProperties[key];
      if (previous === desired) continue;
      if (
        await unchangedBehindSecretReference({
          resourceType,
          key,
          desired,
          previous,
          maskSecrets: context?.maskSecrets,
        })
      ) {
        cleanPreviousProperties[key] = desired;
      }
    }
    // go-to-k/cdkd#8098: every patch sends an unsettled name again; see the helper.
    const gen = resender(this.patchGenerator, cleanProperties, context, whole(resourceType));

    // go-to-k/cdkd#6437: under `--update-policy`, an alias's `FunctionVersion`
    // change goes through CodeDeploy first; the patch then leaves it alone
    // (CodeDeploy owns the shift) and carries the alias's other changes. Nothing runs without `context.updatePolicy`.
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
    // CodeDeploy wrote the alias, so an empty patch did send something.
    const sentNothing = shifted ? {} : { sentNothing: true as const };

    // Generate JSON Patch document
    let patch = gen(cleanPreviousProperties);

    if (patch.length === 0) {
      this.logger.debug(`No property changes detected for ${logicalId}, skipping update`);
      return {
        physicalId,
        wasReplaced: false,
        ...sentNothing,
      };
    }
    // go-to-k/cdkd#8048: a declared read-only value leaves both sides, as CloudFormation ignores it, except one it applies (#8460), which is refused; see the helper. One cached DescribeType per type.
    const readOnly = await getReadOnlyPropertyPaths(resourceType);
    const bags = [cleanPreviousProperties, cleanProperties];
    if (dropDeclaredReadOnlyPaths(bags, readOnly, { resourceType, logicalId, physicalId })) {
      patch = gen(cleanPreviousProperties);
      if (patch.length === 0) return { physicalId, wasReplaced: false, ...sentNothing };
    }

    let changesBeforeReplay = patch;
    // Issue #809: Cloud Control patches read-modify-write over a read model that
    // holds no write-only property, so one absent from the patch vanishes on every
    // UPDATE. As terraform-provider-awscc does, strip each write-only property from
    // the PREVIOUS side so the patch `add`s every desired one; only those, since
    // re-sending everything would flag create-only keys AWS re-spells. The cached
    // DescribeType falls back to the committed snapshot, refusing a type it lacks (#7253).
    //
    // go-to-k/cdkd#4416: a write-only key whose value holds a create-only
    // path overlapping a write-only one (Cognito ManagedLoginBranding
    // `ClientId`, a Kinesis-source Pipe's `SourceParameters`, CodePipeline
    // CustomActionType `Settings`) is NOT re-added while UNCHANGED: Cloud
    // Control refuses any patch bringing such a value into the model it
    // read, unchanged or not. A CHANGED one is still re-added -- Cloud
    // Control refuses that too (no patch can express it), and the `add`
    // gets its refusal naming the create-only path (go-to-k/cdkd#4423).
    // go-to-k/cdkd#6709, #6788: nor is an UNCHANGED key the type's handler keeps
    // without it and acts on when re-sent (a Lambda function's `Code`, unless
    // `Architectures` changes); see the table. A key whose declared sibling is
    // itself write-only and re-added here is re-added with it.
    // See `create()`: started alongside the update, awaited at its end.
    const attributeNamesLookup = getTopLevelDeployAttributeNames(resourceType);
    const writeOnlyProperties = await writeOnlyPropertiesOrRefuse(
      resourceType,
      logicalId,
      physicalId
    );
    // #8485: left out while unchanged (see the helper), so #8175 / #8181 recover them as readable.
    const readable = keysCarryingNoWriteOnlyValue(resourceType, cleanProperties, context);
    const resentWriteOnly = new Set([...writeOnlyProperties].filter((k) => !readable.has(k)));
    if (writeOnlyProperties.size > 0) {
      // #8380: revert grafts declared write-only leaves only onto the desired
      // AWS read. Ignore those leaves in the tag-only comparison, but keep a
      // changed readable sibling (such as a new standby zone). Volume has
      // no array write-only paths. Neither copy is used for the wire patch.
      if (resourceType === 'AWS::EC2::Volume' && context?.desiredFromAwsReadback) {
        const previous = { ...cleanPreviousProperties };
        const desired = { ...cleanProperties };
        const paths = getSettledWriteOnlyPropertyPaths(resourceType).map((path) => path.join('.'));
        if (dropDeclaredReadOnlyPaths([previous, desired], paths)) {
          changesBeforeReplay = resender(this.patchGenerator, desired, context, whole(resourceType))(previous); // prettier-ignore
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
      // go-to-k/cdkd#6824: such a key held as a secret reference never
      // compares equal (the record keeps the reference, this side the value),
      // so the engine names the ones whose recorded secret version is the one
      // this deploy resolved. Honoured only for a key the table names, and
      // only while the two sides still differ by references alone.
      const unchangedSecret = context?.unchangedWriteOnlySecretProperties;
      for (const propertyName of writeOnlyProperties) {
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
        // go-to-k/cdkd#6820: a key the handler refuses on every update stays
        // out while only its secret references differ (a resolved
        // `{{resolve:...}}` password); see the table.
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
        // Cloud Control cannot remove write-only keys absent from its read model.
        this.logger.debug(
          `Only removed write-only properties detected for ${logicalId}, skipping update`
        );
        return { physicalId, wasReplaced: false, ...sentNothing };
      }
    }
    // go-to-k/cdkd#8482, #8484: an instance's DeleteOnTermination; see the helper.
    const sides = { desired: cleanProperties, previous: cleanPreviousProperties };
    const site = { logicalId, physicalId, resourceType, warn: (m: string) => idLog.warn(m) };
    patch = await withInstanceDeleteOnTerminationOps(patch, sides, context, live, site);
    if (patch.length === 0) return { physicalId, wasReplaced: false, ...sentNothing };

    // go-to-k/cdkd#4910: a GuardDuty detector's read model carries keys
    // UpdateDetector refuses beside the declared ones; see the helper.
    patch = withGuardDutyDetectorReadBackOps(
      resourceType,
      patch,
      cleanProperties,
      context?.desiredFromAwsReadback === true ? { previous: cleanPreviousProperties } : undefined
    );

    // ModifyRule refuses the read model's duplicate host and path conditions (#6663).
    patch = withListenerRuleConditionOps(resourceType, patch, cleanProperties);
    // #8696: an op on an alias re-states the key its value reads back under.
    patch = withCcReadModelAliasOps(resourceType, patch, cleanPreviousProperties, cleanProperties);
    // ELBv2 merges by key. Replaying every default can exceed the request limit (#8332).
    if (context?.desiredFromAwsReadback === true) {
      patch = await withChangedElbv2Attributes(resourceType, patch, live);
      if (patch.length === 0) return { physicalId, wasReplaced: false, ...sentNothing };
    }

    // go-to-k/cdkd#6569: some read models spell "not set" as an empty collection the update
    // API refuses (an Image Builder infrastructure configuration's `ResourceTags: {}`); see
    // the helper. Every type reads the live model before the send anyway (go-to-k/cdkd#8078).
    // It is read, not taken from `cleanPreviousProperties`: the template's view on a deploy.
    // go-to-k/cdkd#6581: it and the gap carry below share ONE GetResource, no write between.
    // go-to-k/cdkd#8073: throttles retried; a correction that needs it refuses on a failed read.
    const readLiveModel = (): Promise<Record<string, unknown> | undefined> => live.read();
    if (hasCcReadBackEmptyKeys(resourceType)) {
      patch = withCcReadBackEmptyKeyRemovals(
        resourceType,
        patch,
        cleanProperties,
        await readLiveModel()
      );
      // Its only op set an empty collection the live model lacks: nothing to send.
      if (patch.length === 0) return { physicalId, wasReplaced: false, ...sentNothing };
    }
    // #6676, #8335: distinguish undeclared defaults from template values on either route.
    if (hasCcReadBackDefaultPaths(resourceType)) {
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

    // go-to-k/cdkd#7238: an option group's read model lists settings RDS
    // refuses to be sent (non-modifiable, valueless), which only
    // `drift --revert`'s read-back desired bag carries; see the helper. So only
    // a revert pays the shared read: a deploy's bag is the template's, whose
    // settings all have values, and a declared non-modifiable one is refused
    // under CloudFormation too. `DescribeOptionGroupOptions` goes to the Cloud
    // Control client's region; an unknown region or a failed read skips that
    // rule (never a guess), warning so the refusal that follows has a cause.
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

    // The read-back spelling AWS refuses beside a written write-only key (#6818, #8659: a revert
    // judges "declared" by the template), or beside the other shape of a setting (#8730).
    const why = 'remove the read-back spelling Cloud Control refuses beside the written one';
    patch = await withCcReadBackExclusiveKeyRemovals(
      resourceType,
      patch,
      cleanProperties,
      () => live.readRequired(why),
      context
    );
    patch = await shapeKeyRemovals(resourceType, patch, cleanProperties, readLiveModel, context);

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
    // #8643: any type whose read model spells one value under several keys.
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

    // go-to-k/cdkd#6294: a whole-object op drops the AWS-defaulted nested
    // create-only members Cloud Control reads; see the helper. The schema
    // lookup is cached (the diff already ran it) and runs only when an op
    // writes an object; the read only when a gap exists.
    // go-to-k/cdkd#6553: a nested READ-ONLY member (a canary's
    // `Code.SourceLocationArn`) is refused the same way, so it is carried
    // too. Its lookup shares the cache `attributeNamesLookup` fills (a
    // failed one is not cached, so only then does this send its own).
    // Performance gave way here: a template never declares a read-only
    // member, so such an op always reads the live model, even where AWS
    // holds no such member (a puppeteer 11.0+ canary's `Code`); one
    // `GetResource` on a Cloud Control update, against a refused deploy.
    // go-to-k/cdkd#6561: an object above such a member that neither side
    // declares (an Athena workgroup's `EngineVersion`) is carried whole from
    // the live model; under one the previous side holds (removed), only a
    // measured object is written, as its measured writable defaults plus the
    // live read-only members (`REMOVED_OBJECT_CARRY`, go-to-k/cdkd#6690,
    // #8797), a top-level `remove` included. The defaults are written before
    // the gap check below, so a nested Athena removal sends them even when no
    // read-only gap follows (it was gated on a gap before #8797): they are the
    // measured shape of the removal either way, and the read stays gated.
    patch = withMeasuredRemovedObjects(patch, cleanPreviousProperties, resourceType);
    if (writesTopLevelObject(patch)) {
      const [createOnlyPaths, readOnlyPaths] = await Promise.all([
        getCreateOnlyPropertyPaths(resourceType),
        getReadOnlyPropertyPaths(resourceType),
      ]);
      // go-to-k/cdkd#8009: a failed lookup answers from the bundled snapshot,
      // so `undefined` is a type neither knows (registered after the capture).
      // Nothing can be carried then; say so, since Cloud Control's refusal
      // over a nested read-only member would not name the cause.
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

    // go-to-k/cdkd#5260: no Cloud Control patch can change an imported
    // HTTP API's definition; it goes through `ReimportApi`, and Cloud
    // Control gets the rest. See the helper.
    let reimported = false;
    if (isApiGatewayV2Import(resourceType, cleanProperties)) {
      const split = splitApiGatewayV2ImportPatch(patch, cleanPreviousProperties, cleanProperties);
      patch = split.rest;
      if (split.reimport !== undefined) {
        await this.reimportApiGatewayV2(logicalId, physicalId, resourceType, split.reimport);
        reimported = true;
        // The reimport wrote to AWS: a later read (#7799's retry) reads afresh.
        live.invalidate();
      } else if (patch.length === 0) {
        // Only the write-only re-add touched the import keys: nothing changed.
        this.logger.debug(`No property changes detected for ${logicalId}, skipping update`);
        return { physicalId, wasReplaced: false, sentNothing: true };
      }
    }

    // go-to-k/cdkd#8504: a member the read model returns masked is sent whole; see the helper.
    patch = withMaskedReadMembersResent(resourceType, patch, cleanProperties);
    // Log the patch OPERATIONS + PATHS only, never the values (GHSA fix): a
    // patch value can be a resolved secret (a Cloud-Control-routed
    // `{{resolve:secretsmanager:...}}` property, e.g. Cognito
    // `ProviderDetails.client_secret`), and paths are enough to debug patch
    // generation. A path names property KEYS, never a value, but it still goes
    // through the caller's masker BEFORE the stringify, so the line stays
    // masked if it ever renders more (#5894). The full document still goes to
    // AWS below.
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

    // #8814: a still-throttled read refuses rather than send without #8579/#8800's keys.
    await requireFeatureKeysModel(target, patch, cleanProperties, context, live, idLog);
    // One UpdateResource and its wait: the update's send, and #8175's one extra send.
    const submit = async (ops: readonly JsonPatchOp[]) => {
      const updateResponse = await this.cloudControlClient.send(
        new UpdateResourceCommand({
          TypeName: resourceType,
          Identifier: target.physicalId,
          PatchDocument: JSON.stringify(ops),
        })
      );
      if (!updateResponse.ProgressEvent?.RequestToken) {
        throw new ProvisioningError(
          `Failed to update resource ${logicalId}: No request token received`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      this.logger.debug(
        `Update request submitted for ${logicalId}, token: ${updateResponse.ProgressEvent.RequestToken}`
      );
      const token = updateResponse.ProgressEvent.RequestToken;
      // #8642: the handler ran, so a failure may have applied part of `ops`.
      const wait = this.waitForOperation(token, logicalId, 'UPDATE', resourceType);
      const event = await markTouchedKeysOnFailure(wait, ops, context);
      await moveTarget();
      return event;
    };
    // Steps around the send (#8080/#8138, #7121, #8180; see the helper; a reimport may skip it).
    const sent: string[] = []; // #8171: the LAST send's written keys (under-counts: safe).
    const stepUnapplied: string[][] = []; // #8180: what a step left as AWS holds it.
    let preSendLive: Record<string, unknown> | undefined; // #8175: a completed pre-send read
    let preSendTaken = false;
    let updateSent = false; // #8175: this update's own UpdateResource ran
    let segment: Awaited<ReturnType<typeof applyOmicsWorkflowUpdate>>; // #8242, #8798: a service step
    const progressEvent = await runUpdateSteps(
      this,
      {
        logicalId,
        physicalId,
        resourceType,
        properties: cleanProperties,
        previousProperties: cleanPreviousProperties,
        desiredFromAwsReadback: context?.desiredFromAwsReadback,
        log: idLog,
        patch,
        live,
        stepUnapplied,
      },
      async () => {
        if (reimported && patch.length === 0) return undefined;
        if (resourceType === SEGMENT_TYPE || OMICS_WORKFLOW_FIELDS.has(resourceType)) {
          const step = resourceType === SEGMENT_TYPE ? applySegmentTags : applyOmicsWorkflowUpdate.bind(null, resourceType); // prettier-ignore
          segment = await step({
            logicalId,
            physicalId,
            live,
            previous: cleanPreviousProperties,
            desired: cleanProperties,
            context,
            patch,
            unapplied: stepUnapplied,
            region: () => this.cloudControlClient.config.region(),
            warn: (message) => idLog.warn(message),
          });
          if (segment) {
            if (segment.sent)
              sent.push(...(segment.written ?? patchWrittenTopLevelKeys(patch.filter((op) => op.path === '/Tags')))); // prettier-ignore
            return undefined;
          }
        }
        // Start the update and wait for it. go-to-k/cdkd#7799, #8033: a refusal
        // of a member the read model holds empty (Cloud Control's synchronous
        // model validation, or the service's validation in the FAILED event) is
        // re-sent once with the member removed (#8078: undeclared ones go up front).
        return sendWithEmptyKeyRetry({
          patch,
          desired: cleanProperties,
          resourceType,
          desiredIsReadBack: context?.desiredFromAwsReadback === true,
          // go-to-k/cdkd#8165: a template bag, so a member it lacks is AWS-filled.
          retryNamedUndeclaredMembers: context?.desiredFromAwsReadback !== true,
          readLiveModel,
          // go-to-k/cdkd#8181: innermost, so its one re-send precedes the retries above.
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
            // One budget per update() call: its id log is created once and shared by a #8098 re-run.
            budget: absentKeyBudgetOf(idLog),
            ...(context?.desiredFromAwsReadback === true ? {} : { resourceType }), // #8814
            send: (ops) => {
              // #8175: what a read made before the FIRST send saw (never forces one).
              if (!preSendTaken) [preSendTaken, preSendLive] = [true, live.peek?.()];
              updateSent = true;
              // A retry reads afresh (a write before a failure; a failed pre-read).
              live.invalidate();
              sent.splice(0, sent.length, ...patchWrittenTopLevelKeys(ops));
              return submit(ops);
            },
          }),
          ...retryDebugLogs(logicalId, idLog.debug.bind(idLog), idLog.warn.bind(idLog)),
        });
      }
    );

    this.logger.debug(`Updated resource ${logicalId}`);
    physicalId = target.physicalId; // #8695: the reads and the result below address the moved id.

    // The engine handles a replacement before this method: never replaced here.
    const result: ResourceUpdateResult = { physicalId, wasReplaced: false, sentTopLevelKeys: sent };

    if (segment) {
      if (!segment.model) return { ...result, sentNothing: true }; // #8798: kept-only, no read
      result.attributes = segment.model;
      if (!segment.sent) result.sentNothing = true;
      if (segment.unsettled) result.leftUnsettled = ['Tags'];
    } else if (progressEvent?.ResourceModel) {
      result.attributes = this.parseResourceModel(progressEvent.ResourceModel, idLog);
    }

    // Generic sparse-model read-back (issue #1105). Also covers UPDATE
    // staleness: a ProgressEvent that omits attributes present at CREATE
    // would otherwise leave stale values in state — the read-back refreshes
    // them from the AWS-current model.
    result.attributes = await this.mergeSparseModelReadback(
      resourceType,
      physicalId,
      result.attributes || {},
      idLog
    );

    // go-to-k/cdkd#7099: a SUCCESS whose read model still holds the previous value. The model is
    // normally the event's or the sparse read-back's. Only a stale NAT clear needs another read.
    // Skipped when nothing was sent to Cloud Control (a reimport-only update).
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
            () => this.readCcResourceModel(resourceType, physicalId, idLog),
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
      let unapplied = unappliedUpdatePaths({
        previous: cleanPreviousProperties,
        desired: cleanProperties,
        live: withoutMaskedPlaceholders(resourceType, result.attributes), // #8506: unjudged
        writeOnly: writeOnlyProperties,
      });
      // An interface's secondary addresses: applied through EC2 instead, as
      // CloudFormation applies them in place (see the helper). Also when the
      // detector did not name the key but the template changed it and the
      // live list differs from it (a previous run that failed halfway, or an
      // address added outside cdkd): the live list no longer equals the
      // previous one, so only this comparison sees the gap.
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
        // A `drift --revert` that did not apply fails, so it is never counted
        // reverted nor records the drifted value as the template's.
        // A member named on its own (go-to-k/cdkd#7504) fails a revert too: a
        // warning there would record the drifted member as the baseline and
        // report it reverted. The allow-list was measured on whole keys, so
        // on a deploy only a whole key fails. Residual: a revert of a record
        // with no observed baseline sends the template's spelling, so a
        // member AWS re-spells beside a drifted sibling fails loudly.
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
        result.leftUnsettled = unappliedTopLevelNames(unapplied);
      }
      // go-to-k/cdkd#8175: AFTER the update succeeded and the #7099 check, so
      // it sees the read model #8181's in-send re-send (refusal-driven) left.
      // At most one extra send per update() call, on its own budget.
      const cleared = await settleClearedSiblings({
        logicalId,
        resourceType,
        previous: cleanPreviousProperties,
        desired: cleanProperties,
        // Only after the update's own UpdateResource ran (a step that re-created the
        // resource instead, `runUpdateSteps`, never calls the send): nothing to judge.
        observedBefore: updateSent ? context?.observedBeforeUpdate : undefined,
        readModelOmitted: context?.readModelOmittedKeys,
        live: result.attributes,
        sent,
        writeOnly: resentWriteOnly,
        desiredFromAwsReadback: context?.desiredFromAwsReadback,
        replayingState: context?.replayingState,
        budget: clearedSiblingBudgetOf(idLog),
        heldBeforeSend: preSendLive,
        // Throttle-retried reads (#8073), as the update's own live read.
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

    // See `create()`: only the MODEL keys are narrowed (issue #2925).
    const modelKeys = Object.keys(result.attributes);

    // Enrich attributes with computed values for specific resource types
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
      throw wrapped instanceof Error ? markNonRetryable(wrapped) : wrapped; // #8701: no retry at the old id
    }
  }
}

/**
 * The type's top-level write-only names, live or, when DescribeType fails,
 * from cdkd's committed snapshot (go-to-k/cdkd#7253). A failed lookup of a
 * type the snapshot does not carry is refused here, before any Cloud Control
 * call: a patch built without the names would leave every write-only value
 * out of the read-modify-write, which Cloud Control either refuses (an
 * EventBridge connection's missing password) or fills with the handler's
 * default (a rotation schedule's `RotateImmediatelyOnUpdate`, #6498). The
 * rollback replay refuses too: it is a data-safety guard, which
 * `replayingState` never relaxes. Only a type the snapshot lacks reaches it: a
 * third-party or private registry type, or an AWS type published after the
 * snapshot's last refresh. CloudFormation updates those without DescribeType;
 * cdkd cannot, since it patches a read model that holds no write-only value.
 */
async function writeOnlyPropertiesOrRefuse(
  resourceType: string,
  logicalId: string,
  physicalId: string
): Promise<ReadonlySet<string>> {
  try {
    return await getTopLevelWriteOnlyProperties(resourceType);
  } catch (error) {
    if (!(error instanceof WriteOnlyLookupUnresolvedError)) throw error;
    throw markNonRetryable(
      new ProvisioningError(
        `Refusing to update ${logicalId} (${resourceType}): ${error.message}. An update ` +
          `without them would drop their values, or apply the type's defaults there. ` +
          `Grant cloudformation:DescribeType, or re-run once its throttling subsides.`,
        resourceType,
        logicalId,
        physicalId,
        error
      )
    );
  }
}
