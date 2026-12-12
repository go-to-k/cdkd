import type { CloudControlProvider } from '../cloud-control-provider.js';
import { UpdateResourceCommand, type ProgressEvent } from '@aws-sdk/client-cloudcontrol';
import { isDeepStrictEqual } from 'node:util';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import {
  CC_SILENT_NOOP_TAG,
  failsOnUnappliedUpdate,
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
  secondaryAddressesNeedApplying,
} from './eni-secondary-addresses.js';
import { assertEksAutoModeToggleComplete } from './eks-auto-mode-toggle.js';
import { markNonRetryable, markRedactedCause } from '../../deployment/retryable-errors.js';
import { describeAwsFailure, verbosePointerTail } from '../../utils/aws-failure-text.js';
import { rebuildClientForBucketRegion } from '../../utils/bucket-region-client.js';
import { awsClientDefaults } from '../../utils/aws-client-defaults.js';
import { quietS3Logger } from '../../utils/sdk-call-log.js';
import { displayIdent, displaySafe, safeMsg } from '../../utils/display-safe.js';
import { withGuardDutyDetectorReadBackOps } from '../guardduty-detector-patch.js';
import { withListenerRuleConditionOps } from '../elbv2-listener-rule-patch.js';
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
import { describeRefusals, sendWithEmptyKeyRetry } from '../cc-model-validation-empty-key-retry.js';
import {
  apiGatewayV2DefinitionObject,
  isApiGatewayV2Import,
  splitApiGatewayV2ImportPatch,
  type ApiGatewayV2Reimport,
} from '../apigwv2-body-import-patch.js';
import {
  onlySecretReferencesDiffer,
  unchangedBehindSecretReference,
} from '../secret-reference-immutable.js';
import { maskDeep, maskerOrIdentity } from '../masked-retry-logger.js';
import {
  getTopLevelKeysHoldingUnreadableCreateOnly,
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
import {
  nestedCreateOnlyGaps,
  nestedReadOnlyGaps,
  withCarriedCreateOnlyMembers,
  withMeasuredRemovalsAsEmpty,
  withRemovedBlockDefaults,
  writesTopLevelObject,
} from '../cc-nested-create-only-patch.js';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { s3ClientDefaults } from '../../utils/s3-client-defaults.js';
import { stringifyJsonProperties, stripNullValues, s3RedirectRegion } from './shared.js';
import { IdScrubLog, inIdLogScope, holdsSecretDerivedLeaf } from './id-log.js';
import { shiftAliasThroughCodeDeploy } from './codedeploy-alias-update.js';
import { runPreUpdateSteps } from './elb-classic-policy-detach.js';
import { confirmedUpdate } from './late-apply-settle.js';
import { awaitRefusalEdgeTarget } from '../deferred-refusal-edges.js';
import { cfnIgnoredKeysOf, cfnIgnoredKeysWarning, withoutKeys } from './cfn-ignored-keys.js';
import { dropDeclaredReadOnlyPaths } from '../cc-declared-read-only-paths.js';
import { carryPurpose, updateLiveModelOf } from './update-live-read.js';

/**
 * Update a resource using Cloud Control API
 */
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
      { logicalId, resourceType, physicalId, desired: properties, context, log: idLog },
      () =>
        this.updateInIdLogScope(
          logicalId,
          physicalId,
          resourceType,
          properties,
          previousProperties,
          context,
          idLog
        )
    )
  );
}

export async function updateInIdLogScope(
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

  try {
    // Strip null/undefined values and stringify JSON properties before generating patch
    // `stripNullValues` builds a fresh object, so the #4275 loop below may
    // rewrite keys of it without touching the caller's bag.
    // go-to-k/cdkd#7594: a key CloudFormation ignores on this type, which
    // Cloud Control refuses, leaves BOTH sides, so no op names it (the
    // #7099 check below never sees it either); the record keeps it.
    const ignoredKeys = await cfnIgnoredKeysOf(resourceType, [properties, previousProperties]);
    const ignoredWarning = cfnIgnoredKeysWarning(logicalId, resourceType, properties, ignoredKeys);
    if (ignoredWarning !== undefined) idLog.warn(ignoredWarning);
    const cleanPreviousProperties = stringifyJsonProperties(
      resourceType,
      withoutKeys(stripNullValues(previousProperties) as Record<string, unknown>, ignoredKeys)
    );
    const cleanProperties = stringifyJsonProperties(
      resourceType,
      withoutKeys(stripNullValues(properties) as Record<string, unknown>, ignoredKeys)
    );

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
    const gen = resender(this.patchGenerator, cleanProperties, context?.unsettledProperties);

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
      // No changes detected
      this.logger.debug(`No property changes detected for ${logicalId}, skipping update`);
      return {
        physicalId,
        wasReplaced: false,
        ...sentNothing,
      };
    }
    // go-to-k/cdkd#8048: a declared read-only value leaves both sides, as
    // CloudFormation ignores it; see the helper. One cached DescribeType per type.
    const declaredReadOnly = await getReadOnlyPropertyPaths(resourceType);
    if (dropDeclaredReadOnlyPaths([cleanPreviousProperties, cleanProperties], declaredReadOnly)) {
      patch = gen(cleanPreviousProperties);
      if (patch.length === 0) return { physicalId, wasReplaced: false, ...sentNothing };
    }

    // Issue #809: Cloud Control applies the patch read-modify-write, and
    // the type's read handler cannot return write-only properties — so any
    // write-only property absent from the patch document silently vanishes
    // from the desired state on every UPDATE (e.g. AWS::ECS::Service loses
    // VolumeConfigurations and the update hard-fails). Mirror
    // terraform-provider-awscc: strip every write-only property from the
    // PREVIOUS side so the patch generator naturally emits `add` ops for
    // all write-only properties present in the desired properties. Only
    // write-only properties are force-included — blanket-upserting ALL
    // desired properties would risk false replacement signals on
    // createOnlyProperties whose read-back form differs from the stored
    // form. The DescribeType lookup is cached per type; when the API is
    // unavailable it answers from cdkd's committed registry snapshot (with a
    // warning), and refuses a type the snapshot lacks (go-to-k/cdkd#7253).
    //
    // go-to-k/cdkd#4416: a write-only key whose value holds a create-only
    // path overlapping a write-only one (Cognito ManagedLoginBranding
    // `ClientId`, a Kinesis-source Pipe's `SourceParameters`, CodePipeline
    // CustomActionType `Settings`) is NOT re-added while UNCHANGED: Cloud
    // Control refuses any patch bringing such a value into the model it
    // read, unchanged or not. A CHANGED one is still re-added -- Cloud
    // Control refuses that too (no patch can express it), and the `add`
    // gets its refusal naming the create-only path (go-to-k/cdkd#4423).
    //
    // go-to-k/cdkd#6709: nor is an UNCHANGED key the type's handler keeps
    // without it and acts on when re-sent (a Lambda function's `Code`, which
    // made the handler call `UpdateFunctionCode` on an update that left it alone).
    // It IS re-added when the patch also changes `Architectures`, which Lambda
    // takes on `UpdateFunctionCode`: a patch changing it without `Code` fails
    // with Lambda's "Please provide a source for function code" (measured on
    // an inline zip function, x86_64 -> arm64, go-to-k/cdkd#6709).
    // go-to-k/cdkd#6788 measured more such keys (passwords re-set, a canary's
    // code redeployed, re-sends a handler refuses); see the table. A key
    // whose declared sibling is itself write-only and re-added here is
    // re-added with it: that pairing was never measured apart.
    // See `create()`: started alongside the update, awaited at its end.
    const attributeNamesLookup = getTopLevelDeployAttributeNames(resourceType);
    const writeOnlyProperties = await writeOnlyPropertiesOrRefuse(
      resourceType,
      logicalId,
      physicalId
    );
    if (writeOnlyProperties.size > 0) {
      const keptOnPreviousSide = getTopLevelKeysHoldingUnreadableCreateOnly(
        resourceType,
        cleanProperties
      );
      const keptWhenOmitted = getWriteOnlyKeysKeptWhenOmitted(
        resourceType,
        cleanProperties,
        cleanPreviousProperties,
        writeOnlyProperties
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
          (keptOnPreviousSide.has(propertyName) || keptWhenOmitted.has(propertyName)) &&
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
        // The only "changes" were write-only properties REMOVED from the
        // desired properties — Cloud Control cannot remove what its read
        // handler never returns, so there is nothing to send.
        this.logger.debug(
          `Only removed write-only properties detected for ${logicalId}, skipping update`
        );
        return {
          physicalId,
          wasReplaced: false,
          ...sentNothing,
        };
      }
    }

    // go-to-k/cdkd#4910: a GuardDuty detector's read model carries keys
    // UpdateDetector refuses beside the declared ones; see the helper.
    patch = withGuardDutyDetectorReadBackOps(
      resourceType,
      patch,
      cleanProperties,
      context?.desiredFromAwsReadback === true ? { previous: cleanPreviousProperties } : undefined
    );

    // go-to-k/cdkd#6663: a listener rule's read model spells each path /
    // host condition twice, which `ModifyRule` refuses; see the helper.
    patch = withListenerRuleConditionOps(resourceType, patch, cleanProperties);

    // go-to-k/cdkd#6569: some read models spell "not set" as an empty
    // collection the update API refuses (an Image Builder infrastructure
    // configuration's `ResourceTags: {}`); see the helper. Every type reads the
    // live model before the send anyway (go-to-k/cdkd#8078). It is
    // read rather than taken from `cleanPreviousProperties`, which is the
    // template's view on a deploy and so never holds the read-back value.
    // go-to-k/cdkd#6581: this and the gap carry below share ONE GetResource;
    // nothing is written to AWS between the two reads.
    // go-to-k/cdkd#8073: throttles retried; a correction that needs it refuses on a failed read.
    const live = updateLiveModelOf(this, { logicalId, physicalId, resourceType }, idLog);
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
    // go-to-k/cdkd#6676: the same for a read-back DEFAULT the template never
    // declared (an OpenSearch domain's `AIMLOptions`); same shared read.
    // go-to-k/cdkd#7237: a revert's desired bag is the read-back, so the
    // helper is told (an EBS volume's Iops beside the gp2 type it restores).
    if (hasCcReadBackDefaultPaths(resourceType)) {
      patch = withCcReadBackDefaultRemovals(
        resourceType,
        patch,
        cleanProperties,
        await readLiveModel(),
        context?.desiredFromAwsReadback === true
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

    // go-to-k/cdkd#6818, go-to-k/cdkd#6819: a write-only key the read model
    // holds under another key AWS refuses beside it (an alias's
    // `DeploymentPreference` vs `RoutingConfiguration`); see the helper. Same
    // shared read, taken only when the patch writes such a key.
    patch = await withCcReadBackExclusiveKeyRemovals(resourceType, patch, cleanProperties, () =>
      live.readRequired(
        'remove the read-back spelling Cloud Control refuses beside the written one'
      )
    );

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
    // measured leaf is carried, inside its measured writable defaults
    // (`REMOVED_BLOCK_LEAF_CARRY`).
    // go-to-k/cdkd#6690: a measured top-level removal Cloud Control refuses
    // over a read-only member is sent as an empty object, which the carry
    // below completes with that member.
    patch = withMeasuredRemovalsAsEmpty(patch, resourceType);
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
          cleanPreviousProperties,
          resourceType
        ),
      ];
      if (gaps.length > 0) {
        patch = withRemovedBlockDefaults(patch, cleanPreviousProperties, resourceType);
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

    // A reimport that left Cloud Control nothing to apply skips it; the
    // attribute read-back below still runs.
    let progressEvent: ProgressEvent | undefined;
    // The type-specific pre-update steps (see the helper): go-to-k/cdkd#8080's
    // Classic ELB policy detach, then #7121's Lake Formation re-registration,
    // whose create's event takes the update's place, so the attribute tail
    // below (read-back, #7099 check, enrichment, masking) runs as usual.
    const reRegistered = await runPreUpdateSteps(this, {
      logicalId,
      physicalId,
      resourceType,
      properties: cleanProperties,
      previousProperties: cleanPreviousProperties,
      desiredFromAwsReadback: context?.desiredFromAwsReadback,
      log: idLog,
    });
    if (reRegistered !== undefined) {
      progressEvent = reRegistered;
    } else if (!(reimported && patch.length === 0)) {
      // Start the update and wait for it. go-to-k/cdkd#7799, #8033: a refusal
      // of a member the read model holds empty (Cloud Control's synchronous
      // model validation, or the service's validation in the FAILED event) is
      // re-sent once with the member removed (#8078: undeclared ones go up front).
      progressEvent = await sendWithEmptyKeyRetry({
        patch,
        desired: cleanProperties,
        resourceType,
        desiredIsReadBack: context?.desiredFromAwsReadback === true,
        readLiveModel,
        send: async (ops) => {
          // A retry reads afresh (a write before a failure; a failed pre-read).
          live.invalidate();
          const updateResponse = await this.cloudControlClient.send(
            new UpdateResourceCommand({
              TypeName: resourceType,
              Identifier: physicalId,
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
          return this.waitForOperation(
            updateResponse.ProgressEvent.RequestToken,
            logicalId,
            'UPDATE',
            resourceType
          );
        },
        onRetry: (refusals) =>
          idLog.debug(
            `${logicalId}: the update was refused over read-back empty ${describeRefusals(refusals)}; re-sending it with those members removed (go-to-k/cdkd#7799, #8033)`
          ),
        onRemovalRefused: (paths) =>
          idLog.debug(
            `${logicalId}: the update was refused over the removal of undeclared read-back empty ${paths.map((p) => displayIdent(p)).join(', ')}; re-sending it with those members kept (go-to-k/cdkd#8145)`
          ),
      });
    }

    this.logger.debug(`Updated resource ${logicalId}`);

    // The engine handles a replacement before this method: never replaced here.
    const result: ResourceUpdateResult = {
      physicalId,
      wasReplaced: false,
    };

    if (progressEvent?.ResourceModel) {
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

    // go-to-k/cdkd#7099: a SUCCESS whose read model still holds the previous
    // value. The model is the one already read above (the event's, or the
    // sparse read-back's GetResource), so this costs no call. Skipped when
    // nothing was sent to Cloud Control (a reimport-only update).
    if (progressEvent !== undefined) {
      let unapplied = unappliedUpdatePaths({
        previous: cleanPreviousProperties,
        desired: cleanProperties,
        live: result.attributes,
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
        result.effectiveProperties = withPreviousAtPaths(properties, previousProperties, unapplied);
        result.leftUnsettled = unappliedTopLevelNames(unapplied);
      }
    }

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

    return result;
  } catch (error) {
    this.handleError(error, 'UPDATE', resourceType, logicalId, physicalId);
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

/**
 * Send an imported `AWS::ApiGatewayV2::Api`'s definition change through
 * `ReimportApi` (go-to-k/cdkd#5260; see `splitApiGatewayV2ImportPatch` for
 * why Cloud Control cannot). The client targets the Cloud Control client's
 * region, refused when that region cannot be resolved, as the SDK delete
 * delegates are.
 *
 * A `BodyS3Location` definition is read from S3 first, since `ReimportApi`
 * takes the definition's text only (go-to-k/cdkd#5264; see
 * {@link readApiGatewayV2DefinitionObject}).
 */
export async function reimportApiGatewayV2(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  reimport: ApiGatewayV2Reimport
): Promise<void> {
  // Which definition API Gateway would take is not established, so a
  // template naming both is refused rather than one silently ignored.
  if (reimport.fromS3 && reimport.body !== undefined) {
    throw markNonRetryable(
      new ProvisioningError(
        `Cannot update ${logicalId} (${resourceType}): it declares both Body and ` +
          `BodyS3Location. Declare the OpenAPI definition in one of them.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  let region: string | undefined;
  try {
    region = canonicalizeRegion((await this.cloudControlClient.config.region())?.trim());
  } catch {
    region = undefined;
  }
  if (region === undefined || region === '') {
    throw markNonRetryable(
      new ProvisioningError(
        `Refusing to update ${logicalId} (${resourceType}, ${physicalId}): cdkd could not ` +
          `resolve the Cloud Control client's region, so it cannot show ReimportApi would ` +
          `reach this API. Re-run with --region set to the stack's region.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  // After the region refusal, so an unresolvable region never costs an S3 read.
  const body = reimport.fromS3
    ? await this.readApiGatewayV2DefinitionObject(
        logicalId,
        physicalId,
        resourceType,
        reimport.bodyS3Location
      )
    : reimport.body;
  const { ApiGatewayV2Client, ReimportApiCommand } = await import('@aws-sdk/client-apigatewayv2');
  const client = new ApiGatewayV2Client({ ...ambientClientDefaults(), region });
  try {
    await client.send(
      new ReimportApiCommand({
        ApiId: physicalId,
        Body: body,
        ...(reimport.basePath !== undefined ? { Basepath: reimport.basePath } : {}),
        ...(reimport.failOnWarnings !== undefined
          ? { FailOnWarnings: reimport.failOnWarnings }
          : {}),
      })
    );
  } finally {
    client.destroy();
  }
  this.logger.debug(`Reimported the OpenAPI definition of ${logicalId}`);
}

/**
 * The text of the OpenAPI definition a `BodyS3Location` names
 * (go-to-k/cdkd#5264), read with the deploy identity (the one that drives
 * the Cloud Control operations of this update). The read targets the
 * bucket's own region (`rebuildClientForBucketRegion`). That probe can
 * miss (a bucket in another account, or no `s3:GetBucketLocation`) and
 * fall back to the client's region, so a 301 `PermanentRedirect` is
 * followed ONCE to the region S3 names; a second failure is refused. A
 * pinned `Version` is read as that version. `Etag` is only recorded: the
 * CloudFormation reference calls it "the Etag of the S3 object" and states
 * no check, so cdkd sends no `IfMatch`; a changed `Etag` still triggers the
 * reimport, as any changed property does.
 *
 * No `ExpectedBucketOwner`, deliberately: a template-named definition
 * bucket may be another account's, as CloudFormation allows (cdkd-assets
 * mode, which writes, refuses a foreign owner).
 *
 * A refused read names the AWS failure by its class, never AWS's text,
 * which on an `AccessDenied` quotes the caller (go-to-k/cdkd#2319); the
 * SDK error stays as the `cause`. An `AccessDenied` names the grant the
 * deploy identity needs.
 */
export async function readApiGatewayV2DefinitionObject(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  location: unknown
): Promise<string> {
  const object = apiGatewayV2DefinitionObject(location);
  if (object === undefined) {
    throw markNonRetryable(
      new ProvisioningError(
        `Cannot update ${logicalId} (${resourceType}): its BodyS3Location is not an object ` +
          `with string Bucket and Key (and optional string Version / Etag), so cdkd cannot ` +
          `read the OpenAPI definition to reimport.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  const shown = `s3://${displaySafe(object.bucket)}/${displaySafe(object.key)}`;
  const shared = getAwsClients().s3;
  const owned: S3Client[] = [];
  const read = async (s3: S3Client): Promise<string> => {
    const response = await s3.send(
      new GetObjectCommand({
        Bucket: object.bucket,
        Key: object.key,
        ...(object.version !== undefined ? { VersionId: object.version } : {}),
      })
    );
    const text = await response.Body?.transformToString();
    if (text === undefined) {
      throw markNonRetryable(
        new ProvisioningError(
          `Cannot update ${logicalId} (${resourceType}): S3 returned no body for its ` +
            `OpenAPI definition ${shown}.`,
          resourceType,
          logicalId,
          physicalId
        )
      );
    }
    return text;
  };
  let redirected = false;
  try {
    // Inside the `try`, so a rejection of the client's own region lookup
    // is wrapped and labelled like any other failed read.
    const rebuilt = await rebuildClientForBucketRegion(shared, object.bucket, {
      reuseClientCredentials: true,
      tolerateNonStandardClient: true,
    });
    if (rebuilt) owned.push(rebuilt);
    const first = rebuilt ?? shared;
    try {
      return await read(first);
    } catch (error) {
      const redirectRegion = s3RedirectRegion(error);
      if (redirectRegion === undefined) throw error;
      redirected = true;
      const regional = new S3Client({
        ...awsClientDefaults(),
        ...s3ClientDefaults(),
        region: redirectRegion,
        // The same credential provider as the client that was redirected.
        credentials: first.config?.credentials,
        logger: quietS3Logger(),
      });
      owned.push(regional);
      return await read(regional);
    }
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    // AWS's own text, for `--verbose` only: it can quote the caller.
    this.logger.debug(
      `Reading the OpenAPI definition ${shown} of ${logicalId} failed: ` +
        displaySafe(describeAwsFailure(error).detail)
    );
    const name = (error as { name?: unknown } | null | undefined)?.name;
    const errorClass = typeof name === 'string' && name !== '' ? displaySafe(name) : 'Error';
    const status = (error as { $metadata?: { httpStatusCode?: unknown } } | null | undefined)
      ?.$metadata?.httpStatusCode;
    // Settled answers (the grant, the object, the region) are not retried;
    // a throttle, 5xx or dropped connection is, as any other update failure
    // is. The message withholds AWS's text, so the retry classifiers read
    // the cause chain (`markRedactedCause`).
    let next: string | undefined;
    if (errorClass === 'AccessDenied' || status === 403) {
      next =
        ` The deploy identity needs s3:GetObject on it` +
        (object.version !== undefined ? ' (and s3:GetObjectVersion for the pinned Version)' : '') +
        ', and kms:Decrypt on its key if the object is SSE-KMS encrypted.';
    } else if (
      errorClass === 'NoSuchKey' ||
      errorClass === 'NoSuchBucket' ||
      errorClass === 'NoSuchVersion'
    ) {
      next = ' Upload the definition there, or point BodyS3Location at the right object.';
    } else if (errorClass === 'PermanentRedirect' || status === 301) {
      // A 301 that named no region, or a second one after the redirect was
      // followed. Any other failure of the followed read (a throttle, a 5xx)
      // takes the ordinary retry below.
      next =
        (redirected ? ` S3 redirected the read twice.` : ` S3 named no region to redirect to.`) +
        ` cdkd could not reach the bucket's region: grant the deploy identity ` +
        `s3:GetBucketLocation on the bucket, or keep the definition in a bucket of this region.`;
    }
    const wrapped = new ProvisioningError(
      `Cannot update ${logicalId} (${resourceType}): reading its OpenAPI definition ` +
        `${shown} failed with ${errorClass}.${next ?? ''}${verbosePointerTail()}`,
      resourceType,
      logicalId,
      physicalId,
      error instanceof Error ? error : undefined
    );
    throw next !== undefined ? markNonRetryable(wrapped) : markRedactedCause(wrapped);
  } finally {
    for (const client of owned) client.destroy();
  }
}
