/**
 * A property the last deploy removed while its read still showed a value: the baseline holds
 * either what the removal leaves (an AWS default) or the removed value, and nothing tells which.
 * A revert sends the removal again, which is right for both, never the baseline.
 */
import { undeclaredGrantDriftKeys } from '../../../analyzer/drift-undeclared-grants.js';
import { SIBLING_WRITE_PAIRS } from '../../../provisioning/sibling-owned-members/pairs.js';
import { REDACTED_SIBLING_SPECS } from '../../../provisioning/sibling-owned-members/redacted-siblings.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../provisioning/create-only-snapshot.generated.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  declaresCcProperty,
  keepsRemovedValue,
} from '../../../provisioning/cc-top-level-removals.js';
import { cachedCreateOnlyPropertyPaths } from '../../../provisioning/create-only-properties.js';
import {
  namedMember,
  scalarTypeTreeFor,
  type ScalarTypeTree,
} from '../../../provisioning/schema-scalar-coerce.js';
import { measuredUnsetRevertVerdict } from '../../../provisioning/unset-revert-verdicts.js';
import {
  prepareRemovalForUpdate,
  type RemovalPreparation,
} from '../../../provisioning/update-removal.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { hasOwnKey, ownValue } from '../../../utils/own-keys.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { DriftedOutcome } from './outcome.js';
import { holdsMaskedPath, removalShownDriftKeys } from './revert-deploy-sent.js';
import { isTagListKey } from './revert-merge.js';

const resentByOutcome = new WeakMap<DriftedOutcome, readonly string[]>();

/** The drifted keys whose revert sends the last deploy's removal again. */
export function resentRemovalsOf(outcome: DriftedOutcome): readonly string[] {
  return resentByOutcome.get(outcome) ?? [];
}

/** A nested member counts too: a removal takes the whole key. */
function writtenBySibling(resourceType: string, key: string): boolean {
  const names = (written: string): boolean =>
    written.split('/').some((part) => part.trim().split(/[.[]/, 1)[0] === key);
  return (
    SIBLING_WRITE_PAIRS.some(
      (pair) => pair.verdict !== 'none' && pair.parent === resourceType && names(pair.key)
    ) || REDACTED_SIBLING_SPECS.some((spec) => spec.parent === resourceType && names(spec.key))
  );
}

/** A refused removal measured to reset once the template declares this sibling. */
const RESETS_BESIDE: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  ['AWS::DynamoDB::Table', new Map([['BillingMode', 'ProvisionedThroughput']])],
]);

/**
 * CloudFormation resets the property when a template drops it, measured. A property it keeps stays
 * after the deploy's removal, while a provider clears it on a revert.
 */
function measuredToReset(record: ResourceState, key: string): boolean {
  const row = CC_TOP_LEVEL_REMOVALS.get(record.resourceType)?.[key];
  if (row?.verdict === 'reset') return !keepsRemovedValue(row) && row.onlyWhileValue === undefined;
  const sibling = RESETS_BESIDE.get(record.resourceType)?.get(key);
  return sibling !== undefined && declaresCcProperty(ownValue(record.properties ?? {}, sibling));
}

/**
 * Scalars and objects whose members the schema names. The members of a list, a map or a policy
 * document can be another writer's, and an update would take them away too.
 */
function hasFixedShape(value: unknown, node: ScalarTypeTree | string | undefined): boolean {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value !== 'object') {
    // `{{` opens a dynamic reference, which JSON text cannot start with.
    const document = typeof value === 'string' && /^\s*(?:\[|\{(?!\{))/.test(value);
    return typeof node === 'string' && !document;
  }
  return Object.entries(value).every(
    ([member, held]) =>
      typeof node === 'object' && hasFixedShape(held, namedMember(node, member) ?? undefined)
  );
}

function onlyKeys(bag: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(
    keys.filter((key) => hasOwnKey(bag, key)).map((key) => [key, ownValue(bag, key)])
  );
}

/**
 * Leaves out a key whose removal could replace the resource, clear what the deploy's removal kept,
 * or take away members that another resource or a user wrote.
 */
export async function noteResentRemovals(
  record: ResourceState,
  outcome: DriftedOutcome,
  route: { provider: ResourceProvider; provisionedBy: string }
): Promise<readonly string[]> {
  if (record.provisionedBy === 'cc-api' || route.provisionedBy === 'cc-api') return [];
  if (record.observedProperties === undefined) return [];
  const shown = removalShownDriftKeys(record, outcome);
  if (shown.length === 0) return [];
  const type = record.resourceType;
  const known = await cachedCreateOnlyPropertyPaths(type);
  if (known === undefined) return [];
  // The lookup answers "none" for a type without a registry schema; the snapshot names its keys.
  const createOnly = [...known, ...(CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? [])];
  const shapes = await scalarTypeTreeFor(type);
  const grants = undeclaredGrantDriftKeys(type, record.properties);
  const { unhandled } = prepareRemovalForUpdate(
    route.provider,
    type,
    {},
    onlyKeys(outcome.awsProperties, shown)
  );
  const keys = shown.filter(
    (key) =>
      measuredToReset(record, key) &&
      hasFixedShape(
        ownValue(record.observedProperties ?? {}, key),
        shapes && namedMember(shapes, key)
      ) &&
      !createOnly.some((path) => path[0] === key) &&
      !grants.includes(key) &&
      !writtenBySibling(type, key) &&
      !isTagListKey(key) &&
      !unhandled.includes(key) &&
      !holdsMaskedPath(record, outcome, key) &&
      measuredUnsetRevertVerdict('sdk', type, key)?.verdict !== 'irreversible'
  );
  if (keys.length > 0) resentByOutcome.set(outcome, keys);
  return keys;
}

/** The deploy's own preparation, for the resent keys alone. */
export function resentRemovalUpdate(
  provider: ResourceProvider,
  resourceType: string,
  desired: Record<string, unknown>,
  live: Record<string, unknown>,
  keys: readonly string[]
): RemovalPreparation {
  return prepareRemovalForUpdate(provider, resourceType, desired, onlyKeys(live, keys));
}

export function resentRemovalPlanLine(keys: readonly string[]): string {
  const one = keys.length === 1;
  return (
    `    + removes ${keys.join(', ')} again, as the last deploy did, instead of sending the ` +
    `recorded ${one ? 'value' : 'values'}`
  );
}

export function resentRemovalLeftReason(keys: readonly string[]): string {
  return (
    `the last deploy removed ${keys.join(', ')} and the revert sent that removal again, but AWS ` +
    `holds another value than the one cdkd recorded right after that deploy. Either AWS applied ` +
    `the deploy after that read, or the update does not reset ${keys.length === 1 ? 'it' : 'them'}. ` +
    `${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))} records what AWS holds; to set another ` +
    `value, declare it in the template and deploy (go-to-k/cdkd#9781).`
  );
}
