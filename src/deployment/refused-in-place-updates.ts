import { isDeepStrictEqual } from 'node:util';
import { isPlainTemplateDiffRow } from '../analyzer/replacement-certainty.js';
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
  /** Must be true only when the provider's `update()` is certain to refuse the move. */
  readonly refuses: (previous: unknown, desired: unknown) => boolean;
  /** `--replace` does not lift the provider's refusal. */
  readonly neverReplaced?: true;
}

const member = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;

const bothStringsDiffer = (a: unknown, b: unknown): boolean =>
  typeof a === 'string' && typeof b === 'string' && a !== b;

const asciiLower = (value: unknown): unknown =>
  typeof value === 'string' ? value.replace(/[A-Z]/g, (c) => c.toLowerCase()) : value;

/**
 * Updates CloudFormation fails without replacing (kind `refused` in the replacement evidence), so
 * the diff rightly plans no replacement and only the provider would refuse, mid-deploy.
 */
export const REFUSED_IN_PLACE_UPDATES: ReadonlyMap<string, readonly RefusedUpdate[]> = new Map([
  [
    'AWS::DynamoDB::GlobalTable',
    [
      {
        property: 'KeySchema',
        refuses: (a, b) => Array.isArray(a) && Array.isArray(b) && !isDeepStrictEqual(a, b),
      },
    ],
  ],
  ['AWS::AppSync::GraphQLSchema', [{ property: 'ApiId', refuses: bothStringsDiffer }]],
  [
    'AWS::Glue::Database',
    [
      { property: 'CatalogId', refuses: bothStringsDiffer },
      {
        property: 'DatabaseInput',
        refuses: (a, b) =>
          bothStringsDiffer(asciiLower(member(a, 'Name')), asciiLower(member(b, 'Name'))),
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
      propertyChanges.some(
        (pc) =>
          pc.path === row.property &&
          isPlainTemplateDiffRow(pc) &&
          !input.cannotSettle(pc) &&
          row.refuses(pc.oldValue, pc.newValue)
      )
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
          safeMsg`${row.property} cannot be changed this way on an existing resource, and ` +
          `CloudFormation fails the same change. No resource was changed. ` +
          remedy(row, stateful, protection, input.replace),
      });
    }
  }
  return hits;
}

function remedy(
  row: RefusedUpdate,
  stateful: boolean,
  protection: string | undefined,
  replace: boolean
): string {
  const keep = safeMsg`keep the deployed ${row.property}`;
  if (row.neverReplaced === true) {
    return `Either ${keep}, or give the resource a new logical ID.`;
  }
  const command = deployReplaceCommand(stateful);
  if (protection !== undefined) {
    return `${recordedProtectionNote(protection, command)} Or ${keep}.`;
  }
  if (!stateful) return `Either ${keep}, or replace the resource with ${command}.`;
  return replace
    ? `Re-run with --force-stateful-recreation to confirm the data loss, or ${keep}.`
    : `Either ${keep}, or replace the resource with ${command}: the data it holds is lost, ` +
        `unless UpdateReplacePolicy is Retain.`;
}
