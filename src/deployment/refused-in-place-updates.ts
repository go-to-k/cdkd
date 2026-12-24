import { isPlainTemplateDiffRow } from '../analyzer/replacement-certainty.js';
import {
  recordedProtectionEvidence,
  recordedProtectionNote,
} from '../provisioning/recorded-protection.js';
import { isStatefulRecreateTargetForReplace } from '../provisioning/stateful-types.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../types/state.js';
import { shouldRetainResource } from '../types/state/helpers.js';
import { displayIdent, safeMsg } from '../utils/display-safe.js';
import { deployReplaceCommand } from '../utils/pasteable-command.js';
import {
  DATA_DELETED_WITH,
  REFUSED_IN_PLACE_UPDATES,
  type Bag,
  type Refusal,
  type RefusedUpdate,
} from './refused-in-place-update-rows.js';

export const IN_PLACE_UPDATE_REFUSED = 'IN_PLACE_UPDATE_REFUSED';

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
      if (row.siblings?.some((key) => moving(propertyChanges.find(({ path }) => path === key)))) {
        continue;
      }
      if (row.againstPhysicalId !== true) {
        // An unsettled property is compared with a live read, which only the deploy makes.
        const caused =
          pc !== undefined ||
          propertyChanges.some((one) => row.causes?.includes(one.path) && one.unsettled !== true);
        if (!caused || pc?.unsettled === true) continue;
        // A removal is certain whatever the recorded value is, masked or not.
        if (row.reads === undefined && next != null && pc && !isPlainTemplateDiffRow(pc)) continue;
      }
      const reads =
        row.reads?.(desired, recorded) ?? (next == null ? [] : [next, recorded[row.property]]);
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
          (refusal.cloudFormationFails === true ? 'CloudFormation fails the same change. ' : '') +
          'No resource was changed. ' +
          remedy(refusal, {
            row,
            stateful,
            retained,
            keptOnDelete: shouldRetainResource(record.deletionPolicy),
            held: row.oldHolds?.(desired, recorded),
            data:
              DATA_DELETED_WITH.get(change.resourceType) ??
              (stateful ? 'the data it holds' : undefined),
            protection,
            replace: input.replace,
          }),
      });
    }
  }
  return hits;
}

/** A property without a change row compared equal, whatever expression the template spells it with. */
function comparedBags(
  change: ResourceChange,
  record: ResourceState
): { desired: Bag; recorded: Bag } {
  const desired: Bag = { ...(record.properties ?? {}) };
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
    keptOnDelete,
    held,
    data,
    protection,
    replace,
  }: {
    row: RefusedUpdate;
    stateful: boolean;
    retained: boolean;
    keptOnDelete: boolean;
    held: string | undefined;
    data: string | undefined;
    protection: string | undefined;
    replace: boolean;
  }
): string {
  if (refusal.remedy !== undefined) return refusal.remedy;
  if (refusal.neverReplaced === 'invalid') {
    return safeMsg`Restore the deployed ${refusal.member}: the resource cannot be created without it.`;
  }
  const keep = row.keep ?? safeMsg`keep the deployed ${row.property}`;
  const deletes =
    `which deletes the old resource${data === undefined ? '' : ` and ${data}`}.` +
    (protection === undefined
      ? ''
      : ` AWS refuses that deletion until you turn the protection off: ${protection}.`);
  if (refusal.neverReplaced === 'provider') {
    if (held !== undefined) {
      return (
        `${upperFirst(keep)}. A new logical ID creates the new resource while the old one still ` +
        `holds ${held}, so it can fail.`
      );
    }
    return (
      `Either ${keep}, or give the resource a new logical ID` +
      (row.nameHeld === true ? ' (and a new physical name, if the template declares one)' : '') +
      (keptOnDelete ? '. Its deployed DeletionPolicy keeps the old resource.' : `, ${deletes}`)
    );
  }
  // `--force-stateful-recreation` covers the whole run, so never advise it where Retain suffices.
  if (retained && held === undefined) {
    return (
      `Either ${keep}, or replace the resource with ${deployReplaceCommand()}. ` +
      `UpdateReplacePolicy: Retain keeps the old resource` +
      (row.nameHeld === true
        ? ` and its name: change the physical name the template declares, or declare one if the create reports the name as taken.`
        : '.')
    );
  }
  const command = deployReplaceCommand(stateful);
  if (retained) {
    return (
      `Either ${keep}, or remove UpdateReplacePolicy: Retain and replace the resource with ` +
      `${command}, ${deletes} With that policy the old resource still holds ${held}, so the new ` +
      `one can fail to create.`
    );
  }
  if (protection !== undefined) {
    return `${recordedProtectionNote(protection, command)} Or ${keep}.`;
  }
  return stateful && replace
    ? `Re-run with --force-stateful-recreation to confirm the data loss, or ${keep}.`
    : `Either ${keep}, or replace the resource with ${command}, ${deletes}`;
}

const upperFirst = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
