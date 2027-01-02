import type { ReadCurrentStateContext } from '../types/resource.js';
import { CloudControlClient, type ProgressEvent } from '@aws-sdk/client-cloudcontrol';
import type { AwsAccountInfo } from '../deployment/intrinsic-function-resolver.js';
import { getAwsClients } from '../utils/aws-clients.js';
import { awsEndpointOverrideActive } from '../utils/aws-client-defaults.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import {
  ProtectionFlipRegistry,
  type ProtectionFlipRecord,
  type ProtectionGuardSite,
} from './providers/deletion-protection-compensation.js';
import type { EC2Client } from '@aws-sdk/client-ec2';
import { getLogger } from '../utils/logger.js';
import { JsonPatchGenerator } from './json-patch-generator.js';
import {
  CLASSIC_ELB_RESOURCE_TYPE,
  attachmentsFingerprint,
  classicElbPoliciesShown,
} from './cloud-control/elb-classic-policy-detach.js';
import { classicElbListenersShown } from './cloud-control/elb-classic-ownership.js';
import { withClassicElbMirrors } from './cloud-control/elb-classic-mirrors.js';
import type { ApiGatewayV2Reimport } from './apigwv2-body-import-patch.js';
import type { MaskerFn } from './masked-retry-logger.js';
import type { DeleteContext, RegionCheckPhase } from './region-check.js';
import type { RunningOperationWaits } from './cloud-control/running-operation.js';
import type { CcProtectionEntry } from './cc-protection-properties.js';
import { isNonProvisionable } from './unsupported-types.js';
import { enterCcOperation } from './slow-cc-operation-timeouts.js';
import type { InterruptWatch } from './interrupt-watch.js';
import type { Logger } from '../types/config.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  UpdateContext,
  IndeterminateGuard,
  ResourceNotFound,
} from '../types/resource.js';
import {
  CloudControlWaitAbandonedError,
  type AbandonedRequestOutcome,
} from './cloud-control/shared.js';
import type { ProtectedEc2Instance } from './cloud-control/delete-guards.js';
import { type IdLogSink, IdScrubLog, idLogScope } from './cloud-control/id-log.js';
import {
  create,
  createInIdLogScope,
  cleanupFailedCreateRemnant,
  withCreateSideSteps,
} from './cloud-control/create.js';
import { declaredCreateKey, refuseHeldCreateKey } from './cloud-control/create-held-key.js';
import {
  update,
  reimportApiGatewayV2,
  readApiGatewayV2DefinitionObject,
} from './cloud-control/update.js';
import { updateWithConflictResend } from './cloud-control/update-conflict-resend.js';
import { gatedUpdateInIdLogScope } from './cloud-control/ec2-instance-arming.js';
import { resendingRefusedObjectsWhole } from './cloud-control/whole-object-resend.js';
import {
  deleteImpl,
  deleteInIdLogScope,
  deleteThroughCloudControl,
  ec2ClientInCcRegion,
} from './cloud-control/delete.js';
import {
  isRdsParameterGroup,
  withSystemParameterValues,
} from './cloud-control/rds-parameter-defaults.js';
import { sdkDeleteDelegateInCcRegion } from './cloud-control/sdk-delete-delegate.js';
import { unsubscribeBeforeCcTopicDelete } from './cloud-control/sns-topic-subscriptions.js';
import {
  captureDeleteCompanions,
  DELETE_COMPANION_ROWS,
  defaultDeleteCompanionDeps,
  reportDeleteCompanions,
  reportDeleteCompanionsNamedEarlier,
  reportFailedDeleteCompanions,
  type CompanionCapture,
  COMPANION_RETRY_REUSE_MS,
} from './cloud-control/delete-companions.js';
import { REMNANT_COMPANION_READERS } from './cloud-control/remnant-companions.js';
import { injectiveKey } from '../state/record-keys.js';
import {
  agentCoreClientIn,
  failCopiedTagReconcile,
  reconcileCopiedNestedTagsAfterCcCreate,
  type CopiedTagClientFactory,
} from './cloud-control/copied-nested-tags.js';
import type { SdkDeleteFamily } from './cloud-control/delete-guards.js';
import {
  assertRecordedRegionAgainstClient,
  confirmDeleteTargetIdentity,
} from './cloud-control/delete-identity.js';
import {
  disableCcProtection,
  observeThenDisableCcProtection,
  reEnableCcProtection,
  warnGuardLeftOff,
  ccClientRegion,
  getResourceState,
} from './cloud-control/protection.js';
import type { RequestRun } from '../deployment/cc-pending-requests.js';
import { createdByRequest } from './cloud-control/created-by-request.js';
import {
  waitForOperation,
  resumeCreatedResource,
  resumeAbandonedRequest,
  abandonWait,
  buildResumeCommand,
} from './cloud-control/wait.js';
import {
  parseResourceModel,
  accountInfoForSynthesizedArn,
  mergeSparseModelReadback,
  isSparseAttributeMap,
  readCcResourceModel,
  handleError,
  sleep,
  readCurrentState,
  readResourceAbsence,
  maskDeployedNonAttributeKeys,
} from './cloud-control/read.js';
import { withoutEmptyNestedName } from './resource-name.js';
import { registryDriftUnorderedPaths } from './registry-unordered-paths.js';
import { alignCidrSpellings } from './providers/ec2/cidr-spelling.js';
import {
  withLateServiceDefaultsSettled,
  withSiblingDerivedMembersLive,
} from './cloud-control/late-service-defaults.js';
import { projectInstanceEbsBag } from './providers/ec2/instance-drift-ebs.js';
import { enrichResourceAttributes } from './cloud-control/enrich.js';
import {
  buildCodeDeployAliasClients,
  type CodeDeployAliasClients,
} from './cloud-control/codedeploy-alias-update.js';
import { importImpl, maskUncertifiedModelValues } from './cloud-control/import.js';
import { readParentSlot } from './cloud-control/parent-slot.js';
import { misreadMemberPaths } from './cloud-control/send-only-members.js';

export {
  s3RedirectRegion,
  CloudControlOperationFailedError,
  CloudControlWaitAbandonedError,
} from './cloud-control/shared.js';
export type { AbandonedRequestOutcome } from './cloud-control/shared.js';
export { isTransientPollFailure, isNotFoundMessage } from './cloud-control/poll-failure.js';
export {
  CALLER_PRINCIPAL_MASK,
  ACCOUNT_ID_MASK,
  maskCallerIdentity,
  handlerAuthFailureHint,
} from './cloud-control/caller-identity.js';
export {
  requiresCcDeleteIdentityCheck,
  CC_DELETE_REGION_IDENTITY_GUARD,
  deletesThroughSdkProvider,
} from './cloud-control/delete-guards.js';
import { renderedDefinitionSecretPaths } from '../deployment/secret-redaction/rendered-definition.js';
import { heldAccessKeyDeleteSkip } from './held-key-delete-guard.js';
export { RESUME_COMMAND } from './cloud-control/id-log.js';

export class CloudControlProvider implements ResourceProvider {
  cloudControlClient: CloudControlClient;
  private readonly baseLogger: Logger = getLogger().child('CloudControlProvider');
  /** Logger that scrubs secret-derived identifiers inside create/update/delete; print through it. */
  get logger(): IdLogSink {
    return idLogScope.getStore() ?? this.baseLogger;
  }
  patchGenerator = new JsonPatchGenerator();
  readonly warnedUnresolvableSchemaTypes = new Set<string>();
  readonly protectionFlips = new ProtectionFlipRegistry();
  readonly startedAliasDeployments = new Map<string, string>();
  codeDeployAliasClients(): Promise<CodeDeployAliasClients> {
    return buildCodeDeployAliasClients(() => this.cloudControlClient.config.region());
  }

  readonly MAX_WAIT_TIME_MS = 15 * 60 * 1000;
  readonly INITIAL_POLL_INTERVAL_MS = 1_000;
  readonly MAX_POLL_INTERVAL_MS = 10_000;
  readonly EMULATOR_POLL_INTERVAL_MS = 100;

  pollSchedule(): { initialMs: number; next: (previousMs: number) => number } {
    if (awsEndpointOverrideActive()) {
      const fixed = this.EMULATOR_POLL_INTERVAL_MS;
      return { initialMs: fixed, next: () => fixed };
    }
    return {
      initialMs: this.INITIAL_POLL_INTERVAL_MS,
      next: (previousMs) => Math.min(Math.ceil(previousMs * 1.5), this.MAX_POLL_INTERVAL_MS),
    };
  }
  /**
   * Bounds one unbroken run of transient poll failures, inside the wait budget, never extending
   * it.
   */
  readonly POLL_TRANSIENT_GRACE_MS = 2 * 60 * 1000;
  readonly PROTECTION_FLIP_TRANSIENT_GRACE_MS = 10_000;

  readonly sdkDeleteDelegates = new Map<
    SdkDeleteFamily,
    { region: string; provider: ResourceProvider }
  >();

  /**
   * Keep delegates across calls (one per region): their remove-protection registries must survive
   * a re-entered delete.
   */
  readonly asgDeleteDelegates = new Map<string | undefined, ResourceProvider>();

  copiedTagClientIn: CopiedTagClientFactory = agentCoreClientIn;

  constructor() {
    const awsClients = getAwsClients();
    this.cloudControlClient = awsClients.cloudControl;
  }

  refuseCreate(logicalId: string, resourceType: string, properties: Record<string, unknown>): void {
    refuseHeldCreateKey(
      logicalId,
      resourceType,
      declaredCreateKey(resourceType, properties),
      'beforeDelete'
    );
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    enterCcOperation(resourceType, 'CREATE');
    return create.call(
      this,
      logicalId,
      resourceType,
      withoutEmptyNestedName(resourceType, properties),
      context
    );
  }

  createInIdLogScope(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    idLog: IdScrubLog,
    mask: MaskerFn
  ): Promise<ResourceCreateResult> {
    return createInIdLogScope.call(this, logicalId, resourceType, properties, idLog, mask);
  }

  reconcileCopiedNestedTagsAfterCcCreate(
    logicalId: string,
    resourceType: string,
    physicalId: string,
    attributes: Record<string, unknown>,
    properties: Record<string, unknown>,
    mask: MaskerFn
  ): Promise<void> {
    return reconcileCopiedNestedTagsAfterCcCreate.call(
      this,
      logicalId,
      resourceType,
      physicalId,
      attributes,
      properties,
      mask
    );
  }

  failCopiedTagReconcile(
    error: unknown,
    logicalId: string,
    resourceType: string,
    physicalId: string,
    properties: Record<string, unknown>,
    region: string | undefined,
    mask: MaskerFn
  ): Promise<Error> {
    return failCopiedTagReconcile.call(
      this,
      error,
      logicalId,
      resourceType,
      physicalId,
      properties,
      region,
      mask
    );
  }

  cleanupFailedCreateRemnant(
    error: unknown,
    resourceType: string,
    logicalId: string,
    mask: MaskerFn,
    properties?: Record<string, unknown>,
    requestToken?: string,
    acceptedAt?: Date
  ): Promise<void> {
    return cleanupFailedCreateRemnant.call(
      this,
      error,
      resourceType,
      logicalId,
      mask,
      properties,
      requestToken,
      acceptedAt
    );
  }

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    enterCcOperation(resourceType, 'UPDATE');
    return updateWithConflictResend.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      withoutEmptyNestedName(resourceType, properties),
      withoutEmptyNestedName(resourceType, previousProperties),
      context
    );
  }

  updateOnce(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  updateInIdLogScope(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context: UpdateContext | undefined,
    idLog: IdScrubLog
  ): Promise<ResourceUpdateResult> {
    const attempt = (): Promise<ResourceUpdateResult> =>
      gatedUpdateInIdLogScope.call(
        this,
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context,
        idLog
      );
    return resendingRefusedObjectsWhole(idLog, attempt, (names) =>
      idLog.debug(
        `${logicalId}: the update sending ${names} member by member was refused; re-sending ${names} whole (go-to-k/cdkd#9131)`
      )
    );
  }

  reimportApiGatewayV2(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    reimport: ApiGatewayV2Reimport
  ): Promise<void> {
    return reimportApiGatewayV2.call(this, logicalId, physicalId, resourceType, reimport);
  }

  readApiGatewayV2DefinitionObject(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    location: unknown
  ): Promise<string> {
    return readApiGatewayV2DefinitionObject.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      location
    );
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    enterCcOperation(resourceType, 'DELETE');
    const held = heldAccessKeyDeleteSkip(
      logicalId,
      resourceType,
      physicalId,
      properties,
      this.logger
    );
    if (held !== undefined) return Promise.resolve(held);
    return deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  deleteInIdLogScope(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown> | undefined,
    context: DeleteContext | undefined
  ): Promise<void | ResourceDeleteResult> {
    return deleteInIdLogScope.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  /**
   * Read what survives before delete erases the link; only after every skip/refusal check. Keep it
   * across retried deletes.
   */
  async deleteThroughCloudControl(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context: DeleteContext | undefined,
    indeterminateGuard: IndeterminateGuard | undefined,
    flip: ProtectionFlipRecord | undefined,
    protectedEc2: ProtectedEc2Instance | undefined,
    properties: Record<string, unknown> | undefined
  ): Promise<void | ResourceDeleteResult> {
    const key = injectiveKey(resourceType, physicalId);
    // Every attempt takes the cached read out; reuse it only within the retry window.
    const kept = this.pendingDeleteCompanions.get(key);
    this.pendingDeleteCompanions.delete(key);
    let companions: CompanionCapture | undefined;
    let warned = false;
    if (kept !== undefined && Date.now() - kept.failedAt <= COMPANION_RETRY_REUSE_MS) {
      companions = kept.capture;
      warned = kept.warned;
    } else if (
      DELETE_COMPANION_ROWS[resourceType] !== undefined &&
      !(context?.remnantOfFailedCreate === true && REMNANT_COMPANION_READERS[resourceType])
    ) {
      const region = (await this.ccClientRegion().catch(() => undefined)) ?? '<region>';
      companions = await captureDeleteCompanions(
        resourceType,
        physicalId,
        logicalId,
        properties,
        async () => ({
          ...(await defaultDeleteCompanionDeps(this.cloudControlClient)),
          mask: context?.maskSecrets,
        }),
        this.logger,
        region
      );
    }
    let result: void | ResourceDeleteResult;
    try {
      result = await deleteThroughCloudControl.call(
        this,
        logicalId,
        physicalId,
        resourceType,
        context,
        indeterminateGuard,
        flip,
        protectedEc2,
        properties
      );
    } catch (error) {
      if (companions !== undefined) {
        if (!warned && DELETE_COMPANION_ROWS[resourceType]?.warnIfDeleteFails === true) {
          warned = await reportFailedDeleteCompanions(
            companions,
            resourceType,
            logicalId,
            this.logger,
            describeAwsFailure(error).summary
          );
        }
        this.pendingDeleteCompanions.set(key, {
          capture: companions,
          failedAt: Date.now(),
          warned,
        });
      }
      throw error;
    }
    if (companions !== undefined) {
      if (warned) reportDeleteCompanionsNamedEarlier(resourceType, logicalId, this.logger);
      else await reportDeleteCompanions(companions, resourceType, logicalId, this.logger);
    }
    return result;
  }

  private readonly pendingDeleteCompanions = new Map<
    string,
    { capture: CompanionCapture; failedAt: number; warned: boolean }
  >();

  sdkDeleteDelegateInCcRegion(
    resourceType: string,
    logicalId: string,
    physicalId: string
  ): Promise<ResourceProvider> {
    return sdkDeleteDelegateInCcRegion.call(this, resourceType, logicalId, physicalId);
  }

  unsubscribeBeforeCcTopicDelete(
    resourceType: string,
    logicalId: string,
    physicalId: string,
    properties: Record<string, unknown> | undefined,
    context: DeleteContext | undefined
  ): Promise<<T>(deleted: Promise<T>) => Promise<T>> {
    return unsubscribeBeforeCcTopicDelete.call(
      this,
      resourceType,
      logicalId,
      physicalId,
      properties,
      context
    );
  }

  ec2ClientInCcRegion(
    resourceType: string,
    logicalId: string,
    physicalId: string
  ): Promise<EC2Client> {
    return ec2ClientInCcRegion.call(this, resourceType, logicalId, physicalId);
  }

  async parentSlotMoved(
    physicalId: string,
    logicalId: string,
    resourceType: string
  ): Promise<boolean> {
    const slot = await readParentSlot(
      resourceType,
      logicalId,
      physicalId,
      () => this.ccClientRegion(),
      (m) => this.logger.debug(m)
    );
    return slot?.kind === 'moved';
  }

  assertRecordedRegionAgainstClient(
    phase: RegionCheckPhase,
    expectedRegion: string | undefined,
    resourceType: string,
    logicalId: string,
    physicalId: string
  ): Promise<void> {
    return assertRecordedRegionAgainstClient.call(
      this,
      phase,
      expectedRegion,
      resourceType,
      logicalId,
      physicalId
    );
  }

  confirmDeleteTargetIdentity(
    logicalId: string,
    resourceType: string,
    physicalId: string,
    context?: DeleteContext
  ): Promise<IndeterminateGuard | undefined> {
    return confirmDeleteTargetIdentity.call(this, logicalId, resourceType, physicalId, context);
  }

  disableCcProtection(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    entry: CcProtectionEntry,
    waits?: RunningOperationWaits
  ): Promise<boolean> {
    return disableCcProtection.call(this, logicalId, physicalId, resourceType, entry, waits);
  }

  observeThenDisableCcProtection(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    entry: CcProtectionEntry,
    flip: ProtectionFlipRecord,
    mask: MaskerFn | undefined,
    confirmIdentity?: () => Promise<void>
  ): Promise<'waited' | 'deleted' | undefined> {
    return observeThenDisableCcProtection.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      entry,
      flip,
      mask,
      confirmIdentity
    );
  }

  reEnableCcProtection(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    entry: CcProtectionEntry
  ): Promise<void> {
    return reEnableCcProtection.call(this, logicalId, physicalId, resourceType, entry);
  }

  warnGuardLeftOff(
    flip: ProtectionFlipRecord,
    error: unknown,
    site: ProtectionGuardSite,
    logicalId: string,
    physicalId: string
  ): void {
    return warnGuardLeftOff.call(this, flip, error, site, logicalId, physicalId);
  }

  ccClientRegion(): Promise<string | undefined> {
    return ccClientRegion.call(this);
  }

  /** Classic ELB attachments a settle confirmed with ELB, by physical id; read once. */
  private readonly classicElbAttachmentsHeld = new Map<string, string>();

  /** Names a Classic ELB update's previous sides managed, by physical id: a listener left holding one is not restored. */
  private readonly classicElbManagedNames = new Map<
    string,
    { names: ReadonlySet<string>; ports?: ReadonlyMap<string, ReadonlySet<string>> | undefined }
  >();

  noteClassicElbManagedNames(
    physicalId: string,
    names: ReadonlySet<string>,
    attachedPorts?: ReadonlyMap<string, ReadonlySet<string>>
  ): void {
    this.classicElbManagedNames.set(physicalId, { names, ports: attachedPorts });
  }

  noteClassicElbAttachmentsHeld(
    physicalId: string,
    desired: Record<string, unknown> | undefined
  ): void {
    if (desired === undefined) this.classicElbAttachmentsHeld.delete(physicalId);
    else this.classicElbAttachmentsHeld.set(physicalId, attachmentsFingerprint(desired));
  }

  /**
   * The read model cannot show a Classic ELB policy's ports, so `Policies` counts as held only
   * where this provider's own settle just confirmed the attachments with ELB; `Listeners` are
   * compared in the read model's spelling.
   */
  unsettledValueSettled(
    resourceType: string,
    name: string,
    desired: Record<string, unknown>,
    live: unknown,
    liveProperties?: Record<string, unknown>,
    physicalId?: string
  ): boolean | undefined {
    if (resourceType !== CLASSIC_ELB_RESOURCE_TYPE) return undefined;
    if (name === 'Listeners') {
      const noted =
        physicalId === undefined ? undefined : this.classicElbManagedNames.get(physicalId);
      return classicElbListenersShown(desired, live, noted?.names ?? new Set(), noted?.ports);
    }
    if (name !== 'Policies') return undefined;
    if (physicalId === undefined) return undefined;
    const confirmed = this.classicElbAttachmentsHeld.get(physicalId);
    this.classicElbAttachmentsHeld.delete(physicalId);
    if (confirmed !== attachmentsFingerprint(desired)) return undefined;
    // The settle already judged the extra live policies against the previous side.
    return (
      liveProperties !== undefined && classicElbPoliciesShown(desired, liveProperties, () => true)
    );
  }

  getResourceState(
    resourceType: string,
    physicalId: string
  ): Promise<Record<string, unknown> | null> {
    return getResourceState.call(this, resourceType, physicalId);
  }

  waitForOperation(
    requestToken: string,
    logicalId: string,
    operation: 'CREATE' | 'UPDATE' | 'DELETE',
    resourceType: string,
    transientGraceMs: number = this.POLL_TRANSIENT_GRACE_MS,
    abandonBeforeDeadline = false,
    watch?: InterruptWatch
  ): Promise<ProgressEvent> {
    return waitForOperation.call(
      this,
      requestToken,
      logicalId,
      operation,
      resourceType,
      transientGraceMs,
      abandonBeforeDeadline,
      watch
    );
  }

  resumeCreatedResource(
    logicalId: string,
    resourceType: string,
    identifier: string,
    properties: Record<string, unknown>,
    ...rest: [context?: CreateContext, createdWithin?: RequestRun]
  ): Promise<ResourceCreateResult> {
    return withCreateSideSteps(
      this,
      logicalId,
      resourceType,
      properties,
      () =>
        resumeCreatedResource.call(this, logicalId, resourceType, identifier, properties, ...rest),
      true
    );
  }

  resumeAbandonedRequest(
    requestToken: string,
    logicalId: string,
    resourceType: string
  ): Promise<AbandonedRequestOutcome> {
    return resumeAbandonedRequest.call(this, requestToken, logicalId, resourceType);
  }

  createdByRequest(
    ...args: Parameters<typeof createdByRequest>
  ): ReturnType<typeof createdByRequest> {
    return createdByRequest.call(this, ...args);
  }

  abandonWait(
    requestToken: string,
    logicalId: string,
    operation: 'CREATE' | 'UPDATE' | 'DELETE',
    resourceType: string,
    lastSeenIdentifier: string | undefined,
    reason: string,
    cause: unknown
  ): Promise<CloudControlWaitAbandonedError> {
    return abandonWait.call(
      this,
      requestToken,
      logicalId,
      operation,
      resourceType,
      lastSeenIdentifier,
      reason,
      cause
    );
  }

  buildResumeCommand(requestToken: string): Promise<string> {
    return buildResumeCommand.call(this, requestToken);
  }

  parseResourceModel(resourceModel: string, log: IdLogSink = this.logger): Record<string, unknown> {
    return parseResourceModel.call(this, resourceModel, log);
  }

  accountInfoForSynthesizedArn(
    resourceType: string,
    attributeName: string,
    physicalId: string,
    log: IdLogSink = this.logger
  ): Promise<AwsAccountInfo | undefined> {
    return accountInfoForSynthesizedArn.call(this, resourceType, attributeName, physicalId, log);
  }

  enrichResourceAttributes(
    resourceType: string,
    physicalId: string,
    attributes: Record<string, unknown>,
    log: IdLogSink = this.logger
  ): Promise<Record<string, unknown>> {
    return enrichResourceAttributes.call(this, resourceType, physicalId, attributes, log);
  }

  mergeSparseModelReadback(
    resourceType: string,
    physicalId: string,
    attributes: Record<string, unknown>,
    log: IdLogSink = this.logger
  ): Promise<Record<string, unknown>> {
    return mergeSparseModelReadback.call(this, resourceType, physicalId, attributes, log);
  }

  isSparseAttributeMap(attributes: Record<string, unknown>, physicalId: string): boolean {
    return isSparseAttributeMap.call(this, attributes, physicalId);
  }

  getDriftUnorderedPaths(resourceType: string): string[] {
    return [...registryDriftUnorderedPaths(resourceType)];
  }

  canonicalizeDriftProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return withoutEmptyNestedName(resourceType, properties);
  }

  getDriftUnknownPaths(resourceType: string): string[] {
    return misreadMemberPaths(resourceType).map((path) => path.join('.'));
  }

  /** Canonicalize the AWS side to the baseline's spelling; the baseline changes only at a late service default or a sibling-derived member. */
  async canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    baseline = withLateServiceDefaultsSettled(resourceType, baseline, aws, properties ?? {});
    baseline = withSiblingDerivedMembersLive(resourceType, baseline, aws, properties ?? {});
    const mirrors = { declared: properties ?? {}, sentFrom: [], earlier: baseline, read: aws };
    baseline = withClassicElbMirrors(resourceType, mirrors);
    const aligned = alignCidrSpellings(resourceType, baseline, aws);
    if (isRdsParameterGroup(resourceType)) {
      const io = {
        region: () => this.ccClientRegion(),
        warn: (m: string) => this.logger.warn(m),
      };
      return {
        baseline,
        aws: await withSystemParameterValues(io, resourceType, baseline, aligned),
      };
    }
    if (resourceType !== 'AWS::EC2::Instance') return { baseline, aws: aligned };
    const io = {
      ec2: () => this.ec2ClientInCcRegion(resourceType, 'drift baseline', 'lookup'),
      debug: (m: string) => this.logger.debug(m),
    };
    return { baseline, aws: await projectInstanceEbsBag(io, baseline, aligned, properties) };
  }

  readCcResourceModel(
    resourceType: string,
    physicalId: string,
    log: IdLogSink = this.logger
  ): Promise<Record<string, unknown> | undefined> {
    return readCcResourceModel.call(this, resourceType, physicalId, log);
  }

  handleError(
    error: unknown,
    operation: string,
    resourceType: string,
    logicalId: string,
    physicalId?: string
  ): never {
    return handleError.call(this, error, operation, resourceType, logicalId, physicalId);
  }

  sleep(ms: number): Promise<void> {
    return sleep.call(this, ms);
  }

  static isSupportedResourceType(resourceType: string): boolean {
    const unsupportedTypes = new Set([
      'AWS::IAM::Role',
      'AWS::IAM::Policy',
      'AWS::IAM::User',
      'AWS::IAM::Group',
      'AWS::IAM::InstanceProfile',

      'AWS::Lambda::LayerVersion',

      'AWS::S3::BucketPolicy',

      'AWS::CloudFormation::Stack',
      'AWS::CloudFormation::WaitCondition',
      'AWS::CloudFormation::WaitConditionHandle',
      'AWS::CloudFormation::CustomResource',

      'AWS::CDK::Metadata',
      'Custom::CDKBucketDeployment',
      'Custom::S3AutoDeleteObjects',
    ]);

    if (unsupportedTypes.has(resourceType)) {
      return false;
    }

    if (
      resourceType.startsWith('Custom::') ||
      resourceType.startsWith('AWS::CloudFormation::CustomResource')
    ) {
      return false;
    }

    if (isNonProvisionable(resourceType)) {
      return false;
    }

    return resourceType.startsWith('AWS::');
  }

  getDriftSecretPathAliases(
    resourceType: string,
    properties: Record<string, unknown>,
    secretPaths: ReadonlySet<string>
  ): string[] {
    // A flow fills the placeholders of a text body only, and reads an object back as written.
    if (resourceType === 'AWS::Bedrock::Flow' && properties['DefinitionString'] === undefined) {
      return [];
    }
    const paths = renderedDefinitionSecretPaths(properties, secretPaths);
    return paths.length === 0 ? [] : ['DefinitionString', ...paths];
  }

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, resourceType, _properties, context);
  }

  readResourceAbsence(
    identifier: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    return readResourceAbsence.call(this, identifier, resourceType, context.expectedRegion);
  }

  maskDeployedNonAttributeKeys(
    attributes: Record<string, unknown>,
    modelKeys: readonly string[],
    resourceType: string,
    physicalId: string,
    attributeNamesLookup: Promise<ReadonlySet<string> | undefined>,
    desired: Record<string, unknown>,
    mask: MaskerFn,
    log: IdLogSink = this.logger
  ): Promise<Record<string, unknown>> {
    return maskDeployedNonAttributeKeys.call(
      this,
      attributes,
      modelKeys,
      resourceType,
      physicalId,
      attributeNamesLookup,
      desired,
      mask,
      log
    );
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  maskUncertifiedModelValues(
    model: Record<string, unknown>,
    resourceType: string,
    physicalId: string
  ): Promise<Record<string, unknown>> {
    return maskUncertifiedModelValues.call(this, model, resourceType, physicalId);
  }
}
