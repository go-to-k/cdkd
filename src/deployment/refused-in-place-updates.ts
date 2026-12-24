import { isPlainTemplateDiffRow } from '../analyzer/replacement-certainty.js';
import { immutablePropertyChange } from '../provisioning/immutable-property-guard.js';
import { catalogIdForApi } from '../provisioning/providers/glue/ids-catalog.js';
import {
  recordedProtectionEvidence,
  recordedProtectionNote,
} from '../provisioning/recorded-protection.js';
import { isStatefulRecreateTargetForReplace } from '../provisioning/stateful-types.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange, ResourceState } from '../types/state.js';
import { displayIdent, safeMsg } from '../utils/display-safe.js';
import { deployReplaceCommand } from '../utils/pasteable-command.js';

export const IN_PLACE_UPDATE_REFUSED = 'IN_PLACE_UPDATE_REFUSED';

interface RefusedUpdate {
  readonly property: string;
  /** The part of the property that decides; the whole of it by default. */
  readonly part?: (value: unknown) => unknown;
  /** Must be true only when the provider's `update()` is certain to refuse the move. */
  readonly refuses: (previous: unknown, desired: unknown, physicalId: string) => boolean;
  /** CloudFormation was measured failing the same change. */
  readonly cloudFormationFails?: true;
  /** `--replace` does not lift the provider's refusal. */
  readonly neverReplaced?: true;
}

const member = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;

const bothStringsDiffer = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' && a !== b;

const asciiLower = (value: string): string => value.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * Updates the provider refuses before any call (kind `refused` in the replacement evidence). The
 * diff plans them in place, so without this they fail mid-deploy.
 */
export const REFUSED_IN_PLACE_UPDATES: ReadonlyMap<string, readonly RefusedUpdate[]> = new Map([
  [
    'AWS::DynamoDB::GlobalTable',
    [
      {
        property: 'KeySchema',
        refuses: (a, b) =>
          immutablePropertyChange({ key: 'KeySchema' }, { KeySchema: b }, { KeySchema: a }) !==
          undefined,
        cloudFormationFails: true,
      },
    ],
  ],
  [
    'AWS::AppSync::GraphQLSchema',
    [{ property: 'ApiId', refuses: bothStringsDiffer, cloudFormationFails: true }],
  ],
  [
    'AWS::Glue::Database',
    [
      {
        property: 'CatalogId',
        // A move from or to the default catalog needs the account id, so the provider decides it.
        refuses: (a, b) => bothStringsDiffer(catalogIdForApi(a), catalogIdForApi(b)),
      },
      {
        property: 'DatabaseInput',
        part: (value) => member(value, 'Name'),
        // Against the physical id, as the provider compares: the record can lack a generated name.
        refuses: (_, b, physicalId) =>
          (typeof b === 'string' || Number.isSafeInteger(b)) &&
          b !== '' &&
          asciiLower(String(b)) !== asciiLower(physicalId),
        cloudFormationFails: true,
      },
    ],
  ],
  [
    'AWS::Lambda::Function',
    [
      {
        property: 'AcceleratorConfig',
        refuses: (a, b) => a != null && b == null,
        neverReplaced: true,
      },
    ],
  ],
] satisfies Array<[string, RefusedUpdate[]]>);

export interface RefusedInPlaceUpdate {
  readonly logicalId: string;
  readonly property: string;
  readonly message: string;
}

export function findRefusedInPlaceUpdates(input: {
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
}): RefusedInPlaceUpdate[] {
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
    const refused = rows.filter((row) =>
      propertyChanges.some((pc) => {
        if (pc.path !== row.property || !isPlainTemplateDiffRow(pc)) return false;
        const part = row.part ?? ((value: unknown): unknown => value);
        const [oldValue, newValue] = [part(pc.oldValue), part(pc.newValue)];
        return (
          !input.cannotSettle({ oldValue, newValue }) &&
          row.refuses(oldValue, newValue, record.physicalId)
        );
      })
    );
    if (refused.length === 0 || input.routesToCloudControl(logicalId, change, record)) continue;
    const properties = record.properties ?? {};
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
    for (const row of refused) {
      if (replaces && row.neverReplaced !== true) continue;
      hits.push({
        logicalId,
        property: row.property,
        message:
          `${displayIdent(logicalId)} (${displayIdent(change.resourceType)}): ` +
          safeMsg`${row.property} cannot be changed this way on an existing resource. ` +
          // cfn-verdict: in-place-key-or-api-move (dated in scripts/cfn-verdicts.ts, #8006)
          // cfn-verdict: glue-database-rename (dated in scripts/cfn-verdicts.ts, #8006)
          (row.cloudFormationFails === true ? 'CloudFormation fails the same change. ' : '') +
          'No resource was changed. ' +
          remedy(row, { stateful, retained, protection, replace: input.replace }),
      });
    }
  }
  return hits;
}

function remedy(
  row: RefusedUpdate,
  {
    stateful,
    retained,
    protection,
    replace,
  }: { stateful: boolean; retained: boolean; protection: string | undefined; replace: boolean }
): string {
  const keep = safeMsg`keep the deployed ${row.property}`;
  if (row.neverReplaced === true) {
    return `Either ${keep}, or give the resource a new logical ID.`;
  }
  const command = deployReplaceCommand(stateful);
  if (retained) {
    return (
      `Either ${keep}, or replace the resource with ${command}. UpdateReplacePolicy: Retain keeps ` +
      `the old resource and its name, so if the template declares a name, change it as well.`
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
