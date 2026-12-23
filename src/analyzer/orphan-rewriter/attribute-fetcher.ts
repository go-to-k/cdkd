import { isOwnershipKey } from '../../provisioning/providers/lakeformation-data-lake-settings/settings-merge.js';
import {
  cfnRefValueFromPhysicalId,
  isImpossibleEmptyStoredAttribute,
  lacksRecordedRefArn,
  lacksRecordedTableArn,
  refStateLookupFromResource,
} from '../../deployment/intrinsic-function-resolver.js';
import { SECRET_MASK } from '../../deployment/secret-redaction.js';
import {
  ANOMALY_DETECTOR_ID_ATTRIBUTES,
  ANOMALY_DETECTOR_TYPE,
} from '../../provisioning/anomaly-detector-id.js';
import { displayIdent, displaySafe } from '../../utils/display-safe.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import type { ResourceState } from '../../types/state.js';
import { getLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { injectiveKey } from '../../state/record-keys.js';
import { isReadableBag } from '../../types/state.js';
import type { OrphanRewriteOptions } from './types.js';
import { isRejectedGetAtt } from '../../deployment/intrinsic-resolver/getatt-refusals.js';
import { isUnexposedRecordedIdentity } from '../../deployment/unexposed-identity-attribute.js';
import { secretPhysicalIdSegment } from '../../provisioning/secret-physical-id.js';
import {
  UNREADABLE_ORPHAN_RECORD_REASON,
  isResolvableOrphanRecord,
  secretDerivedLiveAttribute,
  servableRecordedAttribute,
  unsplicableCachedAttribute,
} from './recorded-attributes.js';

const SECRET_DERIVED_REMEDY =
  'Remove the reference from the referring resource in the template (or pass the value in another ' +
  'way, such as a parameter) and deploy, then orphan again; --force leaves the reference in place.';

export class AttributeFetcher {
  private cache = new Map<string, unknown>();
  private logger = getLogger().child('OrphanRewriter');
  private orphans: Record<string, ResourceState>;
  private providerRegistry: ProviderRegistry;
  private options: OrphanRewriteOptions;

  constructor(
    orphans: Record<string, ResourceState>,
    providerRegistry: ProviderRegistry,
    options: OrphanRewriteOptions
  ) {
    this.orphans = orphans;
    this.providerRegistry = providerRegistry;
    this.options = options;
  }

  /**
   * A masked recovery key is refused even with --force: the physical id or the mask would be
   * written into siblings as a wrong value.
   */
  ref(orphanLogicalId: string): { ok: true; value: string } | { ok: false; reason: string } {
    if (!Object.hasOwn(this.orphans, orphanLogicalId)) {
      throw new Error(
        `Internal: Ref to '${orphanLogicalId}' has no orphan entry — should have been filtered out`
      );
    }
    const o = this.orphans[orphanLogicalId]!;
    if (!isResolvableOrphanRecord(o)) {
      return { ok: false, reason: UNREADABLE_ORPHAN_RECORD_REASON };
    }
    if (lacksRecordedTableArn(o)) {
      return {
        ok: false,
        reason:
          "state records no usable 'TableARN' for this S3 Tables table, the value CloudFormation's Ref " +
          'returns, and the physical id is NOT that value',
      };
    }
    const healedAttribute = lacksRecordedRefArn(o);
    if (healedAttribute !== undefined) {
      return {
        ok: false,
        reason:
          `state records no usable '${healedAttribute}' for this resource, the value CloudFormation's ` +
          'Ref returns, and the physical id is NOT that value',
      };
    }
    // A credential in a physical id is masked only by its own record, which orphan drops.
    if (secretPhysicalIdSegment(o.resourceType, o.physicalId) !== undefined) {
      return {
        ok: false,
        reason:
          `the Ref value of ${displayIdent(orphanLogicalId)} carries a credential, so cdkd does ` +
          `not write it into the referring resource's state. ${SECRET_DERIVED_REMEDY}`,
      };
    }
    let maskedKey: string | undefined;
    const value = cfnRefValueFromPhysicalId(
      o.resourceType,
      o.physicalId,
      refStateLookupFromResource(o, (key) => {
        maskedKey = key;
      })
    );
    if (maskedKey === undefined) {
      return { ok: true, value };
    }
    const safeType = displaySafe(o.resourceType, { asciiOnly: true });
    const reason =
      `the redaction mask: state records '${SECRET_MASK}' for '${maskedKey}', the key ` +
      `CloudFormation's Ref returns for ${safeType} — cdkd cannot recover it, and the ` +
      `physical id is NOT that value`;
    return { ok: false, reason };
  }

  async refValue(
    orphanLogicalId: string
  ): Promise<{ ok: true; value: string } | { ok: false; reason: string }> {
    const o = Object.hasOwn(this.orphans, orphanLogicalId)
      ? this.orphans[orphanLogicalId]
      : undefined;
    if (
      o === undefined ||
      !isResolvableOrphanRecord(o) ||
      o.resourceType !== ANOMALY_DETECTOR_TYPE
    ) {
      return this.ref(orphanLogicalId);
    }
    const result = await this.getAtt(orphanLogicalId, 'AnomalyDetectorId');
    if (!result.ok) return result;
    return typeof result.value === 'string'
      ? { ok: true, value: result.value }
      : { ok: false, reason: 'the AnomalyDetectorId read is not a string' };
  }

  async getAtt(
    orphanLogicalId: string,
    attribute: string
  ): Promise<{ ok: true; value: unknown; fromCache?: boolean } | { ok: false; reason: string }> {
    const cacheKey = injectiveKey(orphanLogicalId, attribute);
    if (this.cache.has(cacheKey)) {
      return { ok: true, value: this.cache.get(cacheKey) };
    }

    if (!Object.hasOwn(this.orphans, orphanLogicalId)) {
      return {
        ok: false,
        reason: `Internal: GetAtt to '${orphanLogicalId}' has no orphan entry`,
      };
    }
    const orphan = this.orphans[orphanLogicalId]!;
    if (!isResolvableOrphanRecord(orphan)) {
      return { ok: false, reason: UNREADABLE_ORPHAN_RECORD_REASON };
    }
    if (isRejectedGetAtt(orphan.resourceType, attribute)) {
      return {
        ok: false,
        reason:
          `CloudFormation does not support this attribute in Fn::GetAtt ` +
          `(${displaySafe(orphan.resourceType, { asciiOnly: true })}.${displaySafe(attribute, { asciiOnly: true })})` +
          `. Remove the reference. --force leaves it unresolved.`,
      };
    }
    if (isUnexposedRecordedIdentity(orphan.resourceType, attribute)) {
      return {
        ok: false,
        reason:
          `CloudFormation does not expose ${displaySafe(attribute, { asciiOnly: true })} as an ` +
          `attribute of ${displaySafe(orphan.resourceType, { asciiOnly: true })}; cdkd records it ` +
          `for its own identity checks only`,
      };
    }

    // Except for AnomalyDetector ids, use the recorded value only after a live read succeeds: a
    // whole-model record can hold credentials no name rule recognises.
    const recorded = servableRecordedAttribute(orphan, attribute);
    // No redaction pass runs here: refuse secret-derived answers before any provider or cache
    // read.
    const secretDerived = secretDerivedLiveAttribute(orphan, attribute);
    if (secretDerived !== undefined) {
      return {
        ok: false,
        reason:
          `the value of ${displayIdent(orphanLogicalId)}.${displayIdent(attribute)} is ` +
          `${secretDerived}, so cdkd does not write it into the referring resource's state. ` +
          SECRET_DERIVED_REMEDY,
      };
    }

    // An AnomalyDetector id is descriptor-keyed, so no takeover can reuse it, and a live read
    // cannot answer for metric-math detectors.
    if (
      orphan.resourceType === ANOMALY_DETECTOR_TYPE &&
      ANOMALY_DETECTOR_ID_ATTRIBUTES.includes(attribute) &&
      recorded.served
    ) {
      this.cache.set(cacheKey, recorded.value);
      return { ok: true, value: recorded.value };
    }

    let provider;
    try {
      provider = this.providerRegistry.getProviderFor({
        resourceType: orphan.resourceType,
        provisionedBy: orphan.provisionedBy,
      }).provider;
    } catch (err) {
      return {
        ok: false,
        reason: `no provider available for ${orphan.resourceType}: ${describeAwsFailure(err).detail}`,
      };
    }

    if (!provider.getAttribute) {
      return this.cacheFallback(
        orphanLogicalId,
        attribute,
        `provider for ${orphan.resourceType} does not implement getAttribute`
      );
    }

    try {
      const value = await provider.getAttribute(
        orphan.physicalId,
        orphan.resourceType,
        attribute,
        orphanLogicalId
      );
      if (value === undefined) {
        return this.cacheFallback(
          orphanLogicalId,
          attribute,
          `provider returned undefined for ${orphan.resourceType}.${attribute}`
        );
      }
      // Prefer the recorded value: after a name takeover the live answer describes the newcomer.
      const chosen = recorded.served ? recorded.value : value;
      this.cache.set(cacheKey, chosen);
      return { ok: true, value: chosen };
    } catch (err) {
      return this.cacheFallback(orphanLogicalId, attribute, describeAwsFailure(err).detail);
    }
  }

  private cacheFallback(
    orphanLogicalId: string,
    attribute: string,
    reason: string
  ): { ok: true; value: unknown; fromCache: true } | { ok: false; reason: string } {
    if (!this.options.force) {
      return { ok: false, reason };
    }
    const orphan = this.orphans[orphanLogicalId]!;
    const bag: unknown = orphan.attributes;
    if (bag !== undefined && !isReadableBag(bag)) {
      this.logger.warn(
        `--force: state.attributes of ${displayIdent(orphanLogicalId)} is ` +
          `not a readable map, so it is not consulted for ` +
          `${displayIdent(attribute)}; leaving the original intrinsic in place.`
      );
      return {
        ok: false,
        reason: `${reason}; the state.attributes cache is not a readable map`,
      };
    }
    // Own keys only: the attribute name is template text (`constructor`, `__proto__`).
    const stored =
      bag !== undefined &&
      !isOwnershipKey(orphan.resourceType, attribute) &&
      Object.hasOwn(bag as object, attribute)
        ? (bag as Record<string, unknown>)[attribute]
        : undefined;
    const cached = isImpossibleEmptyStoredAttribute(
      orphan.resourceType,
      attribute,
      stored,
      orphan.physicalId
    )
      ? undefined
      : stored;
    if (cached === undefined) {
      this.logger.warn(
        `--force: state.attributes also lacks '${orphanLogicalId}.${attribute}'; leaving the original intrinsic in place.`
      );
      return {
        ok: false,
        reason: `${reason}; state.attributes cache also has no value for '${attribute}'`,
      };
    }
    const refusal = unsplicableCachedAttribute(orphan.resourceType, attribute, cached);
    if (refusal !== undefined) {
      this.logger.warn(
        `--force: the cached value for ${displayIdent(orphanLogicalId)}.${displayIdent(attribute)} ` +
          `is ${refusal}, so it is not written into the referring resource; leaving the ` +
          `original intrinsic in place.`
      );
      return {
        ok: false,
        reason: `${reason}; the state.attributes cache holds ${refusal}, which --force does not splice`,
      };
    }
    this.logger.warn(
      `--force: live fetch failed for '${orphanLogicalId}.${attribute}' (${reason}); ` +
        `falling back to cached value from state.attributes.`
    );
    const cacheKey = injectiveKey(orphanLogicalId, attribute);
    this.cache.set(cacheKey, cached);
    return { ok: true, value: cached, fromCache: true };
  }
}
