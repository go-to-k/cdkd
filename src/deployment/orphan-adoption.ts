/**
 * Must run before the diff: SNS CreateTopic raises no already-exists error. A record is not proof
 * of ownership; re-verify it against AWS.
 */

import { displayPhysicalId } from '../provisioning/secret-physical-id.js';
import { alternateNamePropertiesFor } from '../provisioning/resource-name.js';
import type { CloudFormationTemplate, ResourceProvider } from '../types/resource.js';
import { isReadableBag, type ResourceState, type StackOrphanRecord } from '../types/state.js';
import {
  displayAwsMessage,
  displayIdent,
  displayStackName,
  displaySafe,
  safeMsg,
} from '../utils/display-safe.js';
import { cdkdRemedy } from '../utils/pasteable-command.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { carriesSecretMask } from './secret-redaction.js';
import {
  SURVIVOR_IDENTITY_ATTRIBUTES,
  isSameIdentityValue,
  isUsableIdentityValue,
} from './recorded-identity-attributes.js';
import { recordedIdentityId } from '../provisioning/recorded-identity.js';
import { stateOrphanRecordRemedy } from '../provisioning/state-orphan-remedy.js';
import { RESOURCE_NOT_FOUND } from '../types/resource.js';
import { physicalIdKey } from './replacement-name-holder/name-keys.js';
import { withGuardReadRetry } from './guard-read-retry.js';

export interface OrphanAdoptionOutcome {
  adopted: Record<string, ResourceState>;
  remaining: StackOrphanRecord[];
  refusals: string[];
  notices: string[];
  warnings: string[];
}

/** Each claimed id as recorded, and as `physicalIdKey` folds it for its type. */
export type SiblingClaimReader = () => Promise<ReadonlySet<string>>;

export function templateStillDeclares(
  template: CloudFormationTemplate,
  record: StackOrphanRecord,
  nameProperties: readonly string[]
): boolean {
  const declared = template.Resources?.[record.logicalId];
  if (!declared) return false;
  if (declared.Type !== record.state.resourceType) return false;
  const properties = (declared.Properties ?? {}) as Record<string, unknown>;
  return ![...nameProperties, ...alternateNamePropertiesFor(declared.Type)].some(
    (p) => properties[p] !== undefined && properties[p] !== null
  );
}

/**
 * Refuse a type only if create mints a new resource, update() refuses, AND the replacement deletes
 * the retained copy. SNS Topic does not qualify.
 */
const ADOPTION_REFUSED_TYPES: ReadonlySet<string> = new Set([
  'AWS::Lambda::LayerVersion',
  'AWS::ECS::TaskDefinition',
]);

/**
 * The AWS existence check must run for every record, declared or not, or a record that left the
 * template is never dropped.
 */
export async function planOrphanAdoption(params: {
  records: readonly StackOrphanRecord[];
  managedLogicalIds: ReadonlySet<string>;
  template: CloudFormationTemplate;
  stackName: string;
  region: string;
  /**
   * Pass provisionedBy: an SDK import() answers null for a Cloud Control physical id, which drops
   * the record of a live resource.
   */
  getProvider: (
    resourceType: string,
    provisionedBy: ResourceState['provisionedBy']
  ) => ResourceProvider;
  nameProperties: (resourceType: string) => readonly string[];
  readSiblingClaims: SiblingClaimReader;
  logger: { debug: (m: string) => void };
  newScheme?: boolean;
}): Promise<OrphanAdoptionOutcome> {
  const outcome: OrphanAdoptionOutcome = {
    adopted: {},
    remaining: [],
    refusals: [],
    notices: [],
    warnings: [],
  };
  if (params.records.length === 0) return outcome;
  if (params.newScheme === true) {
    for (const record of params.records) {
      if (params.managedLogicalIds.has(record.logicalId)) continue;
      outcome.remaining.push(record);
    }
    return outcome;
  }

  // Read lazily: a deploy with no orphan records must add no AWS calls.
  let siblingClaims: ReadonlySet<string> | undefined;
  const claims = async (): Promise<ReadonlySet<string>> =>
    (siblingClaims ??= await params.readSiblingClaims());

  for (const record of params.records) {
    const { logicalId, state } = record;
    // state.json is hand-editable: sanitize here, as cdkd diff also renders these. No length cap
    // on physical ids (displaySafe, not displayIdent).
    const shownId = displayIdent(logicalId);
    const shownType = displayIdent(state.resourceType);
    const shownPhysicalId = displaySafe(displayPhysicalId(state.resourceType, state.physicalId));

    if (params.managedLogicalIds.has(logicalId)) {
      params.logger.debug(
        `orphan ${shownId}: already present in state.resources — dropping the stale record`
      );
      continue;
    }

    // Keep getProvider inside the try: it can throw for an unroutable type, which must not fail
    // the whole deploy.
    let provider: ResourceProvider;
    try {
      provider = params.getProvider(state.resourceType, state.provisionedBy);
    } catch (error) {
      outcome.remaining.push(record);
      outcome.notices.push(
        `${shownId} (${shownType}) is still in AWS as ${shownPhysicalId} from an ` +
          `earlier rollback, but this build cannot route that type ` +
          `(${displayAwsMessage(describeAwsFailure(error).detail)}) — cdkd ` +
          `is not adopting it.`
      );
      continue;
    }

    if (!provider.import) {
      outcome.remaining.push(record);
      outcome.notices.push(
        `${shownId} (${shownType}) was left in AWS by an earlier rollback as ` +
          `${shownPhysicalId}, but its provider cannot verify it — cdkd is not adopting it.`
      );
      continue;
    }

    let found;
    try {
      const lookup = provider.import.bind(provider);
      found = await withGuardReadRetry(
        () =>
          lookup({
            logicalId,
            resourceType: state.resourceType,
            stackName: params.stackName,
            region: params.region,
            properties: state.properties,
            knownPhysicalId: state.physicalId,
          }),
        logicalId
      );
    } catch (error) {
      // A throw is NOT absence: dropping the record would lose the only trace of a live, billing
      // resource.
      outcome.notices.push(
        `${shownId} (${shownType}) is recorded as left in AWS as ${shownPhysicalId}, ` +
          `but cdkd could not confirm it exists ` +
          `(${displayAwsMessage(describeAwsFailure(error).detail)}) — ` +
          `keeping the record and not adopting it this run.`
      );
      outcome.remaining.push(record);
      continue;
    }
    if (found !== null && found.physicalId !== state.physicalId) {
      // Nothing enforces that import() honors knownPhysicalId; one that searches can vouch for a
      // different resource.
      outcome.remaining.push(record);
      outcome.notices.push(
        `${shownId} (${shownType}): cdkd asked about ${shownPhysicalId} and its ` +
          `provider answered for ${displaySafe(displayPhysicalId(state.resourceType, found.physicalId))} — not adopting.`
      );
      continue;
    }
    if (found === null) {
      params.logger.debug(
        `orphan ${shownId}: ${shownPhysicalId} no longer exists in AWS — dropping the record`
      );
      continue;
    }

    // Allow-list on purpose: an unknown type is refused. Keep below the existence check so refused
    // types' records can still be cleared.
    if (
      params.nameProperties(state.resourceType).length === 0 ||
      ADOPTION_REFUSED_TYPES.has(state.resourceType)
    ) {
      outcome.remaining.push(record);
      const why = ADOPTION_REFUSED_TYPES.has(state.resourceType)
        ? `a new deploy of it mints a new resource rather than colliding, and cdkd cannot ` +
          `update one in place — so adopting it would end in a replacement that destroys what ` +
          `DeletionPolicy: Retain preserved`
        : `cdkd does not derive that resource's physical name, so a new deploy mints a new ` +
          `resource instead of colliding`;
      outcome.notices.push(
        `${shownId} (${shownType}) is still in AWS as ${shownPhysicalId} from an ` +
          `earlier rollback. cdkd does not re-adopt this type: ${why}. Delete it yourself when ` +
          `you no longer need it.`
      );
      continue;
    }

    if (
      !templateStillDeclares(params.template, record, params.nameProperties(state.resourceType))
    ) {
      outcome.remaining.push(record);
      outcome.notices.push(
        `${shownId} (${shownType}) is still in AWS as ${shownPhysicalId} from an ` +
          `earlier rollback. This deploy does not create it under that name, so cdkd is ` +
          `leaving it alone.`
      );
      continue;
    }

    const claimed = await claims();
    if (
      claimed.has(state.physicalId) ||
      claimed.has(physicalIdKey(state.resourceType, state.physicalId))
    ) {
      outcome.refusals.push(
        `${shownId}: ${shownPhysicalId} is already recorded by another cdkd stack. ` +
          `cdkd will not adopt a resource another stack manages.`
      );
      outcome.remaining.push(record);
      continue;
    }

    const identity = await orphanIdentityVerdict(provider, state, found.attributes, params.region);
    if (identity.verdict === 'differs') {
      outcome.refusals.push(
        `${shownId}: the ${shownType} now holding ${shownPhysicalId} is not the one cdkd ` +
          `created (its ${identity.attribute} differs from the recorded one), so cdkd will not ` +
          `adopt it. If that resource belongs in this stack, adopt it with: ` +
          `${cdkdRemedy('cdkd import')}; otherwise free the name before deploying again.`
      );
      outcome.remaining.push(record);
      continue;
    }
    if (identity.verdict === 'unverified') {
      outcome.warnings.push(
        `${shownId} (${shownType}): cdkd could not read the ${identity.attribute} of ` +
          `${shownPhysicalId} to confirm it is the resource cdkd created, and adopts it by its ` +
          `name. If it is not, drop its record after this deploy with ` +
          `${stateOrphanRecordRemedy(undefined, logicalId)}.`
      );
    }

    // Drop a key masked at any depth, whole: Cloud Control import() masks leaves.
    // Object.create(null) keeps a __proto__ key from vanishing.
    const refreshed = Object.create(null) as Record<string, unknown>;
    for (const [key, value] of Object.entries(found.attributes ?? {})) {
      if (carriesSecretMask(value)) continue;
      refreshed[key] = value;
    }
    const mergedAttributes = Object.create(null) as Record<string, unknown>;
    for (const [key, value] of Object.entries(refreshed)) mergedAttributes[key] = value;
    // A recorded value always wins, even a mask: it may be a secret redaction, and replacing it
    // from a readback would write plaintext to state.
    for (const [key, value] of Object.entries(state.attributes ?? {})) {
      mergedAttributes[key] = value;
    }
    outcome.adopted[logicalId] = {
      ...state,
      ...(Object.keys(mergedAttributes).length > 0 || state.attributes
        ? { attributes: mergedAttributes }
        : {}),
    };
  }

  return outcome;
}

async function orphanIdentityVerdict(
  provider: ResourceProvider,
  state: ResourceState,
  importedAttributes: Record<string, unknown> | undefined,
  region: string
): Promise<
  { verdict: 'none' | 'match' } | { verdict: 'differs' | 'unverified'; attribute: string }
> {
  const recorded = recordedIdentityId(state.resourceType, {
    recordedAttributes: isReadableBag(state.attributes) ? state.attributes : undefined,
  });
  if (recorded === undefined) return { verdict: 'none' };
  let live: unknown =
    importedAttributes !== undefined && Object.hasOwn(importedAttributes, recorded.key)
      ? importedAttributes[recorded.key]
      : undefined;
  // No token of these equals the attribute, so only what the import read can be compared.
  if (
    !isUsableIdentityValue(live) &&
    !Object.hasOwn(SURVIVOR_IDENTITY_ATTRIBUTES, state.resourceType)
  ) {
    return { verdict: 'none' };
  }
  if (!isUsableIdentityValue(live) && typeof provider.resourceIdentity === 'function') {
    try {
      const read = provider.resourceIdentity.bind(provider);
      live = await withGuardReadRetry(
        () => read(state.physicalId, state.resourceType, { expectedRegion: region }),
        state.resourceType
      );
    } catch {
      live = undefined;
    }
  }
  if (live === RESOURCE_NOT_FOUND || !isUsableIdentityValue(live)) {
    return { verdict: 'unverified', attribute: recorded.key };
  }
  return isSameIdentityValue(recorded.value, live)
    ? { verdict: 'match' }
    : { verdict: 'differs', attribute: recorded.key };
}

const NAMED_UNREADABLE_SIBLING_ROWS = 5;

export interface SiblingStateReader {
  listStacks(): Promise<readonly { stackName: string; region?: string }[]>;
  getState(
    stackName: string,
    region: string,
    options?: { readOnly?: boolean }
  ): Promise<{ state: { resources: Record<string, { physicalId: string }> } } | null>;
}

export function makeSiblingClaimReader(params: {
  stateBackend: SiblingStateReader;
  selfStackName: string;
  selfRegion: string;
  logger: { debug: (message: string) => void };
}): SiblingClaimReader {
  const { stateBackend, selfStackName, selfRegion, logger } = params;
  return async (): Promise<ReadonlySet<string>> => {
    const claimed = new Set<string>();
    let refs;
    try {
      refs = await stateBackend.listStacks();
    } catch (error) {
      logger.debug(
        `orphan adoption: could not list sibling stacks — ` +
          `${displayAwsMessage(describeAwsFailure(error).detail)}`
      );
      return claimed;
    }
    for (const ref of refs) {
      if (ref.stackName === selfStackName && ref.region === selfRegion) continue;
      // Do not substitute a region: a region-less ref to this stack would make our own ids read as
      // another stack's claims.
      if (ref.region === undefined) continue;
      try {
        const sibling = await stateBackend.getState(ref.stackName, ref.region, { readOnly: true });
        if (!sibling) continue;
        // Sibling state is hand-editable. Claim every non-empty physicalId, even from a list bag
        // or typeless row; a lost claim permits a wrong adoption.
        const bag: unknown = sibling.state.resources;
        if (typeof bag !== 'object' || bag === null) {
          logger.debug(
            safeMsg`orphan adoption: skipping ${displayStackName(ref.stackName)} — its state record ` +
              `has no readable 'resources' map, so nothing it claims can be read`
          );
          continue;
        }
        const unreadable: string[] = [];
        for (const [logicalId, record] of Object.entries(bag as Record<string, unknown>)) {
          const physicalId = isReadableBag(record)
            ? (record as { physicalId?: unknown }).physicalId
            : undefined;
          if (typeof physicalId === 'string' && physicalId !== '') {
            claimed.add(physicalId);
            claimed.add(physicalIdKey(String((record as ResourceState).resourceType), physicalId));
          } else {
            unreadable.push(logicalId);
          }
        }
        if (unreadable.length > 0) {
          const named = unreadable
            .slice(0, NAMED_UNREADABLE_SIBLING_ROWS)
            .map((id) => displayIdent(id))
            .join(', ');
          const rest = unreadable.length - NAMED_UNREADABLE_SIBLING_ROWS;
          logger.debug(
            safeMsg`orphan adoption: ${displayStackName(ref.stackName)} holds ${unreadable.length} ` +
              safeMsg`resource record(s) with no readable physical id — ${named}` +
              safeMsg`${rest > 0 ? ` and ${rest} more` : ''} — skipped; the claim set is a lower ` +
              `bound without them`
          );
        }
      } catch (error) {
        logger.debug(
          `orphan adoption: skipping unreadable state for ${displayStackName(ref.stackName)} — ` +
            `${displayAwsMessage(describeAwsFailure(error).detail)}`
        );
      }
    }
    return claimed;
  };
}
