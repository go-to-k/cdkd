import { isDeepStrictEqual } from 'node:util';
import type { SchemaAttributeType } from '@aws-sdk/client-cognito-identity-provider';
import { isPlainTemplateDiffRow } from '../analyzer/replacement-certainty.js';
import { desiredBag } from '../provisioning/cc-update-refused-members.js';
import {
  recordedProtectionEvidence,
  recordedProtectionNote,
} from '../provisioning/recorded-protection.js';
import { isStatefulRecreateTargetForReplace } from '../provisioning/stateful-types.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../types/state.js';
import { displayIdent, safeMsg } from '../utils/display-safe.js';
import { deployReplaceCommand } from '../utils/pasteable-command.js';

export const IN_PLACE_UPDATE_REFUSED = 'IN_PLACE_UPDATE_REFUSED';

type Bag = Record<string, unknown>;

interface Refusal {
  /** What the message names. */
  readonly member: string;
  /**
   * `--replace` does not lift the refusal: the provider never replaces for it, or (`invalid`) no
   * create accepts the desired value either.
   */
  readonly neverReplaced?: 'provider' | 'invalid';
}

interface RefusedUpdate {
  readonly property: string;
  /** Only the desired values that decide, when the recorded property does not. */
  readonly reads?: (desired: Bag) => readonly unknown[];
  /**
   * Must refuse only when the provider's `update()` is certain to. Load a provider module lazily:
   * a deploy without such a change must not pay for it.
   */
  readonly judge: (
    desired: Bag,
    recorded: Bag,
    physicalId: string
  ) => Refusal | undefined | Promise<Refusal | undefined>;
  /** CloudFormation was measured failing the same change. */
  readonly cloudFormationFails?: true;
  /** The physical name is unique, so a retained old resource blocks a same-name replacement. */
  readonly nameHeld?: true;
}

const asBag = (value: unknown): Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Bag) : {};

/** Key order and scalar spelling (`"80"` / `80`) differ between plan and update; never refuse on them. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, member]) => [key, canonical(member)])
    );
  }
  return value === undefined || value === null ? undefined : String(value);
}

const same = (a: unknown, b: unknown): boolean => isDeepStrictEqual(canonical(a), canonical(b));

const asciiLower = (value: string): string => value.replace(/[A-Z]/g, (c) => c.toLowerCase());

const cognitoCreateTimeOnly = (property: string): RefusedUpdate => ({
  property,
  judge: async (desired, recorded) => {
    const { createTimeOnlyChanges } = await import('../provisioning/providers/cognito/shared.js');
    const part = (bag: Bag): Bag => ({ [property]: canonical(bag[property]) });
    return createTimeOnlyChanges(part(desired), part(recorded)).length > 0
      ? { member: property }
      : undefined;
  },
});

/**
 * Updates the provider refuses from the recorded and desired properties alone, before any call. The
 * diff plans them in place, so without this they fail mid-deploy.
 */
export const REFUSED_IN_PLACE_UPDATES: ReadonlyMap<string, readonly RefusedUpdate[]> = new Map<
  string,
  readonly RefusedUpdate[]
>([
  [
    'AWS::DynamoDB::GlobalTable',
    [
      {
        property: 'KeySchema',
        judge: (desired, recorded) =>
          same(desired['KeySchema'], recorded['KeySchema'])
            ? undefined
            : {
                member: 'KeySchema',
                ...(desired['KeySchema'] == null && { neverReplaced: 'invalid' as const }),
              },
        cloudFormationFails: true,
        nameHeld: true,
      },
      {
        property: 'LocalSecondaryIndexes',
        judge: (desired, recorded) =>
          same(desired['LocalSecondaryIndexes'] ?? [], recorded['LocalSecondaryIndexes'] ?? [])
            ? undefined
            : { member: 'LocalSecondaryIndexes' },
        nameHeld: true,
      },
    ],
  ],
  [
    'AWS::Cognito::UserPool',
    [
      cognitoCreateTimeOnly('UsernameAttributes'),
      cognitoCreateTimeOnly('AliasAttributes'),
      cognitoCreateTimeOnly('UsernameConfiguration'),
      {
        property: 'Schema',
        judge: async (desired, recorded) => {
          const lists = [desired['Schema'] ?? [], recorded['Schema'] ?? []].map(canonical);
          const named = (list: unknown): list is SchemaAttributeType[] =>
            Array.isArray(list) && list.every((entry) => typeof asBag(entry)['Name'] === 'string');
          const [next, previous] = lists;
          // A malformed Schema keeps the provider's own message.
          if (!named(next) || !named(previous)) return undefined;
          const { planSchemaCustomAttributes } =
            await import('../provisioning/providers/cognito/update.js');
          const { immutableChanges } = planSchemaCustomAttributes(
            '',
            '',
            'AWS::Cognito::UserPool',
            next,
            previous
          );
          // Never name the attributes: a name can come from a NoEcho parameter.
          return immutableChanges.length > 0
            ? { member: 'Schema (other than adding a custom attribute)' }
            : undefined;
        },
      },
    ],
  ],
  [
    'AWS::AppSync::GraphQLSchema',
    [
      {
        property: 'ApiId',
        judge: ({ ApiId: next }, { ApiId: previous }) =>
          typeof next === 'string' && typeof previous === 'string' && next !== previous
            ? { member: 'ApiId' }
            : undefined,
        cloudFormationFails: true,
      },
    ],
  ],
  [
    'AWS::Glue::Database',
    [
      {
        property: 'CatalogId',
        // A move from or to the default catalog needs the account id, so the provider decides it.
        judge: async (desired, recorded) => {
          const { catalogIdForApi } = await import('../provisioning/providers/glue/ids-catalog.js');
          const next = catalogIdForApi(desired['CatalogId']);
          const previous = catalogIdForApi(recorded['CatalogId']);
          return next !== undefined && previous !== undefined && next !== previous
            ? { member: 'CatalogId' }
            : undefined;
        },
      },
      {
        property: 'DatabaseInput',
        // The provider compares with the physical id, never with the recorded name.
        reads: (desired) => [asBag(desired['DatabaseInput'])['Name']],
        judge: (desired, _recorded, physicalId) => {
          const name = asBag(desired['DatabaseInput'])['Name'];
          return (typeof name === 'string' || Number.isSafeInteger(name)) &&
            name !== '' &&
            asciiLower(String(name)) !== asciiLower(physicalId)
            ? { member: 'DatabaseInput.Name' }
            : undefined;
        },
        cloudFormationFails: true,
      },
    ],
  ],
  [
    'AWS::Lambda::Function',
    [
      {
        property: 'AcceleratorConfig',
        judge: (desired, recorded) =>
          recorded['AcceleratorConfig'] != null && desired['AcceleratorConfig'] == null
            ? { member: 'AcceleratorConfig', neverReplaced: 'provider' }
            : undefined,
      },
    ],
  ],
]);

export interface RefusedInPlaceUpdate {
  readonly logicalId: string;
  readonly property: string;
  readonly message: string;
}

export async function findRefusedInPlaceUpdates(input: {
  changes: ReadonlyMap<string, ResourceChange>;
  stateResources: Record<string, ResourceState>;
  template: CloudFormationTemplate;
  stackRegion: string;
  routesToCloudControl: (
    logicalId: string,
    change: ResourceChange,
    record: ResourceState
  ) => boolean;
  cannotSettle: (pc: { oldValue?: unknown; newValue?: unknown }) => boolean;
  replace: boolean;
  forceStatefulRecreation: boolean;
  exempt?: ReadonlySet<string>;
}): Promise<RefusedInPlaceUpdate[]> {
  const hits: RefusedInPlaceUpdate[] = [];
  for (const [logicalId, change] of input.changes) {
    const rows = REFUSED_IN_PLACE_UPDATES.get(change.resourceType);
    if (rows === undefined || change.changeType !== 'UPDATE') continue;
    if (input.exempt?.has(logicalId) === true) continue;
    const record = Object.hasOwn(input.stateResources, logicalId)
      ? input.stateResources[logicalId]
      : undefined;
    if (record === undefined || record.resourceType !== change.resourceType) continue;
    const propertyChanges = change.propertyChanges ?? [];
    // A replacement never reaches `update()`.
    if (propertyChanges.some((pc) => pc.requiresReplacement)) continue;
    // The provider is not called for an attribute-only change such as DeletionPolicy.
    if (propertyChanges.length === 0) continue;
    const properties = record.properties ?? {};
    const { desired, recorded } = comparedBags(change, record);
    const refused: Array<{ row: RefusedUpdate; refusal: Refusal }> = [];
    for (const row of rows) {
      const pc = propertyChanges.find(({ path }) => path === row.property);
      const next = desired[row.property];
      if (moving(pc)) continue;
      // A removal is certain whatever the recorded value is, masked or not.
      if (row.reads === undefined) {
        if (pc === undefined || (next != null && !isPlainTemplateDiffRow(pc))) continue;
      }
      const reads = row.reads?.(desired) ?? (next == null ? [] : [next, recorded[row.property]]);
      if (reads.some((value) => input.cannotSettle({ newValue: value }))) continue;
      const refusal = await row.judge(desired, recorded, record.physicalId);
      if (refusal !== undefined) refused.push({ row, refusal });
    }
    if (refused.length === 0 || input.routesToCloudControl(logicalId, change, record)) continue;
    const stateful = Boolean(
      isStatefulRecreateTargetForReplace(change.resourceType, properties, record.observedProperties)
    );
    const retained = input.template.Resources?.[logicalId]?.UpdateReplacePolicy === 'Retain';
    const replaces = input.replace && (!stateful || retained || input.forceStatefulRecreation);
    const protection = recordedProtectionEvidence(
      change.resourceType,
      properties,
      record.observedProperties,
      input.stackRegion
    );
    for (const { row, refusal } of refused) {
      if (replaces && refusal.neverReplaced === undefined) continue;
      hits.push({
        logicalId,
        property: row.property,
        message:
          `${displayIdent(logicalId)} (${displayIdent(change.resourceType)}): ` +
          safeMsg`${refusal.member} cannot be changed this way on an existing resource. ` +
          // cfn-verdict: in-place-key-or-api-move (dated in scripts/cfn-verdicts.ts, #8006)
          // cfn-verdict: glue-database-rename (dated in scripts/cfn-verdicts.ts, #8006)
          (row.cloudFormationFails === true ? 'CloudFormation fails the same change. ' : '') +
          'No resource was changed. ' +
          remedy(refusal, { row, stateful, retained, protection, replace: input.replace }),
      });
    }
  }
  return hits;
}

/** Both sides as the diff compared them: resolved, and in one scalar spelling. */
function comparedBags(
  change: ResourceChange,
  record: ResourceState
): { desired: Bag; recorded: Bag } {
  const desired: Bag = { ...desiredBag(change, record) };
  const recorded: Bag = { ...(record.properties ?? {}) };
  for (const { path, oldValue, newValue } of change.propertyChanges ?? []) {
    desired[path] = newValue;
    recorded[path] = oldValue;
  }
  return { desired, recorded };
}

/** The new value is another resource's, and may still settle to the recorded one. */
function moving(pc: PropertyChange | undefined): boolean {
  return (
    pc?.newValueKnownAfterDeploy === true ||
    pc?.inPlacePropagated === true ||
    pc?.replacementPropagated === true
  );
}

function remedy(
  refusal: Refusal,
  {
    row,
    stateful,
    retained,
    protection,
    replace,
  }: {
    row: RefusedUpdate;
    stateful: boolean;
    retained: boolean;
    protection: string | undefined;
    replace: boolean;
  }
): string {
  const keep = safeMsg`keep the deployed ${row.property}`;
  if (refusal.neverReplaced === 'invalid') {
    return safeMsg`Restore the deployed ${row.property}: the resource cannot be created without it.`;
  }
  if (refusal.neverReplaced === 'provider') {
    return `Either ${keep}, or give the resource a new logical ID.`;
  }
  // `--force-stateful-recreation` covers the whole run, so never advise it where Retain suffices.
  const command = deployReplaceCommand(stateful && !retained);
  if (retained) {
    return (
      `Either ${keep}, or replace the resource with ${command}. UpdateReplacePolicy: Retain keeps ` +
      `the old resource` +
      (row.nameHeld === true
        ? ` and its name: change the physical name the template declares, or declare one if the create reports the name as taken.`
        : '.')
    );
  }
  if (protection !== undefined) {
    return `${recordedProtectionNote(protection, command)} Or ${keep}.`;
  }
  if (!stateful) return `Either ${keep}, or replace the resource with ${command}.`;
  return replace
    ? `Re-run with --force-stateful-recreation to confirm the data loss, or ${keep}.`
    : `Either ${keep}, or replace the resource with ${command}, which loses the data it holds.`;
}
