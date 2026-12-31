import { LambdaClient } from '@aws-sdk/client-lambda';
import {
  ElasticLoadBalancingV2Client,
  type Action,
  type Certificate,
  type TargetDescription,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import type { NameHeldBefore } from './create-ownership.js';
import type { RetryLogger } from '../../deployment/retry.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  RefuseCreateAfterReadsContext,
  UpdateContext,
  SecretMasker,
  ReadCurrentStateContext,
  ResourceNotFound,
  ResourceIdentityVerdict,
} from '../../types/resource.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import {
  ProtectionFlipRegistry,
  type ProtectionFlipRecord,
} from './deletion-protection-compensation.js';
import {
  wrapCaughtError,
  getClient,
  waitForLambdaTargetsActive,
  maskedRetryLogger,
  maskErrorMessage,
  cleanupFailureText,
  isDeleteTargetGone,
  logDeleteTargetGone,
  create,
  createPreflight,
  update,
  applyUpdate,
  deleteImpl,
  isSameResource,
  readElbv2ArnIfExists,
  isNotFoundError,
} from './elbv2/core.js';
import {
  createLoadBalancer,
  waitForCapacityReservationProvisioned,
  deleteLoadBalancer,
  deleteLoadBalancerOnce,
} from './elbv2/load-balancer.js';
import { updateLoadBalancer } from './elbv2/load-balancer-update.js';
import { createTargetGroup, updateTargetGroup, deleteTargetGroup } from './elbv2/target-group.js';
import {
  listenerPortHeld,
  listenerOnPort,
  refuseForeignListener,
  refuseListenerCreateAfterReads,
  createListener,
  updateListener,
  deleteListener,
} from './elbv2/listener.js';
import {
  normalizeAttributes,
  diffAttributes,
  diffAttributeBag,
  readUpdateTargets,
  applyTagDiff,
  convertActions,
  convertCertificates,
} from './elbv2/attributes.js';
import {
  readCurrentState,
  readLoadBalancer,
  readTargetGroup,
  attachRegisteredTargets,
  getDriftUnknownPaths,
  getDriftSendOnlyPaths,
  getDriftUnorderedPaths,
  canonicalizeDriftPair,
  canonicalizeDriftProperties,
  unsettledValueSettled,
  readListener,
  attachTags,
} from './elbv2/read-state.js';
import {
  generatedCreateName,
  holderCreatedAt,
  lookupNames,
  importImpl,
  importLoadBalancer,
  importTargetGroup,
} from './elbv2/import.js';
import { LISTENER_LEFT_IN_PLACE_ON_REMOVAL } from './elbv2/shared.js';
const LOAD_BALANCER_READBACK_KEYS = [
  'EnablePrefixForIpv6SourceNat',
  'EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic',
  'IpAddressType',
  'Ipv4IpamPoolId',
  'LoadBalancerAttributes',
  'MinimumLoadBalancerCapacity',
  'Name',
  'Scheme',
  'SecurityGroups',
  'Subnets',
  'Tags',
  'Type',
] as const;
const TARGET_GROUP_READBACK_KEYS = [
  'HealthCheckEnabled',
  'HealthCheckIntervalSeconds',
  'HealthCheckPath',
  'HealthCheckPort',
  'HealthCheckProtocol',
  'HealthCheckTimeoutSeconds',
  'HealthyThresholdCount',
  'IpAddressType',
  'Matcher',
  'Name',
  'Port',
  'Protocol',
  'ProtocolVersion',
  'Tags',
  'TargetControlPort',
  'TargetGroupAttributes',
  'TargetType',
  'UnhealthyThresholdCount',
  'VpcId',
] as const;
const LISTENER_READBACK_KEYS = [
  'AlpnPolicy',
  'Certificates',
  'DefaultActions',
  'ListenerAttributes',
  'LoadBalancerArn',
  'MutualAuthentication',
  'Port',
  'Protocol',
  'SslPolicy',
  'Tags',
] as const;

export { capacityReservationDelays, loadBalancerProtectionSite } from './elbv2/shared.js';

export class ELBv2Provider implements ResourceProvider {
  readonly resumingCreateTypes: ReadonlySet<string> = new Set([
    'AWS::ElasticLoadBalancingV2::LoadBalancer',
    'AWS::ElasticLoadBalancingV2::TargetGroup',
  ]);
  elbv2Client?: ElasticLoadBalancingV2Client;

  readonly providerRegion: string | undefined;
  constructor(options?: { region?: string }) {
    this.providerRegion = options?.region ?? ambientRegion();
  }

  logger: ConsoleLogger = getLogger().child('ELBv2Provider');

  wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    return wrapCaughtError.call(this, mask, error, build);
  }

  readonly protectionFlips = new ProtectionFlipRegistry();

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::ElasticLoadBalancingV2::LoadBalancer',
      new Set([
        'Name',
        'Subnets',
        'SubnetMappings',
        'SecurityGroups',
        'Scheme',
        'Type',
        'IpAddressType',
        'LoadBalancerAttributes',
        'Tags',
        'EnablePrefixForIpv6SourceNat',
        'EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic',
        'Ipv4IpamPoolId',
        'MinimumLoadBalancerCapacity',
        'EnableCapacityReservationProvisionStabilize',
      ]),
    ],
    [
      'AWS::ElasticLoadBalancingV2::TargetGroup',
      new Set([
        'Protocol',
        'Port',
        'VpcId',
        'TargetType',
        'ProtocolVersion',
        'HealthCheckProtocol',
        'HealthCheckPort',
        'HealthCheckPath',
        'HealthCheckEnabled',
        'HealthCheckIntervalSeconds',
        'HealthCheckTimeoutSeconds',
        'HealthyThresholdCount',
        'UnhealthyThresholdCount',
        'Matcher',
        'Name',
        'Tags',
        'IpAddressType',
        'TargetControlPort',
        'TargetGroupAttributes',
        'Targets',
        'QuicCidEncryptionEnabled',
        'QuicCidEncryption',
      ]),
    ],
    [
      'AWS::ElasticLoadBalancingV2::Listener',
      new Set([
        'LoadBalancerArn',
        'Certificates',
        'DefaultActions',
        'Port',
        'Protocol',
        'SslPolicy',
        'AlpnPolicy',
        'MutualAuthentication',
        'ListenerAttributes',
        'Tags',
      ]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::ElasticLoadBalancingV2::LoadBalancer',
      new Set([
        'Name',
        'Scheme',
        'Type',
        'Subnets',
        'SubnetMappings',
        'SecurityGroups',
        'Tags',
        'IpAddressType',
        'Ipv4IpamPoolId',
        'MinimumLoadBalancerCapacity',
        'EnableCapacityReservationProvisionStabilize',
        // Left in place on removal, as CloudFormation leaves them.
        'LoadBalancerAttributes',
        'EnablePrefixForIpv6SourceNat',
        'EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic',
      ]),
    ],
    [
      'AWS::ElasticLoadBalancingV2::TargetGroup',
      new Set([
        'Protocol',
        'Port',
        'VpcId',
        'TargetType',
        'ProtocolVersion',
        'Name',
        'IpAddressType',
        'TargetControlPort',
        'QuicCidEncryptionEnabled',
        'QuicCidEncryption',
        'HealthCheckPort',
        'Targets',
        'Tags',
        // Left in place on removal, as CloudFormation leaves them.
        'HealthCheckProtocol',
        'HealthCheckPath',
        'HealthCheckEnabled',
        'HealthCheckIntervalSeconds',
        'HealthCheckTimeoutSeconds',
        'HealthyThresholdCount',
        'UnhealthyThresholdCount',
        'Matcher',
        'TargetGroupAttributes',
      ]),
    ],
    [
      'AWS::ElasticLoadBalancingV2::Listener',
      new Set([
        'LoadBalancerArn',
        'DefaultActions',
        'ListenerAttributes',
        'Tags',
        // Left in place on removal as CloudFormation does, unless AWS clears them on a protocol
        // change.
        ...LISTENER_LEFT_IN_PLACE_ON_REMOVAL,
      ]),
    ],
  ]);

  readonly lambdaClients = new Map<string, LambdaClient>();

  getClient(): ElasticLoadBalancingV2Client {
    return getClient.call(this);
  }

  waitForLambdaTargetsActive(
    logicalId: string,
    targetType: unknown,
    targets: TargetDescription[]
  ): Promise<void> {
    return waitForLambdaTargetsActive.call(this, logicalId, targetType, targets);
  }

  maskedRetryLogger(maskSecrets: SecretMasker | undefined): RetryLogger {
    return maskedRetryLogger.call(this, maskSecrets);
  }

  maskErrorMessage(error: unknown, maskSecrets: SecretMasker | undefined): string {
    return maskErrorMessage.call(this, error, maskSecrets);
  }

  cleanupFailureText(
    head: string,
    cleanupError: unknown,
    maskSecrets: SecretMasker | undefined
  ): string {
    return cleanupFailureText.call(this, head, cleanupError, maskSecrets);
  }

  isDeleteTargetGone(
    error: unknown,
    context: DeleteContext | undefined,
    notFoundName: string
  ): boolean {
    return isDeleteTargetGone.call(this, error, context, notFoundName);
  }

  logDeleteTargetGone(
    context: DeleteContext | undefined,
    what: string,
    physicalId: string,
    logicalId: string,
    debugText: string
  ): void {
    return logDeleteTargetGone.call(this, context, what, physicalId, logicalId, debugText);
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    return createPreflight(logicalId, resourceType, properties, context);
  }

  async refuseCreateAfterReads(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: RefuseCreateAfterReadsContext
  ): Promise<void> {
    if (resourceType !== 'AWS::ElasticLoadBalancingV2::Listener') return;
    await refuseListenerCreateAfterReads.call(this, logicalId, resourceType, properties, context);
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  update(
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

  applyUpdate(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return applyUpdate.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, _properties, context);
  }

  isSameResource(
    journaledPhysicalId: string,
    record: { physicalId: string },
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<ResourceIdentityVerdict> {
    return isSameResource.call(this, journaledPhysicalId, record, resourceType, context);
  }

  readElbv2ArnIfExists(resourceType: string, arn: string): Promise<string | undefined> {
    return readElbv2ArnIfExists.call(this, resourceType, arn);
  }

  createLoadBalancer(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    maskSecrets?: SecretMasker
  ): Promise<ResourceCreateResult> {
    return createLoadBalancer.call(this, logicalId, resourceType, properties, maskSecrets);
  }

  updateLoadBalancer(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    callerMaskSecrets?: SecretMasker,
    fromReadback = false
  ): Promise<ResourceUpdateResult> {
    return updateLoadBalancer.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      callerMaskSecrets,
      fromReadback
    );
  }

  waitForCapacityReservationProvisioned(lbArn: string, logicalId: string): Promise<void> {
    return waitForCapacityReservationProvisioned.call(this, lbArn, logicalId);
  }

  deleteLoadBalancer(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context?: DeleteContext
  ): Promise<void> {
    return deleteLoadBalancer.call(this, logicalId, physicalId, resourceType, context);
  }

  deleteLoadBalancerOnce(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context: DeleteContext | undefined,
    flip: ProtectionFlipRecord
  ): Promise<void> {
    return deleteLoadBalancerOnce.call(this, logicalId, physicalId, resourceType, context, flip);
  }

  createTargetGroup(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    maskSecrets?: SecretMasker
  ): Promise<ResourceCreateResult> {
    return createTargetGroup.call(this, logicalId, resourceType, properties, maskSecrets);
  }

  updateTargetGroup(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    callerMaskSecrets?: SecretMasker,
    fromReadback = false
  ): Promise<ResourceUpdateResult> {
    return updateTargetGroup.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      callerMaskSecrets,
      fromReadback
    );
  }

  deleteTargetGroup(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context?: DeleteContext
  ): Promise<void> {
    return deleteTargetGroup.call(this, logicalId, physicalId, resourceType, context);
  }

  listenerPortHeld(loadBalancerArn: string, port: number | undefined): Promise<boolean> {
    return listenerPortHeld.call(this, loadBalancerArn, port);
  }

  listenerOnPort(loadBalancerArn: string, port: number | undefined): Promise<string | undefined> {
    return listenerOnPort.call(this, loadBalancerArn, port);
  }

  refuseForeignListener(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    maskSecrets: SecretMasker | undefined,
    replayingState: boolean,
    replaced?: string
  ): Promise<NameHeldBefore> {
    return refuseForeignListener.call(
      this,
      logicalId,
      resourceType,
      properties,
      maskSecrets,
      replayingState,
      replaced
    );
  }

  createListener(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    maskSecrets?: SecretMasker,
    replayingState = false
  ): Promise<ResourceCreateResult> {
    return createListener.call(
      this,
      logicalId,
      resourceType,
      properties,
      maskSecrets,
      replayingState
    );
  }

  updateListener(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return updateListener.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  deleteListener(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context?: DeleteContext
  ): Promise<void> {
    return deleteListener.call(this, logicalId, physicalId, resourceType, context);
  }

  normalizeAttributes(raw: unknown): Array<{ Key: string; Value: string }> {
    return normalizeAttributes.call(this, raw);
  }

  diffAttributes(
    newAttrs: Array<{ Key: string; Value: string }>,
    oldAttrs: Array<{ Key: string; Value: string }>,
    removalValue: (key: string, currentValue: string) => string | undefined
  ): Array<{ Key: string; Value: string }> {
    return diffAttributes.call(this, newAttrs, oldAttrs, removalValue);
  }

  diffAttributeBag(
    bag: 'LoadBalancerAttributes' | 'TargetGroupAttributes' | 'ListenerAttributes',
    logicalId: string,
    desired: unknown,
    previous: unknown,
    removalValue: (key: string, currentValue: string) => string | undefined,
    fromReadback: boolean,
    maskSecrets: SecretMasker | undefined
  ): Array<{ Key: string; Value: string }> {
    return diffAttributeBag.call(
      this,
      bag,
      logicalId,
      desired,
      previous,
      removalValue,
      fromReadback,
      maskSecrets
    );
  }

  readUpdateTargets(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    desiredRaw: unknown,
    recordedRaw: unknown,
    groupPort: unknown
  ): Promise<{ newTargets: TargetDescription[]; oldTargets: TargetDescription[] }> {
    return readUpdateTargets.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      desiredRaw,
      recordedRaw,
      groupPort
    );
  }

  applyTagDiff(
    arn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown,
    maskSecrets?: SecretMasker
  ): Promise<void> {
    return applyTagDiff.call(
      this,
      arn,
      resourceType,
      logicalId,
      oldTagsRaw,
      newTagsRaw,
      maskSecrets
    );
  }

  convertActions(actions: Array<Record<string, unknown>> | undefined): Action[] | undefined {
    return convertActions.call(this, actions);
  }

  convertCertificates(
    certificates: Array<Record<string, unknown>> | undefined
  ): Certificate[] | undefined {
    return convertCertificates.call(this, certificates);
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    switch (resourceType) {
      case 'AWS::ElasticLoadBalancingV2::LoadBalancer':
        return LOAD_BALANCER_READBACK_KEYS;
      case 'AWS::ElasticLoadBalancingV2::TargetGroup':
        return TARGET_GROUP_READBACK_KEYS;
      case 'AWS::ElasticLoadBalancingV2::Listener':
        return LISTENER_READBACK_KEYS;
      default:
        return [];
    }
  }

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, resourceType, properties, context);
  }

  readLoadBalancer(
    physicalId: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readLoadBalancer.call(this, physicalId, properties, context);
  }

  readTargetGroup(
    physicalId: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readTargetGroup.call(this, physicalId);
  }

  attachRegisteredTargets(result: Record<string, unknown>, targetGroupArn: string): Promise<void> {
    return attachRegisteredTargets.call(this, result, targetGroupArn);
  }

  getDriftUnknownPaths(resourceType: string, properties?: Record<string, unknown>): string[] {
    return getDriftUnknownPaths.call(this, resourceType, properties);
  }

  getDriftSendOnlyPaths(resourceType: string): readonly string[] {
    return getDriftSendOnlyPaths(resourceType);
  }

  getDriftUnorderedPaths(resourceType: string): string[] {
    return getDriftUnorderedPaths.call(this, resourceType);
  }

  canonicalizeDriftProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalizeDriftProperties.call(this, resourceType, properties);
  }

  unsettledValueSettled(
    resourceType: string,
    name: string,
    desired: Record<string, unknown>,
    live: unknown
  ): boolean | undefined {
    return unsettledValueSettled(resourceType, name, desired, live);
  }

  canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return canonicalizeDriftPair.call(this, resourceType, baseline, aws, properties);
  }

  readListener(
    physicalId: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readListener.call(this, physicalId);
  }

  attachTags(result: Record<string, unknown>, arn: string): Promise<void> {
    return attachTags.call(this, result, arn);
  }

  generatedCreateName(
    resourceType: string,
    logicalId: string,
    properties: Record<string, unknown>
  ): string | undefined {
    return generatedCreateName.call(this, resourceType, logicalId, properties);
  }

  holderCreatedAt(resourceType: string, physicalId: string): Promise<number | undefined> {
    return holderCreatedAt.call(this, resourceType, physicalId);
  }

  lookupNames(resourceType: string, names: readonly string[]): Promise<Map<string, string>> {
    return lookupNames.call(this, resourceType, names);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  importLoadBalancer(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importLoadBalancer.call(this, input);
  }

  importTargetGroup(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importTargetGroup.call(this, input);
  }

  isNotFoundError(error: unknown): boolean {
    return isNotFoundError.call(this, error);
  }
}
