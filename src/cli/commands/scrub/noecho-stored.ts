import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import {
  canonicalCoordinates,
  isSingleDynamicReferenceToken,
  noEchoCoordinatesOf,
  noEchoLeavesOf,
  readbackPathFor,
  statusCodeKeyedListAt,
  echoesNoEchoLeaf,
  valueAtCoordinate,
  type NoEchoCoordinate,
  type NoEchoPositionSources,
} from '../../../deployment/secret-redaction.js';
import { noEchoAttributeNamesOf } from '../../../deployment/deploy-engine/noecho.js';
import { isSupersededResourceRecord } from '../../../deployment/superseded-resources.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import type { ResourceState, StackState } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import {
  scrubResourceRecord,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { keepHeldTokenProvenance } from '../../../deployment/reference-provenance-record.js';
import {
  applyScrubNoEcho,
  scrubMigrationNeedles,
  withoutFnIf,
  type ScrubNoEchoPlan,
} from './noecho.js';
import type { UnpositionedMaskCounts } from './unpositioned.js';

export interface StoredNoEchoRow {
  /** Key format matches `orphanSecrets`: the orphan's index, or `superseded:<index>`. */
  readonly key: string;
  readonly kind: 'orphan record' | 'superseded record';
  readonly logicalId: string;
  readonly state: ResourceState;
}

export interface UnverifiableNoEchoRecord {
  readonly key: string;
  readonly kind: StoredNoEchoRow['kind'];
  readonly logicalId: string;
  readonly resourceType: string;
}

export function storedNoEchoRows(
  orphans: StackState['orphans'] | undefined,
  supersededResources: StackState['supersededResources'] | undefined
): StoredNoEchoRow[] {
  const rows: StoredNoEchoRow[] = [];
  const readable = (record: unknown): record is ResourceState =>
    record !== null &&
    typeof record === 'object' &&
    typeof (record as ResourceState).resourceType === 'string';
  for (const [index, row] of (Array.isArray(orphans) ? orphans : []).entries()) {
    if (readable(row?.state) && typeof row.logicalId === 'string') {
      rows.push({
        key: String(index),
        kind: 'orphan record',
        logicalId: row.logicalId,
        state: row.state,
      });
    }
  }
  const superseded = Array.isArray(supersededResources) ? supersededResources : [];
  for (const [index, row] of superseded.entries()) {
    if (isSupersededResourceRecord(row) && readable(row.state)) {
      rows.push({
        key: `superseded:${index}`,
        kind: 'superseded record',
        logicalId: row.logicalId,
        state: row.state,
      });
    }
  }
  return rows;
}

const persisted = (value: unknown): boolean =>
  holdsMaskLeaf(value) || (typeof value === 'string' && isSingleDynamicReferenceToken(value));

function holdsUnmaskedLeaf(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsUnmaskedLeaf);
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(holdsUnmaskedLeaf);
  }
  return typeof value === 'string' && value !== '' && !persisted(value);
}

/**
 * NoEcho positions come from recorded evidence or the template, never value matching: a short
 * value would rewrite unrelated literals.
 */
export function planScrubStoredNoEcho(
  state: Pick<StackState, 'resources'>,
  rows: readonly StoredNoEchoRow[],
  template: CloudFormationTemplate,
  sources: NoEchoPositionSources,
  needleSources: NoEchoPositionSources
): {
  byKey: Map<string, ScrubNoEchoPlan>;
  changesAny: boolean;
  unverifiable: UnverifiableNoEchoRecord[];
} {
  const byKey = new Map<string, ScrubNoEchoPlan>();
  const unverifiable: UnverifiableNoEchoRecord[] = [];
  let changesAny = false;
  if (rows.length === 0) return { byKey, changesAny, unverifiable };
  const resources = state.resources ?? {};
  const templateResources = template.Resources ?? {};
  const recordsHoldEvidence = [...Object.values(resources), ...rows.map((row) => row.state)].some(
    (record) =>
      (noEchoLeavesOf(record ?? {})?.length ?? 0) > 0 ||
      (noEchoAttributeNamesOf(record)?.length ?? 0) > 0
  );
  const stackHoldsEvidence = sources.parameters.size > 0 || recordsHoldEvidence;
  for (const row of rows) {
    const record = row.state;
    const own = noEchoLeavesOf(record);
    const definition = Object.hasOwn(templateResources, row.logicalId)
      ? templateResources[row.logicalId]
      : undefined;
    const live = Object.hasOwn(resources, row.logicalId) ? resources[row.logicalId] : undefined;
    const liveLeaves =
      live?.resourceType === record.resourceType ? noEchoLeavesOf(live) : undefined;
    let leaves: NoEchoCoordinate[] | undefined;
    let needleAt: ((coordinate: NoEchoCoordinate) => boolean) | undefined;
    if (own !== undefined && own.length > 0) {
      leaves = canonicalCoordinates(own);
    } else if (definition?.Type === record.resourceType) {
      leaves = canonicalCoordinates(
        noEchoCoordinatesOf(
          definition.Properties,
          record.properties,
          { ...sources, resourceType: record.resourceType },
          undefined,
          {
            maskedAt: record.properties,
          }
        )
      );
      const needles = needleCoordinatesOf(definition.Properties, record.properties, {
        ...needleSources,
        resourceType: record.resourceType,
      });
      needleAt = (coordinate) => needles.has(JSON.stringify(coordinate));
    } else if (live && liveLeaves !== undefined && liveLeaves.length > 0) {
      // A superseded record may order Method responses differently, so widened list members must
      // not become needles.
      const widened = new Set<string>();
      leaves = canonicalCoordinates(
        liveLeaves.flatMap((leaf) => {
          const list = leaf.findIndex((segment) => typeof segment === 'number');
          if (list < 0 || !statusCodeKeyedListAt(record.resourceType, leaf.slice(0, list)).length)
            return [leaf];
          const target = readbackPathFor(
            record.properties,
            live.properties,
            leaf,
            record.resourceType
          );
          if (target === undefined) return [];
          if (target.length < leaf.length) widened.add(JSON.stringify(target));
          return [target];
        })
      );
      needleAt = (coordinate) => !widened.has(JSON.stringify(coordinate));
    } else if (own !== undefined) {
      leaves = [];
    }
    if (leaves === undefined) {
      if (stackHoldsEvidence && holdsUnmaskedLeaf(record.properties)) {
        unverifiable.push({
          key: row.key,
          kind: row.kind,
          logicalId: row.logicalId,
          resourceType: record.resourceType,
        });
      }
      continue;
    }
    const names = new Set(noEchoAttributeNamesOf(record) ?? []);
    for (const [name, attribute] of Object.entries(record.attributes ?? {})) {
      if (attribute === record.physicalId || persisted(attribute)) continue;
      const echoes = leaves.some(
        (coordinate) =>
          coordinate[0] === name &&
          echoesNoEchoLeaf(
            { coordinate, value: valueAtCoordinate(record.properties, coordinate) },
            name,
            attribute
          )
      );
      if (echoes) names.add(name);
    }
    const attributeNames = [...names].sort();
    if (leaves.length === 0 && attributeNames.length === 0) continue;
    const stored: Array<{ coordinate: NoEchoCoordinate; value: unknown; needle: boolean }> = [];
    for (const coordinate of leaves) {
      const value = valueAtCoordinate(record.properties, coordinate);
      if (value === undefined || value === null || persisted(value)) continue;
      stored.push({
        coordinate,
        value,
        needle:
          !statusCodeKeyedListAt(record.resourceType, coordinate).length &&
          (needleAt === undefined || needleAt(coordinate)),
      });
    }
    byKey.set(row.key, { leaves, stored, attributeNames });
    const unmaskedAttribute = attributeNames.some(
      (name) => Object.hasOwn(record.attributes ?? {}, name) && !persisted(record.attributes![name])
    );
    if (
      stored.length > 0 ||
      unmaskedAttribute ||
      (leaves.length > 0 && JSON.stringify(record.noEchoLeaves) !== JSON.stringify(leaves))
    ) {
      changesAny = true;
    }
  }
  return { byKey, changesAny, unverifiable };
}

const MAX_NEEDLE_CONDITIONS = 6;

/**
 * A position any Fn::If verdict fills from a public value must not be a needle; NoValue on a whole
 * value takes the other branch.
 */
function needleCoordinatesOf(
  properties: unknown,
  stored: unknown,
  sources: NoEchoPositionSources
): Set<string> {
  const names = new Set<string>();
  const collapsed = collapseNoValueBranches(properties, names);
  const keysUnder = (template: unknown, conditions?: Record<string, boolean>): Set<string> =>
    new Set(
      canonicalCoordinates(
        noEchoCoordinatesOf(
          template,
          stored,
          conditions === undefined ? sources : { ...sources, conditions },
          undefined,
          { maskedAt: stored }
        )
      ).map((coordinate) => JSON.stringify(coordinate))
    );
  if (names.size > MAX_NEEDLE_CONDITIONS) return keysUnder(withoutFnIf(collapsed));
  const list = [...names];
  let needles: Set<string> | undefined;
  for (let verdicts = 0; verdicts < 2 ** list.length; verdicts++) {
    const conditions = Object.fromEntries(
      list.map((name, i) => [name, (verdicts & (1 << i)) !== 0])
    );
    const keys = keysUnder(collapsed, conditions);
    needles = needles === undefined ? keys : new Set([...needles].filter((key) => keys.has(key)));
  }
  return needles!;
}

function collapseNoValueBranches(node: unknown, names: Set<string>, asValue = true): unknown {
  if (Array.isArray(node)) return node.map((item) => collapseNoValueBranches(item, names, false));
  if (node === null || typeof node !== 'object') return node;
  const record = node as Record<string, unknown>;
  const branches = record['Fn::If'];
  if (Object.keys(record).length === 1 && Array.isArray(branches)) {
    const [condition, whenTrue, whenFalse] = branches as unknown[];
    if (typeof condition !== 'string' || branches.length !== 3) return null;
    const noValue = (branch: unknown): boolean =>
      branch !== null &&
      typeof branch === 'object' &&
      (branch as Record<string, unknown>)['Ref'] === 'AWS::NoValue';
    // Collapse NoValue only for a whole value: in a list it drops the element, so that branch must
    // still be enumerated.
    if (asValue && noValue(whenFalse)) return collapseNoValueBranches(whenTrue, names);
    if (asValue && noValue(whenTrue)) return collapseNoValueBranches(whenFalse, names);
    names.add(condition);
    return {
      'Fn::If': [
        condition,
        collapseNoValueBranches(whenTrue, names, asValue),
        collapseNoValueBranches(whenFalse, names, asValue),
      ],
    };
  }
  const out: Record<string, unknown> = nullPrototypeRecord();
  for (const [key, inner] of Object.entries(record)) {
    out[key] = collapseNoValueBranches(inner, names);
  }
  return out;
}

export function unverifiableNoEchoRecordWarning(
  shownStack: string,
  record: UnverifiableNoEchoRecord
): string {
  return safeMsg`The ${record.kind} ${record.logicalId} (${record.resourceType}) in ${shownStack} names no NoEcho positions, and today's template no longer declares its logical id as that type: if a cdkd older than state schema v11 wrote it, a NoEcho value may sit in its properties in plaintext, and scrub cannot tell which leaf, so this stack is not reported clean and --fail exits non-zero. ${UNPOSITIONED_REMEDY}`;
}

export const UNPOSITIONED_REMEDY =
  "Re-run scrub with --mask-unpositioned to mask every string value in that record (its properties, observed properties and attributes) and record those positions as NoEcho, which clears this finding. The cost: those values are lost from state, so a later adoption of the record compares and re-sends without them, and a delete that reads its address or payload from the record's properties (a custom resource, a Route 53 record set, a Lambda permission, and others) is skipped, keeping the record while the resource stays in AWS.";

export function unpositionedMaskPlanNote(
  shownStack: string,
  record: UnverifiableNoEchoRecord,
  counts: UnpositionedMaskCounts
): string {
  return safeMsg`--mask-unpositioned would mask, in the ${record.kind} ${record.logicalId} (${record.resourceType}) in ${shownStack}, ${String(counts.properties)} string value(s) in properties, ${String(counts.observed)} in the readback (observed properties) and ${String(counts.attributes)} in attributes (--dry-run, nothing written).`;
}

export function unpositionedMaskDoneNote(
  shownStack: string,
  record: UnverifiableNoEchoRecord,
  counts: UnpositionedMaskCounts
): string {
  return safeMsg`--mask-unpositioned: masked, in the ${record.kind} ${record.logicalId} (${record.resourceType}) in ${shownStack}, ${String(counts.properties)} string value(s) in properties, ${String(counts.observed)} in the readback (observed properties) and ${String(counts.attributes)} in attributes, and recorded those positions as NoEcho.`;
}

export function scrubStoredRecord(
  state: ResourceState,
  needles: RecordedSecretValues,
  plan: ScrubNoEchoPlan | undefined,
  publicTokens: ReadonlySet<string>,
  finish: (record: ResourceState, needles: RecordedSecretValues) => ResourceState
): ResourceState {
  const migrationNeedles = scrubMigrationNeedles(plan, publicTokens);
  const walk = (bag: RecordedSecretValues, from: ResourceState): ResourceState =>
    scrubResourceRecord(from, bag, undefined, 'state-cross-generation', {
      properties: 'unproven',
      observed: 'unproven',
    });
  let next = needles.size === 0 ? state : walk(needles, state);
  if (migrationNeedles !== undefined) next = walk(migrationNeedles, next);
  if (plan === undefined) {
    return finish(needles.size > 0 ? keepHeldTokenProvenance(next) : next, needles);
  }
  // Run finish before the plan's mask: it learns short values at `noEchoLeaves` and needs them
  // unmasked to drop attribute keys.
  const positioned =
    plan.leaves.length > 0
      ? { ...next, noEchoLeaves: plan.leaves.map((coordinate) => [...coordinate]) }
      : next;
  const finished = finish(positioned, new Map([...needles, ...(migrationNeedles ?? [])]));
  const attributeNames = [
    ...new Set([...plan.attributeNames, ...(noEchoAttributeNamesOf(finished) ?? [])]),
  ].sort();
  return keepHeldTokenProvenance(applyScrubNoEcho(finished, state, { ...plan, attributeNames }));
}
