import { isLegacyAnomalyDetectorIdAttribute } from '../../provisioning/anomaly-detector-id.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import { isDeepStrictEqual } from 'node:util';
import { injectiveKey } from '../../state/record-keys.js';
import type { Logger } from '../../types/config.js';
import type { ResourceState } from '../../types/state.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { isStalePlaceholderArnAttribute } from '../intrinsic-function-resolver.js';
import { isMaskedOwnIdCopy } from '../intrinsic-resolver/getatt-heal.js';
import {
  staleShapeAbsenceIsStale,
  staleShapeAttributeNames,
  staleShapeFingerprint,
  staleShapeInputs,
  staleShapeReplaceableKeys,
} from '../intrinsic-resolver/getatt-stale-shape.js';
import {
  holdsMovedPort,
  memberPortAttributes,
  memberPortMayBeOld,
  withMovedPort,
} from '../../provisioning/db-cluster-member-port.js';
import { readRecordAttributes, readRecordProperties } from '../read-only-attribute-healer.js';
import { type StateNamingSecrets, secretNamePrintingBags } from '../secret-name-needles.js';
import {
  type RecordedSecretValues,
  hasMaskableValues,
  redactForState,
} from '../secret-redaction.js';
import { valueMentionsDynamicReference } from '../secret-redaction/recorded-secrecy.js';
import { withPrintingSecrets } from '../resource-secrets-scope.js';
import {
  type StaleAttributeHealOutcome,
  isHealExcludedType,
  mergeHealedAttributes,
} from '../stale-attribute-heal.js';

export interface AttributeHealerDeps {
  providerRegistry: ProviderRegistry;
  stackRegion: string;
  logger: Pick<Logger, 'debug'>;
  baseline: Readonly<Record<string, ResourceState>>;
  resolvedSecretsOf: (logicalId: string) => RecordedSecretValues | undefined;
  /** Marks the `NoEcho` attributes a read returned, as a write of the resource would have. */
  registerNoEchoRead?: (
    logicalId: string,
    resource: ResourceState,
    attributes: Record<string, unknown>,
    stackName: string
  ) => void;
  namingSecrets: () => StateNamingSecrets;
  pinnedToCcApi?: (stackName: string, logicalId: string) => boolean;
}

export class AttributeHealer {
  /**
   * Holds the promise for single-flight; entries are never deleted, so one read per record per
   * deploy.
   */
  private readonly heals = new Map<
    string,
    {
      readonly source: ResourceState['attributes'];
      readonly outcome: Promise<StaleAttributeHealOutcome>;
    }
  >();

  /**
   * Merged at `redactStateForPersist`, which every save passes, so heals survive any saving path
   * and are redacted.
   */
  private readonly healed = new Map<
    string,
    {
      physicalId: string;
      resourceType: string;
      source: ResourceState['attributes'];
      attributes: Record<string, unknown>;
      withheldKeys?: readonly string[];
      pendingKeys?: readonly string[];
    }
  >();

  private readonly readyReads = new Map<string, Promise<StaleAttributeHealOutcome>>();
  private readonly propertyReads = new Map<
    string,
    { readonly attributes: unknown; readonly read: Promise<Record<string, unknown> | undefined> }
  >();

  private readonly readyRead = new Map<
    string,
    {
      physicalId: string;
      resourceType: string;
      source: ResourceState['attributes'];
      attributes: Record<string, unknown>;
    }
  >();

  private readonly deps: AttributeHealerDeps;

  constructor(deps: AttributeHealerDeps) {
    this.deps = deps;
  }

  get baseline(): Readonly<Record<string, ResourceState>> {
    return this.deps.baseline;
  }

  heal(
    logicalId: string,
    resource: ResourceState,
    stackName: string
  ): Promise<StaleAttributeHealOutcome> {
    if (!this.isEligible(logicalId, resource)) {
      return Promise.resolve({ kind: 'not-attempted' });
    }
    // Encoded so a NUL or separator in an id cannot make two records share a memo key.
    const key = injectiveKey(logicalId, resource.physicalId);
    const inFlight = this.heals.get(key);
    // A record this deploy wrote again is not the one an earlier heal answered for.
    if (inFlight !== undefined && inFlight.source === resource.attributes) {
      return this.withNoEchoMarked(logicalId, resource, stackName, inFlight.outcome);
    }
    const heal = this.read(logicalId, resource, stackName).catch(
      (error: unknown): StaleAttributeHealOutcome => ({ kind: 'failed', error })
    );
    this.heals.set(key, { source: resource.attributes, outcome: heal });
    return this.withNoEchoMarked(logicalId, resource, stackName, heal);
  }

  /**
   * On every call, not once per read: the diff reads before the resource's own secrets are
   * resolved, and the same answer is served again after.
   */
  private async withNoEchoMarked(
    logicalId: string,
    resource: ResourceState,
    stackName: string,
    heal: Promise<StaleAttributeHealOutcome>
  ): Promise<StaleAttributeHealOutcome> {
    const outcome = await heal;
    if (outcome.kind === 'read') {
      this.deps.registerNoEchoRead?.(logicalId, resource, outcome.attributes, stackName);
    }
    return outcome;
  }

  /**
   * Compares `attributes` by reference: a metadata-only update re-spreads the record but keeps
   * that object. A port its cluster moved replaces it with no write of the resource.
   */
  isLoaded(logicalId: string, resource: ResourceState): boolean {
    const { baseline } = this.deps;
    const loaded = Object.hasOwn(baseline, logicalId) ? baseline[logicalId] : undefined;
    return (
      loaded !== undefined &&
      loaded.physicalId === resource.physicalId &&
      (loaded.attributes === resource.attributes || holdsMovedPort(resource))
    );
  }

  /**
   * A Cloud Control write records its attributes from a read of its own, which can fail, so a
   * record this deploy wrote may lack them too.
   */
  isEligible(logicalId: string, resource: ResourceState): boolean {
    return (
      !isHealExcludedType(resource.resourceType) &&
      (resource.provisionedBy === 'cc-api' || this.isLoaded(logicalId, resource))
    );
  }

  readAfterReadiness(
    logicalId: string,
    resource: ResourceState,
    stackName: string
  ): Promise<StaleAttributeHealOutcome> {
    if (isHealExcludedType(resource.resourceType)) {
      return Promise.resolve({ kind: 'not-attempted' });
    }
    const key = injectiveKey(logicalId, resource.physicalId);
    const inFlight = this.readyReads.get(key);
    if (inFlight) return inFlight;
    const read = this.readOutcome(logicalId, resource, stackName)
      .then((outcome) => {
        if (outcome.kind === 'read' && Object.keys(outcome.attributes).length > 0) {
          this.readyRead.set(logicalId, {
            physicalId: resource.physicalId,
            resourceType: resource.resourceType,
            source: resource.attributes,
            attributes: withoutPendingKeys(outcome.attributes, outcome.pendingKeys),
          });
        }
        return outcome;
      })
      .catch((error: unknown): StaleAttributeHealOutcome => ({ kind: 'failed', error }));
    this.readyReads.set(key, read);
    return read;
  }

  readProperties(
    logicalId: string,
    resource: ResourceState,
    stackName: string
  ): Promise<Record<string, unknown> | undefined> {
    if (isHealExcludedType(resource.resourceType)) return Promise.resolve(undefined);
    const key = injectiveKey(logicalId, resource.physicalId);
    const inFlight = this.propertyReads.get(key);
    if (inFlight !== undefined && inFlight.attributes === resource.attributes) return inFlight.read;
    const read = (async () => {
      const { provider } = this.deps.providerRegistry.getProviderFor({
        resourceType: resource.resourceType,
        properties: resource.properties,
        provisionedBy: resource.provisionedBy,
        previousProperties: resource.properties,
        ...(this.deps.pinnedToCcApi?.(stackName, logicalId) === true && { forceCcApi: true }),
      });
      const properties = await withPrintingSecrets(
        healPrintingBag(this.deps.baseline, logicalId, resource, this.deps.namingSecrets()),
        () => readRecordProperties({ provider, logicalId, resource })
      );
      if (properties !== undefined) {
        this.deps.logger.debug(
          safeMsg`Read the current properties of ${displaySafe(logicalId)} (${displaySafe(resource.resourceType)}) from AWS for a Fn::GetAtt of a writable property its state record holds no value for`
        );
      }
      return properties;
    })().catch(() => undefined);
    this.propertyReads.set(key, { attributes: resource.attributes, read });
    return read;
  }

  async read(
    logicalId: string,
    resource: ResourceState,
    stackName: string
  ): Promise<StaleAttributeHealOutcome> {
    const outcome = await this.readOutcome(logicalId, resource, stackName);
    if (outcome.kind !== 'read') return outcome;
    const { attributes, withheldKeys, pendingKeys } = outcome;
    if (Object.keys(attributes).length > 0) {
      this.healed.set(logicalId, {
        physicalId: resource.physicalId,
        resourceType: resource.resourceType,
        source: resource.attributes,
        attributes: withoutPendingKeys(attributes, pendingKeys),
        ...(withheldKeys !== undefined && { withheldKeys }),
        ...(pendingKeys !== undefined && { pendingKeys }),
      });
    }
    return outcome;
  }

  /**
   * A resource this deploy did not resolve has no secrets to redact by, so an attribute echoing a
   * property recorded as a `{{resolve:...}}` reference would be saved in the clear.
   */
  private withoutUnredactableEchoes(
    logicalId: string,
    record: ResourceState,
    attributes: Record<string, unknown>
  ): Record<string, unknown> {
    if (this.deps.resolvedSecretsOf(logicalId) !== undefined) return attributes;
    const properties = record.properties ?? {};
    return Object.fromEntries(
      Object.entries(attributes).filter(([key]) => {
        const property = key.split('.')[0]!;
        return !(
          Object.hasOwn(properties, property) && valueMentionsDynamicReference(properties[property])
        );
      })
    );
  }

  private async readOutcome(
    logicalId: string,
    resource: ResourceState,
    stackName: string
  ): Promise<StaleAttributeHealOutcome> {
    const { provider } = this.deps.providerRegistry.getProviderFor({
      resourceType: resource.resourceType,
      properties: resource.properties,
      provisionedBy: resource.provisionedBy,
      previousProperties: resource.properties,
      ...(this.deps.pinnedToCcApi?.(stackName, logicalId) === true && { forceCcApi: true }),
    });
    const outcome = await withPrintingSecrets(
      healPrintingBag(this.deps.baseline, logicalId, resource, this.deps.namingSecrets()),
      () =>
        readRecordAttributes({
          provider,
          logicalId,
          resource,
          stackName,
          region: this.deps.stackRegion,
        })
    );
    if (outcome.kind !== 'read') return outcome;
    this.deps.logger.debug(
      safeMsg`Re-read the attributes of ${displaySafe(logicalId)} (${displaySafe(resource.resourceType)}) from AWS — its state record lacked (or held a stale copy of) one a Fn::GetAtt asked for: ${Object.keys(outcome.attributes).length} attribute(s) read`
    );
    return { ...outcome, attributes: withMovedPort(resource, outcome.attributes) };
  }

  /** Merge only, never replace: keys the record holds are kept unless known stale or placeholder. */
  withHealedAttributes(logicalId: string, record: ResourceState): ResourceState {
    const ready = this.readyRead.get(logicalId);
    if (
      ready !== undefined &&
      ready.physicalId === record.physicalId &&
      ready.resourceType === record.resourceType &&
      ready.source === record.attributes
    ) {
      const merged = mergeHealedAttributes(record.attributes, ready.attributes, () => false);
      return merged === record.attributes || merged === undefined
        ? record
        : { ...record, attributes: merged };
    }
    const healed = this.healed.get(logicalId);
    if (
      healed === undefined ||
      healed.physicalId !== record.physicalId ||
      healed.resourceType !== record.resourceType ||
      healed.source !== record.attributes ||
      !this.isEligible(logicalId, record)
    ) {
      return record;
    }
    const staleKeys = staleShapeReplaceableKeys(record);
    const portKeys = new Set(
      !holdsMovedPort(record) && memberPortMayBeOld(record, this.deps.baseline)
        ? memberPortAttributes(record.resourceType)
        : []
    );
    const pending = new Set(healed.pendingKeys ?? []);
    const merged = mergeHealedAttributes(
      record.attributes,
      this.withoutUnredactableEchoes(logicalId, record, healed.attributes),
      (key, value, healedValue) =>
        isStalePlaceholderArnAttribute(record.resourceType, key, value) ||
        isLegacyAnomalyDetectorIdAttribute(record.resourceType, key, value, record.physicalId) ||
        isMaskedOwnIdCopy(
          record,
          key,
          value,
          healedValue,
          this.deps.resolvedSecretsOf(logicalId)
        ) ||
        staleKeys.has(key) ||
        (portKeys.has(key) && !isDeepStrictEqual(value, healedValue))
    );
    const attributes = withoutUnreportedStaleKeys(
      merged,
      new Set(
        [...staleKeys].filter((key) => !pending.has(key) && staleShapeAbsenceIsStale(record, key))
      ),
      healed
    );
    const next =
      attributes === record.attributes || attributes === undefined
        ? record
        : { ...record, attributes };
    const settled = ![...staleKeys].some((key) => pending.has(key));
    return staleKeys.size === 0 || !settled
      ? next
      : stampStaleShape(next, this.deps.resolvedSecretsOf(logicalId));
  }

  hasUnpersistedHeals(resources: Readonly<Record<string, ResourceState>>): boolean {
    for (const logicalId of new Set([...this.healed.keys(), ...this.readyRead.keys()])) {
      const record = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
      if (record !== undefined && this.withHealedAttributes(logicalId, record) !== record) {
        return true;
      }
    }
    return false;
  }
}

function withoutPendingKeys(
  attributes: Readonly<Record<string, unknown>>,
  pendingKeys: readonly string[] | undefined
): Record<string, unknown> {
  if (pendingKeys === undefined || pendingKeys.length === 0) {
    return attributes as Record<string, unknown>;
  }
  const pending = new Set(pendingKeys);
  return Object.fromEntries(Object.entries(attributes).filter(([key]) => !pending.has(key)));
}

function withoutUnreportedStaleKeys(
  attributes: Record<string, unknown> | undefined,
  dropKeys: ReadonlySet<string>,
  healed: { attributes: Readonly<Record<string, unknown>>; withheldKeys?: readonly string[] }
): Record<string, unknown> | undefined {
  if (attributes === undefined) return attributes;
  const withheld = healed.withheldKeys ?? [];
  const drop = [...dropKeys].filter(
    (key) =>
      !Object.hasOwn(healed.attributes, key) &&
      !withheld.some((w) => w === key || key.startsWith(`${w}.`)) &&
      Object.hasOwn(attributes, key)
  );
  if (drop.length === 0) return attributes;
  const next = { ...attributes };
  for (const key of drop) delete next[key];
  return next;
}

function stampStaleShape(
  record: ResourceState,
  secrets: RecordedSecretValues | undefined
): ResourceState {
  if (staleShapeAttributeNames(record).size === 0) return record;
  const stamp = staleShapeFingerprint(record);
  if (stamp === undefined || record.attributesReadAfterApply === stamp) return record;
  const inputs = staleShapeInputs(record);
  if (
    hasMaskableValues(secrets) &&
    !isDeepStrictEqual(
      redactForState(inputs, { provenance: 'value-scan', secrets: secrets! }),
      inputs
    )
  ) {
    return record;
  }
  return { ...record, attributesReadAfterApply: stamp };
}

/**
 * Caching by record identity is sound only while loaded records are replaced, never mutated in
 * place.
 */
const healJudges = new WeakMap<
  Readonly<Record<string, ResourceState>>,
  { namingSecrets: StateNamingSecrets; judge: (logicalId: string) => RecordedSecretValues }
>();

function healPrintingBag(
  baseline: Readonly<Record<string, ResourceState>>,
  logicalId: string,
  resource: ResourceState,
  namingSecrets: StateNamingSecrets
): RecordedSecretValues {
  if (!Object.hasOwn(baseline, logicalId) || baseline[logicalId] !== resource) {
    return secretNamePrintingBags({ ...baseline, [logicalId]: resource }, namingSecrets)(logicalId);
  }
  let hit = healJudges.get(baseline);
  if (hit === undefined || hit.namingSecrets !== namingSecrets) {
    hit = { namingSecrets, judge: secretNamePrintingBags(baseline, namingSecrets) };
    healJudges.set(baseline, hit);
  }
  return hit.judge(logicalId);
}
