import { displayPhysicalId } from '../provisioning/secret-physical-id.js';
import type { ResourceState } from '../types/state.js';
import type { ResourceProvider } from '../types/resource.js';
import { hasAddressablePhysicalId } from '../state/malformed-resources-bag.js';
import { injectiveKey } from '../state/record-keys.js';
import { displaySafe, safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import { carriesSecretMask } from './secret-redaction.js';
import { CloudControlProvider } from '../provisioning/cloud-control-provider.js';
import {
  assertSdkReadMatchesCcId,
  sdkAddressedPhysicalId,
} from '../provisioning/provider-registry.js';
import {
  isHealExcludedType,
  normalizeHealedAttributes,
  type StaleAttributeHealer,
  type StaleAttributeHealOutcome,
} from './stale-attribute-heal.js';

export async function readRecordProperties(input: {
  provider: ResourceProvider;
  logicalId: string;
  resource: ResourceState;
}): Promise<Record<string, unknown> | undefined> {
  const { provider, logicalId, resource } = input;
  if (resource.provisionedBy === 'cc-api' || !provider.readCurrentState) return undefined;
  if (!hasAddressablePhysicalId(resource)) return undefined;
  try {
    const read = await provider.readCurrentState(
      resource.physicalId,
      logicalId,
      resource.resourceType,
      resource.properties
    );
    return typeof read === 'object' && read !== null ? read : undefined;
  } catch {
    return undefined;
  }
}

export async function readRecordAttributes(input: {
  provider: ResourceProvider;
  logicalId: string;
  resource: ResourceState;
  stackName: string;
  region: string;
}): Promise<StaleAttributeHealOutcome> {
  const { provider, logicalId, resource, stackName, region } = input;
  if (!provider.import) return { kind: 'not-attempted' };
  if (!hasAddressablePhysicalId(resource)) return { kind: 'not-attempted' };
  const flipped =
    resource.provisionedBy === 'cc-api' && !(provider instanceof CloudControlProvider);
  const physicalId = flipped
    ? await sdkAddressedPhysicalId(resource, logicalId, region)
    : resource.physicalId;
  const found = await provider.import({
    logicalId,
    resourceType: resource.resourceType,
    stackName,
    region,
    properties: resource.properties,
    knownPhysicalId: physicalId,
  });
  if (found === null) return { kind: 'not-found' };
  if (found.physicalId !== physicalId) {
    // not-in-class: the resolver renders this message at debug only, masked.
    throw new Error(
      `the provider answered for a different resource (${displayPhysicalId(resource.resourceType, found.physicalId)}) than the one asked about (${displayPhysicalId(resource.resourceType, physicalId)})`
    );
  }
  // Gate on the route, not an id change: a repository may be named like its own RepositoryId.
  if (flipped) {
    assertSdkReadMatchesCcId(resource, logicalId, found.attributes ?? {});
  }
  // Cloud Control reports at least the identifier, so an empty answer is no read of the resource.
  if (
    resource.provisionedBy === 'cc-api' &&
    !flipped &&
    Object.keys(found.attributes ?? {}).length === 0
  ) {
    throw new Error('Cloud Control returned no readable model of the resource');
  }
  // Drop masked values: served, the literal mask would be applied to AWS; recorded, it would block
  // later heals.
  const reported = Object.entries(normalizeHealedAttributes(found.attributes));
  const attributes = Object.fromEntries(reported.filter(([, value]) => !carriesSecretMask(value)));
  const withheldKeys = reported.filter(([, value]) => carriesSecretMask(value)).map(([key]) => key);
  const pendingKeys = Array.isArray(found.pendingAttributeKeys)
    ? found.pendingAttributeKeys.filter((key): key is string => typeof key === 'string')
    : [];
  return {
    kind: 'read',
    attributes,
    ...(withheldKeys.length > 0 && { withheldKeys }),
    ...(pendingKeys.length > 0 && { pendingKeys }),
  };
}

export function createReadOnlyAttributeHealerFactory(options: {
  getProvider: (resource: ResourceState, region: string) => ResourceProvider;
  inRegion: <T>(region: string, fn: () => Promise<T>) => Promise<T>;
}): (stackName: string, region: string) => StaleAttributeHealer {
  const logger = getLogger().child('ReadOnlyAttributeHealer');
  const memo = new Map<string, Promise<StaleAttributeHealOutcome>>();
  const readOnce = (
    stackName: string,
    region: string,
    logicalId: string,
    resource: ResourceState
  ): Promise<StaleAttributeHealOutcome> => {
    // A healer must never throw (state.json is unchecked); keep this synchronous so the memo stays
    // single-flight.
    let key: string;
    try {
      if (isHealExcludedType(resource.resourceType)) {
        return Promise.resolve({ kind: 'not-attempted' });
      }
      key = injectiveKey(stackName, region, logicalId, resource.physicalId);
    } catch (error) {
      return Promise.resolve({ kind: 'failed', error });
    }
    const inFlight = memo.get(key);
    if (inFlight) return inFlight;
    const heal = (async () =>
      options.inRegion(region, () =>
        readRecordAttributes({
          provider: options.getProvider(resource, region),
          logicalId,
          resource,
          stackName,
          region,
        })
      ))()
      .then((outcome) => {
        if (outcome.kind === 'read') {
          try {
            logger.debug(
              safeMsg`Re-read the attributes of ${displaySafe(logicalId)} (${displaySafe(resource.resourceType)}) from AWS for this preview — its state record lacked one a Fn::GetAtt asked for; nothing is written: ${Object.keys(outcome.attributes).length} attribute(s) read`
            );
          } catch {
            // Diagnostic only.
          }
        }
        return outcome;
      })
      .catch((error: unknown): StaleAttributeHealOutcome => ({ kind: 'failed', error }));
    memo.set(key, heal);
    return heal;
  };
  const propertyReads = new Map<string, Promise<Record<string, unknown> | undefined>>();
  const readPropertiesOnce = (
    stackName: string,
    region: string,
    logicalId: string,
    resource: ResourceState
  ): Promise<Record<string, unknown> | undefined> => {
    let key: string;
    try {
      key = injectiveKey(stackName, region, logicalId, resource.physicalId);
    } catch {
      return Promise.resolve(undefined);
    }
    const inFlight = propertyReads.get(key);
    if (inFlight) return inFlight;
    const read = (async () => {
      const properties = await options.inRegion(region, () =>
        readRecordProperties({
          provider: options.getProvider(resource, region),
          logicalId,
          resource,
        })
      );
      if (properties !== undefined) {
        logger.debug(
          safeMsg`Read the current properties of ${displaySafe(logicalId)} (${displaySafe(resource.resourceType)}) from AWS for this preview, for a Fn::GetAtt of a writable property its state record holds no value for; nothing is written`
        );
      }
      return properties;
    })().catch(() => undefined);
    propertyReads.set(key, read);
    return read;
  };
  return (stackName, region) =>
    Object.assign(
      (logicalId: string, resource: ResourceState) =>
        readOnce(stackName, region, logicalId, resource),
      {
        readOnly: true as const,
        readProperties: (logicalId: string, resource: ResourceState) =>
          readPropertiesOnce(stackName, region, logicalId, resource),
      }
    );
}
