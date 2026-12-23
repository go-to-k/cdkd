import { DATA_LAKE_SETTINGS_TYPE } from './providers/lakeformation-data-lake-settings/settings-merge.js';
import type { ResourceProvider } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { CloudControlProvider } from './cloud-control-provider.js';
import { CustomResourceProvider } from './providers/custom-resource-provider.js';
import { WaitConditionSignalStore } from './wait-condition-signal-store.js';
import { getLogger } from '../utils/logger.js';
import { closedCloudControlRouteReason, hasNoCloudControlHandlers } from './unsupported-types.js';
import { findActionableSdkUnwired } from './property-coverage.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { getAccountInfo } from '../deployment/intrinsic-function-resolver.js';
import { derivePartitionAndUrlSuffix } from '../utils/aws-partition.js';
import { buildUnroutableSdkUnwiredMessage, getProviderFor } from './provider-registry/routing.js';
import {
  validateCustomResourceSecureReferences,
  validateMutuallyExclusiveProperties,
  validateNestedRequiredProperties,
  validateResourceProperties,
  validateResourceTypes,
} from './provider-registry/validate.js';
import {
  findAutoRouteHits,
  reportSdkUnwiredDecisions,
  reportUnrecognizedProperties,
} from './provider-registry/report.js';

import {
  STICKY_CC_MIGRATION_EXEMPT,
  type StickyExemptEntry,
} from './provider-registry/sticky-exempt.js';
import type { CcPhysicalIdContext } from './sticky-exempt-physical-id.js';

export {
  STICKY_CC_MIGRATION_EXEMPT,
  type StickyExemptEntry,
  type StickyExemptMode,
} from './provider-registry/sticky-exempt.js';

export type ProvisionedBy = 'sdk' | 'cc-api';

export interface ProviderRoutingDecision {
  provider: ResourceProvider;
  provisionedBy: ProvisionedBy;
  ccRouteReason?: { properties: string[] };
  sdkMigration?: true;
}

export interface GetProviderForInput {
  resourceType: string;
  properties?: Record<string, unknown> | undefined;
  provisionedBy?: ProvisionedBy | undefined;
  /**
   * The state record's resolved bag, not a CC read-back. Omitting it blocks the cc-api to SDK flip
   * and routes unrecognized keys on presence alone.
   */
  previousProperties?: Record<string, unknown> | undefined;
  quiet?: boolean;
  /**
   * Required for --recreate-via-cc-api and --pin-cc-api to keep the CC route; 'cc-broken' types
   * ignore it on purpose.
   */
  forceCcApi?: boolean | undefined;
}

export interface AutoRouteHit {
  logicalId: string;
  resourceType: string;
  properties: string[];
}

/** Every site handing a cc-api record's id to an SDK provider must call this. */
export async function sdkAddressedPhysicalId(
  record: Pick<ResourceState, 'resourceType' | 'physicalId' | 'properties'>,
  logicalId: string,
  region: string
): Promise<string> {
  const { resourceType, physicalId } = record;
  const entry = STICKY_CC_MIGRATION_EXEMPT.get(resourceType);
  const normalize = entry?.normalizeCcPhysicalId;
  if (normalize === undefined) return physicalId;
  const reads = entry?.normalizerReadsAccountId === true;
  const ctx = {
    properties: record.properties ?? {},
    region,
    accountId: reads ? ACCOUNT_PLACEHOLDER : '',
    partition: derivePartitionAndUrlSuffix(region).partition,
  };
  const normalized = normalizeOrRefuse(entry!, normalize, physicalId, ctx, logicalId, resourceType);
  if (!reads) return normalized;
  const { accountId } = await getAccountInfo(region);
  return normalizeOrRefuse(
    entry!,
    normalize,
    physicalId,
    { ...ctx, accountId },
    logicalId,
    resourceType
  );
}

const ACCOUNT_PLACEHOLDER = '000000000000';

function normalizeOrRefuse(
  entry: StickyExemptEntry,
  normalize: NonNullable<StickyExemptEntry['normalizeCcPhysicalId']>,
  physicalId: string,
  ctx: CcPhysicalIdContext,
  logicalId: string,
  resourceType: string
): string {
  try {
    return normalize(physicalId, ctx);
  } catch (error) {
    const reason = describeAwsFailure(error).detail;
    const remedy =
      entry.mode === 'sdk-coverage'
        ? ` Pass --pin-cc-api ${logicalId} to keep it on Cloud Control.`
        : '';
    throw new Error(
      `${logicalId} (${resourceType}) cannot move from Cloud Control to its SDK provider: ${reason}.${remedy}`
    );
  }
}

export async function sdkAddressedRecord(
  record: ResourceState,
  logicalId: string,
  region: string
): Promise<ResourceState> {
  const physicalId = await sdkAddressedPhysicalId(record, logicalId, region);
  const attribute = STICKY_CC_MIGRATION_EXEMPT.get(record.resourceType)?.ccIdentityAttribute;
  if (attribute === undefined) return { ...record, physicalId };
  return {
    ...record,
    physicalId,
    attributes: { ...record.attributes, [attribute]: record.physicalId },
  };
}

export function assertSdkReadMatchesCcId(
  record: Pick<ResourceState, 'resourceType' | 'physicalId'>,
  logicalId: string,
  attributes: Record<string, unknown>
): void {
  const attribute = STICKY_CC_MIGRATION_EXEMPT.get(record.resourceType)?.ccIdentityAttribute;
  if (attribute === undefined || attributes[attribute] === record.physicalId) return;
  throw new Error(
    `${logicalId} (${record.resourceType}) cannot move from Cloud Control to its SDK provider: ` +
      `the resource its recorded properties name does not carry the ${attribute} Cloud Control recorded. ` +
      `Pass --pin-cc-api ${logicalId} to keep it on Cloud Control.`
  );
}

export const CC_BROKEN_REASON = "Cloud Control's handler cannot manage this type correctly";

/**
 * Not interchangeable with ccRouteUnavailableReason: 'cc-broken' types still auto-route
 * schema-known SDK-unwired properties.
 */
export function ccBrokenReason(resourceType: string): string | undefined {
  return STICKY_CC_MIGRATION_EXEMPT.get(resourceType)?.mode === 'cc-broken'
    ? CC_BROKEN_REASON
    : undefined;
}

export interface ReturnToSdkInput {
  resourceType: string;
  desiredProperties?: Record<string, unknown> | undefined;
  previousProperties?: Record<string, unknown> | undefined;
  allowedUnsupportedProperties?: ReadonlySet<string> | undefined;
  forceCcApi?: boolean | undefined;
  exemptions?: ReadonlyMap<string, StickyExemptEntry> | undefined;
}

// The one flip predicate for routing and diff. Except for 'cc-broken' types, a missing desired or
// recorded bag (unknown, not empty) means no flip.
export function wouldReturnToSdkProvider(input: ReturnToSdkInput): boolean {
  const {
    resourceType,
    desiredProperties,
    previousProperties,
    allowedUnsupportedProperties = new Set<string>(),
    forceCcApi = false,
    exemptions = STICKY_CC_MIGRATION_EXEMPT,
  } = input;
  const exemption = exemptions.get(resourceType);
  if (exemption === undefined) return false;
  if (exemption.mode === 'cc-broken') return true;
  if (forceCcApi) return false;
  if (desiredProperties === undefined) return false;
  if (previousProperties === undefined) return false;
  // Cloud Control would write a change to REPLACE over what other stacks added; the SDK provider
  // refuses it, as CloudFormation does.
  const recorded = resourceType === DATA_LAKE_SETTINGS_TYPE ? previousProperties : undefined;
  return [desiredProperties, previousProperties].every(
    (bag) =>
      findActionableSdkUnwired(resourceType, bag, allowedUnsupportedProperties, recorded).length ===
      0
  );
}

export class ProviderRegistry {
  /** @internal */
  logger = getLogger().child('ProviderRegistry');
  /** @internal */
  providers = new Map<string, ResourceProvider>();
  /** @internal */
  cloudControlProvider: CloudControlProvider;
  /** @internal */
  customResourceProvider: CustomResourceProvider;
  /** @internal The state bucket the wait-condition providers sign and poll (#6694). */
  readonly waitConditionSignals = new WaitConditionSignalStore();
  private skipResourceTypes = new Set<string>();
  /** @internal */
  allowedUnsupportedTypes = new Set<string>();
  /** @internal */
  allowedUnsupportedProperties = new Set<string>();

  constructor() {
    this.cloudControlProvider = new CloudControlProvider();
    this.customResourceProvider = new CustomResourceProvider();
  }

  allowUnsupportedTypes(resourceTypes: Iterable<string>): void {
    for (const resourceType of resourceTypes) {
      this.allowedUnsupportedTypes.add(resourceType);
      this.logger.debug(`Allowing unsupported resource type via escape hatch: ${resourceType}`);
    }
  }

  allowUnsupportedProperties(entries: Iterable<string>): void {
    for (const entry of entries) {
      this.allowedUnsupportedProperties.add(entry);
      this.logger.debug(`Allowing unsupported property via escape hatch: ${entry}`);
    }
  }

  getAllowedUnsupportedProperties(): ReadonlySet<string> {
    return this.allowedUnsupportedProperties;
  }

  setCustomResourceResponseBucket(bucket: string): void {
    this.customResourceProvider.setResponseBucket(bucket);
    this.waitConditionSignals.setBucket(bucket);
    this.logger.debug(`Custom resource response bucket set to: ${bucket}`);
  }

  skipResourceType(resourceType: string): void {
    this.logger.debug(`Registering ${resourceType} to be skipped`);
    this.skipResourceTypes.add(resourceType);
  }

  register(resourceType: string, provider: ResourceProvider): void {
    this.logger.debug(`Registering provider for ${resourceType}`);
    this.providers.set(resourceType, provider);
  }

  unregister(resourceType: string): void {
    this.logger.debug(`Unregistering provider for ${resourceType}`);
    this.providers.delete(resourceType);
  }

  getProviderFor(input: GetProviderForInput): ProviderRoutingDecision {
    return getProviderFor.call(this, input);
  }

  /**
   * Refusal sites and the accepted-drop warn must all use this one predicate so they cannot
   * disagree.
   */
  ccRouteUnavailableReason(resourceType: string): string | undefined {
    if (hasNoCloudControlHandlers(resourceType)) {
      return closedCloudControlRouteReason(resourceType);
    }
    if (this.providers.get(resourceType)?.disableCcApiFallback === true) {
      return "the type's SDK provider opts out of the Cloud Control fallback (disableCcApiFallback)";
    }
    return undefined;
  }

  /** @internal */
  buildUnroutableSdkUnwiredMessage(
    resourceType: string,
    drops: ReadonlyArray<{ property: string; rationale: string }>,
    reason: string
  ): string {
    return buildUnroutableSdkUnwiredMessage.call(this, resourceType, drops, reason);
  }

  getProvider(resourceType: string): ResourceProvider {
    return this.getProviderFor({ resourceType }).provider;
  }

  shouldSkipResource(resourceType: string): boolean {
    return this.skipResourceTypes.has(resourceType);
  }

  hasProvider(resourceType: string): boolean {
    if (this.shouldSkipResource(resourceType)) {
      return true;
    }
    if (this.allowedUnsupportedTypes.has(resourceType)) {
      return true;
    }
    return (
      this.providers.has(resourceType) ||
      CloudControlProvider.isSupportedResourceType(resourceType) ||
      isCustomResource(resourceType)
    );
  }

  getCloudControlProvider(): CloudControlProvider {
    return this.cloudControlProvider;
  }

  getRegisteredTypes(): string[] {
    return Array.from(this.providers.keys());
  }

  getProviderType(resourceType: string): 'sdk' | 'cloud-control' | null {
    if (this.providers.has(resourceType)) {
      return 'sdk';
    }
    if (CloudControlProvider.isSupportedResourceType(resourceType)) {
      return 'cloud-control';
    }
    if (this.allowedUnsupportedTypes.has(resourceType)) {
      return 'cloud-control';
    }
    return null;
  }

  validateResourceTypes(resourceTypes: Set<string>): void {
    return validateResourceTypes.call(this, resourceTypes);
  }

  validateResourceProperties(
    resources: Iterable<{
      logicalId: string;
      resourceType: string;
      properties: Record<string, unknown> | undefined;
      provisionedBy?: 'sdk' | 'cc-api' | undefined;
      previousProperties?: Record<string, unknown> | undefined;
    }>,
    conditions?: Readonly<Record<string, boolean>>
  ): void {
    return validateResourceProperties.call(this, resources, conditions);
  }

  validateMutuallyExclusiveProperties(
    resources: Iterable<{
      logicalId: string;
      resourceType: string;
      properties: Record<string, unknown> | undefined;
    }>
  ): void {
    return validateMutuallyExclusiveProperties.call(this, resources);
  }

  validateNestedRequiredProperties(
    resources: Iterable<{
      logicalId: string;
      resourceType: string;
      properties: Record<string, unknown> | undefined;
    }>
  ): void {
    return validateNestedRequiredProperties.call(this, resources);
  }

  validateCustomResourceSecureReferences(
    resources: Iterable<{
      logicalId: string;
      resourceType: string;
      properties: Record<string, unknown> | undefined;
    }>
  ): void {
    return validateCustomResourceSecureReferences.call(this, resources);
  }

  reportSdkUnwiredDecisions(
    resources: Iterable<{
      logicalId: string;
      resourceType: string;
      properties: Record<string, unknown> | undefined;
      provisionedBy?: 'sdk' | 'cc-api' | undefined;
      previousProperties?: Record<string, unknown> | undefined;
    }>
  ): void {
    return reportSdkUnwiredDecisions.call(this, resources);
  }

  /** @internal */
  reportUnrecognizedProperties(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown> | undefined,
    route: {
      provisionedBy?: 'sdk' | 'cc-api' | undefined;
      autoRouted: boolean;
      previousProperties?: Record<string, unknown> | undefined;
    }
  ): void {
    return reportUnrecognizedProperties.call(this, logicalId, resourceType, properties, route);
  }

  findAutoRouteHits(
    resources: Iterable<{
      logicalId: string;
      resourceType: string;
      properties: Record<string, unknown> | undefined;
      previousProperties?: Record<string, unknown> | undefined;
    }>
  ): AutoRouteHit[] {
    return findAutoRouteHits.call(this, resources);
  }
}

export function isCustomResource(resourceType: string): boolean {
  return (
    resourceType.startsWith('Custom::') || resourceType === 'AWS::CloudFormation::CustomResource'
  );
}
