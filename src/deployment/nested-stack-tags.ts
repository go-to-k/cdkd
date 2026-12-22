import {
  childStackTags,
  literalRowTags,
  NESTED_STACK_ROW_TYPE,
  sameTags,
} from '../provisioning/stack-tags.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { holdsRecordedSecret } from '../provisioning/providers/nested-stack/row-tags.js';
import type { RecordedSecretValues } from './secret-redaction/pairs.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange } from '../types/state/changes.js';
import type { ResourceState, StackState } from '../types/state.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function expectedNestedStackTags(
  template: CloudFormationTemplate,
  stackTags: Readonly<Record<string, string>> | undefined
): Map<string, Record<string, string> | undefined> {
  const expected = new Map<string, Record<string, string> | undefined>();
  const resources = isRecord(template.Resources) ? template.Resources : {};
  for (const [logicalId, resource] of Object.entries(resources)) {
    if (!isRecord(resource) || resource['Type'] !== NESTED_STACK_ROW_TYPE) continue;
    const properties = resource['Properties'];
    const rowTags = literalRowTags(isRecord(properties) ? properties['Tags'] : undefined);
    expected.set(logicalId, rowTags === undefined ? undefined : childStackTags(stackTags, rowTags));
  }
  return expected;
}

export function recordedNestedStackTagsOf(
  state: Pick<StackState, 'nestedStackTags'> | undefined
): Record<string, Record<string, string>> | undefined {
  const field: unknown = state?.nestedStackTags;
  if (field === undefined) return {};
  if (!isRecord(field)) return undefined;
  for (const tags of Object.values(field)) {
    if (!isRecord(tags) || Object.values(tags).some((v) => typeof v !== 'string')) {
      return undefined;
    }
  }
  return field as Record<string, Record<string, string>>;
}

export function nestedRowsNeedingTagRun(
  expected: ReadonlyMap<string, Record<string, string> | undefined>,
  state: Pick<StackState, 'nestedStackTags'> & { resources?: Record<string, ResourceState> }
): Set<string> {
  const rows = new Set<string>();
  if (expected.size === 0) return rows;
  const recorded = recordedNestedStackTagsOf(state);
  const resources = isRecord(state.resources) ? state.resources : {};
  for (const [logicalId, tags] of expected) {
    const record = hasOwnKey(resources, logicalId) ? resources[logicalId] : undefined;
    if (!isRecord(record) || record['resourceType'] !== NESTED_STACK_ROW_TYPE) continue;
    if (tags === undefined || recorded === undefined) {
      rows.add(logicalId);
      continue;
    }
    const previous = hasOwnKey(recorded, logicalId) ? recorded[logicalId] : undefined;
    if (!sameTags(previous ?? {}, tags)) rows.add(logicalId);
  }
  return rows;
}

export function nestedStackTagsField(
  expected: ReadonlyMap<string, Record<string, string> | undefined>
): Record<string, Record<string, string>> | undefined {
  const field: Record<string, Record<string, string>> = {};
  for (const [logicalId, tags] of expected) {
    if (tags !== undefined && Object.keys(tags).length > 0) {
      Object.defineProperty(field, logicalId, {
        value: tags,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return Object.keys(field).length > 0 ? field : undefined;
}

export function markStackTagChildRuns(
  changes: Map<string, ResourceChange>,
  rows: ReadonlySet<string>
): void {
  for (const logicalId of rows) {
    const change = changes.get(logicalId);
    if (change?.resourceType !== NESTED_STACK_ROW_TYPE) continue;
    if (change.changeType === 'NO_CHANGE') {
      change.changeType = 'UPDATE';
      change.propertyChanges = [];
    }
    if (change.changeType === 'UPDATE') change.nestedStackTagsChanged = true;
  }
}

export async function settleStackTagChildRuns(args: {
  changes: Map<string, ResourceChange>;
  template: CloudFormationTemplate;
  stackTags: Readonly<Record<string, string>> | undefined;
  state: Pick<StackState, 'nestedStackTags'> & { resources?: Record<string, ResourceState> };
  resolve: ((value: unknown) => Promise<unknown>) | undefined;
  /**
   * Never record plaintext: a resolved value holding a secret (any length) stays unknowable;
   * without `secrets`, record no resolved row.
   */
  secrets: RecordedSecretValues | undefined;
}): Promise<Map<string, Record<string, string> | undefined>> {
  const expected = expectedNestedStackTags(args.template, args.stackTags);
  const resources = isRecord(args.template.Resources) ? args.template.Resources : {};
  for (const [logicalId, tags] of expected) {
    if (tags !== undefined || args.resolve === undefined) continue;
    const resource = resources[logicalId];
    const properties = isRecord(resource) ? resource['Properties'] : undefined;
    try {
      const resolved = await args.resolve(isRecord(properties) ? properties['Tags'] : undefined);
      const rowTags = literalRowTags(resolved);
      const secrets = args.secrets;
      const holdsSecret =
        rowTags !== undefined &&
        (secrets === undefined ||
          Object.entries(rowTags).some(
            ([key, value]) =>
              holdsRecordedSecret(key, secrets) || holdsRecordedSecret(value, secrets)
          ));
      if (rowTags !== undefined && !holdsSecret) {
        expected.set(logicalId, childStackTags(args.stackTags, rowTags));
      }
    } catch {
      // Unresolvable at diff time: the row stays unknowable and runs.
    }
  }
  markStackTagChildRuns(args.changes, nestedRowsNeedingTagRun(expected, args.state));
  return expected;
}

export function recordNestedStackTags(
  state: Pick<StackState, 'nestedStackTags'>,
  expected: ReadonlyMap<string, Record<string, string> | undefined>
): void {
  const field = nestedStackTagsField(expected);
  if (field === undefined) delete state.nestedStackTags;
  else state.nestedStackTags = field;
}
