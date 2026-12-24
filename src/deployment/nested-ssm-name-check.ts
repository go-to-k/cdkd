import { mentionsMask } from './secret-redaction/recorded-secrecy.js';
import { childTemplateLoader } from './nested-output-templates.js';
import { healSlashedSsmParameterNames } from './ssm-slashed-name-heal.js';
import { safeMsg } from '../utils/display-safe.js';
import {
  isMarkedCoordinate,
  noEchoLeavesOf,
  type NoEchoCoordinate,
} from './secret-redaction/noecho-leaves.js';
import type { ChildTemplateLoader } from './masked-property-fingerprints.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceState, StackState } from '../types/state.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

export type NestedRecordReader = (
  stackName: string,
  region: string
) => Promise<StackState | null | undefined>;

export interface NestedSsmNameCheck {
  forcedRows: Set<string>;
  /**
   * Never force a row with an unexplained stored mask: the update hits the redacted-read refusal
   * and fails an unchanged stack's deploy.
   */
  deferredRows: Set<string>;
  complete: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const DOTTED_SUB_VARIABLE = /\$\{[^}!]*\.[^}]*\}/;

function readsAnyAttribute(node: unknown, depth = 0): boolean {
  if (depth > 64) return true;
  if (typeof node === 'string') return false;
  if (Array.isArray(node)) return node.some((item) => readsAnyAttribute(item, depth + 1));
  if (!isObject(node)) return false;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'Fn::GetAtt' || key === 'Fn::ImportValue' || key === 'Fn::GetStackOutput') {
      return true;
    }
    if (key === 'Fn::Sub') {
      const text = Array.isArray(value) ? value[0] : value;
      if (typeof text !== 'string' || DOTTED_SUB_VARIABLE.test(text)) return true;
      if (Array.isArray(value) && readsAnyAttribute(value[1], depth + 1)) return true;
      continue;
    }
    if (readsAnyAttribute(value, depth + 1)) return true;
  }
  return false;
}

/** A row with an unexplained stored mask would fail the deploy of an unchanged stack. */
export function mayForceNestedRow(record: ResourceState | undefined, resource: unknown): boolean {
  const marked = parameterOnlyCoordinates(
    record,
    isObject(resource) ? resource['Properties'] : undefined
  );
  return !holdsUnmarkedMask(record?.properties, marked);
}

function templateNodeAt(properties: unknown, coordinate: NoEchoCoordinate): unknown {
  let node = properties;
  for (const segment of coordinate) {
    if (isObject(node) && Object.keys(node).some((k) => k === 'Ref' || k.startsWith('Fn::'))) {
      return node;
    }
    if (Array.isArray(node) && typeof segment === 'number' && segment < node.length) {
      node = node[segment];
    } else if (isObject(node) && typeof segment === 'string' && Object.hasOwn(node, segment)) {
      node = node[segment];
    } else {
      return node;
    }
  }
  return node;
}

function parameterOnlyCoordinates(
  record: ResourceState | undefined,
  templateProperties: unknown
): NoEchoCoordinate[] {
  if (record === undefined) return [];
  return (noEchoLeavesOf(record) ?? []).filter(
    (coordinate) => !readsAnyAttribute(templateNodeAt(templateProperties, coordinate))
  );
}

function holdsUnmarkedMask(
  value: unknown,
  marked: readonly NoEchoCoordinate[],
  path: (string | number)[] = []
): boolean {
  if (path.length > 64) return true;
  if (marked.length > 0 && isMarkedCoordinate(path, marked)) return false;
  if (typeof value === 'string') return mentionsMask(value);
  if (Array.isArray(value)) {
    return value.some((item, i) => holdsUnmarkedMask(item, marked, [...path, i]));
  }
  if (isObject(value)) {
    return Object.entries(value).some(([key, item]) =>
      holdsUnmarkedMask(item, marked, [...path, key])
    );
  }
  return false;
}

function recordedNestedRows(
  template: CloudFormationTemplate,
  records: unknown
): { rows: string[]; any: boolean } {
  const rows: string[] = [];
  let any = false;
  const resources = isObject(template.Resources) ? template.Resources : {};
  for (const [logicalId, resource] of Object.entries(resources)) {
    if (!isObject(resource) || resource['Type'] !== NESTED_STACK_TYPE) continue;
    any = true;
    const record =
      isObject(records) && Object.hasOwn(records, logicalId) ? records[logicalId] : undefined;
    if (isObject(record) && record['resourceType'] === NESTED_STACK_TYPE) rows.push(logicalId);
  }
  return { rows, any };
}

export function hasNestedStackRows(template: CloudFormationTemplate): boolean {
  return recordedNestedRows(template, undefined).any;
}

async function checkLevel(
  stackName: string,
  region: string,
  template: CloudFormationTemplate,
  records: Record<string, ResourceState> | undefined,
  loader: ChildTemplateLoader,
  chain: ReadonlySet<string>,
  readRecord: NestedRecordReader
): Promise<NestedSsmNameCheck> {
  const forcedRows = new Set<string>();
  const deferredRows = new Set<string>();
  let complete = true;
  const force = (logicalId: string): void => {
    const record = records?.[logicalId];
    const resource =
      isObject(template.Resources) && Object.hasOwn(template.Resources, logicalId)
        ? template.Resources[logicalId]
        : undefined;
    (mayForceNestedRow(record, resource) ? forcedRows : deferredRows).add(logicalId);
  };
  await Promise.all(
    recordedNestedRows(template, records).rows.map(async (logicalId) => {
      const child = loader(logicalId);
      if (child === undefined) return;
      if (chain.has(child.identity)) {
        complete = false;
        return;
      }
      const childStackName = `${stackName}~${logicalId}`;
      let state: StackState | null | undefined;
      let heals: number;
      try {
        state = await readRecord(childStackName, region);
        if (!isObject(state)) return;
        heals = healSlashedSsmParameterNames(state, child.template, childStackName).heals.length;
      } catch {
        complete = false;
        return;
      }
      if (heals > 0) {
        force(logicalId);
        return;
      }
      if (state.nestedSsmNamesChecked === true) return;
      const below = await checkLevel(
        childStackName,
        region,
        child.template,
        isObject(state.resources) ? state.resources : undefined,
        child.childTemplate,
        new Set(chain).add(child.identity),
        readRecord
      );
      if (below.forcedRows.size > 0) force(logicalId);
      else if (below.deferredRows.size > 0) deferredRows.add(logicalId);
      if (!below.complete) complete = false;
    })
  );
  return { forcedRows, deferredRows, complete };
}

export async function checkNestedSsmNames(args: {
  state: StackState;
  template: CloudFormationTemplate;
  stackName: string;
  region: string;
  nestedTemplates: Readonly<Record<string, string>> | undefined;
  readRecord: NestedRecordReader;
}): Promise<NestedSsmNameCheck | undefined> {
  const { state, template, stackName, region, nestedTemplates, readRecord } = args;
  if (state.nestedSsmNamesChecked === true || !hasNestedStackRows(template)) return undefined;
  const loader = childTemplateLoader(nestedTemplates);
  if (loader === undefined)
    return { forcedRows: new Set(), deferredRows: new Set(), complete: false };
  return checkLevel(
    stackName,
    region,
    template,
    isObject(state.resources) ? state.resources : undefined,
    loader,
    new Set(),
    readRecord
  );
}

export async function forcedChildrenChecked(args: {
  forcedRows: ReadonlySet<string>;
  stackName: string;
  region: string;
  nestedTemplates: Readonly<Record<string, string>> | undefined;
  readRecord: NestedRecordReader;
}): Promise<boolean> {
  const { forcedRows, stackName, region, nestedTemplates, readRecord } = args;
  if (forcedRows.size === 0) return true;
  const loader = childTemplateLoader(nestedTemplates);
  if (loader === undefined) return false;
  const verdicts = await Promise.all(
    [...forcedRows].map(async (logicalId) => {
      const child = loader(logicalId);
      if (child === undefined) return false;
      const childStackName = `${stackName}~${logicalId}`;
      try {
        const state = await readRecord(childStackName, region);
        if (!isObject(state)) return false;
        if (healSlashedSsmParameterNames(state, child.template, childStackName).heals.length > 0) {
          return false;
        }
        return !hasNestedStackRows(child.template) || state.nestedSsmNamesChecked === true;
      } catch {
        return false;
      }
    })
  );
  return verdicts.every(Boolean);
}

export function nestedSsmNameDeferredNote(logicalId: string): string {
  return (
    safeMsg`Nested stack ${logicalId}: a nested stack record below it holds an SSM parameter ` +
    `name cdkd generated before go-to-k/cdkd#6272, but the nested stack holding it reads a ` +
    `value cdkd stores masked, so it is not updated for that; the name is re-spelled by the ` +
    `next deploy that changes the nested stack whose Parameters read that value ` +
    `(go-to-k/cdkd#6282)`
  );
}

export function nestedSsmNameRowNote(logicalId: string): string {
  return (
    safeMsg`Nested stack ${logicalId}: a nested stack record below it holds an SSM parameter ` +
    `name cdkd generated before go-to-k/cdkd#6272, so this deploy updates the nested stack to ` +
    `re-spell it (go-to-k/cdkd#6282)`
  );
}
