import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../../../types/state.js';
import type { OutputChange } from '../../../analyzer/outputs-diff.js';
import type { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import type { StackDiffResult } from './types.js';
import { isScrutinizedProperty } from '../../../analyzer/security-changes.js';
import {
  SECRET_MASK,
  isSingleDynamicReferenceToken,
  readsNoEchoSource,
  recordLogOnlyValue,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../retire-cfn-stack.js';
import {
  nestedRowParametersByName,
  unsplittableRowParameters,
} from '../../../deployment/secret-redaction/nested-row-parameters.js';
import {
  isMaskLeaf,
  mentionsDynamicReference,
} from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { displayIdent, displaySafe } from '../../../utils/display-safe.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';

/**
 * Mask mixed secret parameters by provenance, never by value: text beside a reference can itself
 * be secret plaintext.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isIntrinsic(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

const SIDES = ['oldValue', 'newValue', 'newValueTemplate'] as const;

function recordOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** A bare `{{resolve:ssm:` left unresolved is a SecureString or a failed lookup, so it counts. */
export function mixesDynamicReference(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    mentionsDynamicReference(value) &&
    !isSingleDynamicReferenceToken(value)
  );
}

function holdsMixedDynamicReference(value: unknown): boolean {
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const next = pending.pop();
    if (mixesDynamicReference(next)) return true;
    if (next === null || typeof next !== 'object' || seen.has(next)) continue;
    seen.add(next);
    if (Array.isArray(next)) pending.push(...(next as unknown[]));
    else for (const [key, leaf] of Object.entries(next)) pending.push(key, leaf);
  }
  return false;
}

function holdsDynamicReference(value: unknown): boolean {
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === 'string' && mentionsDynamicReference(next)) return true;
    if (next === null || typeof next !== 'object' || seen.has(next)) continue;
    seen.add(next);
    pending.push(...Object.values(next as Record<string, unknown>));
  }
  return false;
}

/**
 * Intrinsics are deliberately not modelled, so no composition is missed; only `Fn::If` is judged
 * per branch.
 */
export function templateMixesDynamicReference(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return mixesDynamicReference(value);
  if (!isRecord(value) || depth > 64) return holdsDynamicReference(value);
  const branches = value['Fn::If'];
  if (isIntrinsic(value) && Array.isArray(branches) && branches.length === 3) {
    return (
      templateMixesDynamicReference(branches[1], depth + 1) ||
      templateMixesDynamicReference(branches[2], depth + 1)
    );
  }
  return holdsDynamicReference(value);
}

function rowEntries(rowProperties: Record<string, unknown>): Array<[unknown, unknown]> {
  const parameters = rowProperties['Parameters'];
  const entries: Array<[unknown, unknown]> = unsplittableRowParameters(parameters)
    ? [[undefined, parameters]]
    : Object.entries(nestedRowParametersByName(parameters) ?? {});
  const tags = rowProperties['Tags'];
  if (Array.isArray(tags)) {
    for (const tag of tags as unknown[])
      entries.push([recordOf(tag)['Key'], recordOf(tag)['Value']]);
  } else {
    entries.push(...Object.entries(recordOf(tags)));
  }
  return entries;
}

export const ANY_TAG_KEY = '*';
export const TAG_KEYS_TAINTED = '*key*';

export type CrossStackSource =
  | { kind: 'export'; name: string }
  | { kind: 'output'; stackName: string; outputName: string; region?: string };

function crossStackSourcesOf(node: unknown): Array<CrossStackSource | undefined> {
  const sources: Array<CrossStackSource | undefined> = [];
  const pending: unknown[] = [node];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const next = pending.pop();
    if (next === null || typeof next !== 'object' || seen.has(next)) continue;
    seen.add(next);
    if (Array.isArray(next)) {
      pending.push(...(next as unknown[]));
      continue;
    }
    for (const [key, arg] of Object.entries(next)) {
      if (key === 'Fn::ImportValue') {
        sources.push(typeof arg === 'string' ? { kind: 'export', name: arg } : undefined);
      } else if (key === 'Fn::GetStackOutput') {
        const { StackName, OutputName, Region } = recordOf(arg);
        sources.push(
          typeof StackName === 'string' && typeof OutputName === 'string'
            ? {
                kind: 'output',
                stackName: StackName,
                outputName: OutputName,
                ...(typeof Region === 'string' && { region: Region }),
              }
            : undefined
        );
      }
      pending.push(arg);
    }
  }
  return sources;
}

/** Cannot collide with a logical id or parameter name. Region is omitted on purpose, to over-mask. */
function crossStackTaintKey(source: CrossStackSource | undefined): string {
  if (source === undefined) return 'Fn::ImportValue|Fn::GetStackOutput *';
  return source.kind === 'export'
    ? `Fn::ImportValue ${JSON.stringify(source.name)}`
    : `Fn::GetStackOutput ${JSON.stringify([source.stackName, source.outputName])}`;
}

export function crossStackTaintSeeds(
  template: CloudFormationTemplate,
  isTainted: (source: CrossStackSource | undefined) => boolean
): Set<string> {
  const seeds = new Set<string>();
  for (const source of crossStackSourcesOf(template)) {
    if (isTainted(source)) seeds.add(crossStackTaintKey(source));
  }
  return seeds;
}

export function readsTainted(node: unknown, tainted: ReadonlySet<string>): boolean {
  if (tainted.size === 0) return false;
  return (
    readsNoEchoSource(node, {
      parameters: tainted,
      attributeIsNoEcho: (logicalId) => tainted.has(logicalId),
    }) || crossStackSourcesOf(node).some((source) => tainted.has(crossStackTaintKey(source)))
  );
}

export function mixedSecretRowKeys(
  rowProperties: Record<string, unknown> | undefined,
  resolvedChildParameters: Record<string, unknown>,
  tainted: ReadonlySet<string>
): Set<string> {
  const keys = new Set<string>();
  for (const [key, value] of Object.entries(
    nestedRowParametersByName(rowProperties?.['Parameters']) ?? {}
  )) {
    if (readsTainted(value, tainted)) keys.add(key);
  }
  for (const [key, value] of Object.entries(resolvedChildParameters)) {
    if (mixesDynamicReference(value)) keys.add(key);
  }
  return keys;
}

export function taintedNamesOf(
  template: CloudFormationTemplate,
  passed: Iterable<string> | undefined
): Set<string> {
  const tainted = new Set<string>(passed ?? []);
  const resources = recordOf(template.Resources as unknown);
  for (const [logicalId, raw] of Object.entries(resources)) {
    const resource = recordOf(raw);
    if (resource['Type'] !== NESTED_STACK_RESOURCE_TYPE) continue;
    const properties = recordOf(resource['Properties']);
    if (rowEntries(properties).some(([, value]) => templateMixesDynamicReference(value))) {
      tainted.add(logicalId);
    }
  }
  if (tainted.size === 0) return tainted;
  let grew = true;
  while (grew) {
    grew = false;
    for (const [logicalId, resource] of Object.entries(resources)) {
      if (tainted.has(logicalId)) continue;
      if (readsTainted(recordOf(resource)['Properties'], tainted)) {
        tainted.add(logicalId);
        grew = true;
      }
    }
  }
  return tainted;
}

export function mixedSecretTagKeys(
  rowProperties: Record<string, unknown> | undefined,
  resolvedTags: Readonly<Record<string, string>> | undefined,
  tainted: ReadonlySet<string>,
  inherited: ReadonlySet<string> | undefined
): Set<string> {
  const keys = new Set<string>(inherited ?? []);
  const tags = rowProperties?.['Tags'];
  const pairs: Array<[unknown, unknown]> = Array.isArray(tags)
    ? (tags as unknown[]).map((tag) => [recordOf(tag)['Key'], recordOf(tag)['Value']])
    : Object.entries(recordOf(tags));
  const derived = (node: unknown): boolean =>
    templateMixesDynamicReference(node) || readsTainted(node, tainted);
  for (const [key, value] of pairs) {
    if (typeof key === 'string' ? mixesDynamicReference(key) : derived(key)) {
      keys.add(ANY_TAG_KEY).add(TAG_KEYS_TAINTED);
    } else if (derived(value)) {
      keys.add(typeof key === 'string' ? key : ANY_TAG_KEY);
    }
  }
  for (const [key, value] of Object.entries(resolvedTags ?? {})) {
    if (mixesDynamicReference(key)) keys.add(ANY_TAG_KEY).add(TAG_KEYS_TAINTED);
    else if (mixesDynamicReference(value)) keys.add(key);
  }
  return keys;
}

function maskTagValues(value: unknown, keys: ReadonlySet<string>, isMap: boolean): unknown {
  const named = (key: unknown): boolean =>
    keys.has(ANY_TAG_KEY) || (typeof key === 'string' && keys.has(key));
  if (Array.isArray(value)) {
    const shown = value.map((element: unknown) => maskTagValues(element, keys, false));
    return shown.every((element, index) => element === value[index]) ? value : shown;
  }
  if (!isRecord(value)) return value;
  const isEntry = Object.hasOwn(value, 'Key') && Object.hasOwn(value, 'Value');
  if (!isEntry && isMap && keys.has(TAG_KEYS_TAINTED)) return SECRET_MASK;
  let changed = false;
  const shown: Record<string, unknown> = {};
  for (const [key, leaf] of Object.entries(value)) {
    let next: unknown;
    if (isEntry && key === 'Key' && keys.has(TAG_KEYS_TAINTED)) next = SECRET_MASK;
    else if (isEntry && key === 'Value' && named(value['Key'])) next = SECRET_MASK;
    else if (isMap && named(key) && !isRecord(leaf) && !Array.isArray(leaf)) next = SECRET_MASK;
    else next = maskTagValues(leaf, keys, /tag/i.test(key));
    if (next !== leaf) changed = true;
    shown[key] = next;
  }
  return changed ? shown : value;
}

function maskTagProperty(change: PropertyChange, keys: ReadonlySet<string>): PropertyChange {
  if (keys.size === 0 || !/tag/i.test(change.path)) return change;
  const next: PropertyChange = { ...change };
  let changed = false;
  for (const side of SIDES) {
    if (!Object.prototype.hasOwnProperty.call(change, side) || change[side] === undefined) continue;
    const shown = maskTagValues(change[side], keys, true);
    if (shown !== change[side]) {
      next[side] = shown;
      changed = true;
    }
  }
  return changed ? next : change;
}

function labelledWhenMaskedAlike(real: PropertyChange, shown: PropertyChange): PropertyChange {
  const alike = (change: PropertyChange): boolean =>
    JSON.stringify(change.oldValue) === JSON.stringify(change.newValue);
  return alike(shown) && !alike(real) ? { ...shown, maskedExpressionChanged: true } : shown;
}

function maskedSides(change: PropertyChange): PropertyChange {
  const masked: PropertyChange = { ...change };
  if (masked.oldValue !== undefined) masked.oldValue = SECRET_MASK;
  if (masked.newValue !== undefined) masked.newValue = SECRET_MASK;
  if (masked.newValueTemplate !== undefined) masked.newValueTemplate = SECRET_MASK;
  return masked;
}

function maskParameterKeys(
  side: Record<string, unknown>,
  flagged: ReadonlySet<string>
): Record<string, unknown> {
  let changed = false;
  const shown: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(side)) {
    if (!isMaskLeaf(value) && flagged.has(key)) {
      shown[key] = SECRET_MASK;
      changed = true;
    } else {
      shown[key] = value;
    }
  }
  return changed ? shown : side;
}

/**
 * Any mixed side flags the key: a legacy record's old side may hold plaintext with no reference
 * left.
 */
function maskRowParameters(
  change: PropertyChange,
  templateValue: unknown,
  tainted: ReadonlySet<string>
): PropertyChange {
  const present = SIDES.filter(
    (side) => Object.prototype.hasOwnProperty.call(change, side) && change[side] !== undefined
  );
  if (
    ((!isRecord(templateValue) || isIntrinsic(templateValue)) &&
      readsTainted(templateValue, tainted)) ||
    present.some((side) => !isRecord(change[side]) && holdsMixedDynamicReference(change[side]))
  ) {
    return maskedSides(change);
  }
  const raw = recordOf(templateValue);
  const flagged = new Set<string>();
  for (const [key, value] of Object.entries(raw)) {
    if (readsTainted(value, tainted)) flagged.add(key);
  }
  for (const side of present) {
    for (const [key, value] of Object.entries(recordOf(change[side]))) {
      if (holdsMixedDynamicReference(value)) flagged.add(key);
    }
  }
  if (flagged.size === 0) return change;
  const next: PropertyChange = { ...change };
  let changed = false;
  for (const side of present) {
    const value = change[side];
    if (!isRecord(value)) continue;
    const shown = maskParameterKeys(value, flagged);
    if (shown !== value) {
      next[side] = shown;
      changed = true;
    }
  }
  return changed ? next : change;
}

export function maskPassedSecretChanges(
  changes: Map<string, ResourceChange>,
  template: CloudFormationTemplate,
  tainted: ReadonlySet<string>,
  tagKeys: ReadonlySet<string> = new Set()
): Map<string, ResourceChange> {
  const resources = recordOf(template.Resources as unknown);
  let anyChanged = false;
  const shown = new Map<string, ResourceChange>();
  for (const [logicalId, change] of changes) {
    const resource = recordOf(
      Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined
    );
    const properties = recordOf(resource['Properties']);
    const isNestedRow =
      change.resourceType === NESTED_STACK_RESOURCE_TYPE ||
      resource['Type'] === NESTED_STACK_RESOURCE_TYPE;
    let changed = false;
    const propertyChanges = change.propertyChanges?.map((propertyChange): PropertyChange => {
      const templateValue = Object.hasOwn(properties, propertyChange.path)
        ? properties[propertyChange.path]
        : undefined;
      const next =
        isNestedRow && propertyChange.path === 'Parameters'
          ? maskRowParameters(propertyChange, templateValue, tainted)
          : readsTainted(templateValue, tainted) ||
              (isNestedRow &&
                SIDES.some((side) => holdsMixedDynamicReference(propertyChange[side])))
            ? maskedSides(propertyChange)
            : maskTagProperty(propertyChange, tagKeys);
      if (next === propertyChange) return next;
      changed = true;
      return labelledWhenMaskedAlike(propertyChange, next);
    });
    if (changed && propertyChanges !== undefined) {
      anyChanged = true;
      shown.set(logicalId, { ...change, propertyChanges });
    } else {
      shown.set(logicalId, change);
    }
  }
  return anyChanged ? shown : changes;
}

export function maskPassedSecretOutputs(
  outputChanges: OutputChange[],
  template: CloudFormationTemplate,
  tainted: ReadonlySet<string>
): OutputChange[] {
  if (tainted.size === 0 || outputChanges.length === 0) return outputChanges;
  const outputs = recordOf(template.Outputs as unknown);
  const taintedValues = new Set<string>();
  let taintedExportValue = false;
  let taintedExportName = false;
  for (const [name, rawOutput] of Object.entries(outputs)) {
    const output = recordOf(rawOutput);
    const exported = isRecord(output['Export']) ? output['Export'] : undefined;
    if (readsTainted(output['Value'], tainted)) {
      taintedValues.add(name);
      if (exported !== undefined) taintedExportValue = true;
    }
    if (exported !== undefined && readsTainted(exported['Name'], tainted)) taintedExportName = true;
  }
  let anyChanged = false;
  const shown = outputChanges.map((change): OutputChange => {
    const maskValues =
      (Object.hasOwn(outputs, change.name) && taintedValues.has(change.name)) ||
      (change.isExport && taintedExportValue);
    const withholdName = change.isExport && taintedExportName;
    if (!maskValues && !withholdName) return change;
    const next: OutputChange = { ...change };
    if (maskValues) {
      if (next.oldValue !== undefined) next.oldValue = SECRET_MASK;
      if (next.newValue !== undefined) next.newValue = SECRET_MASK;
    }
    if (withholdName) next.nameDisplay = { kind: 'withheld' };
    anyChanged = true;
    return next;
  });
  return anyChanged ? shown : outputChanges;
}

export function calculatorMaskingPassedSecretLines(
  calculator: DiffCalculator,
  template: CloudFormationTemplate,
  tainted: ReadonlySet<string>
): DiffCalculator {
  if (tainted.size === 0) return calculator;
  const prefixes: string[] = [];
  for (const rawResource of Object.values(recordOf(template.Resources as unknown))) {
    const resource = recordOf(rawResource);
    if (typeof resource['Type'] !== 'string') continue;
    for (const [key, value] of Object.entries(recordOf(resource['Properties']))) {
      if (readsTainted(value, tainted)) {
        prefixes.push(`Property ${key} of ${resource['Type']} requires replacement (from `);
      }
    }
  }
  if (prefixes.length === 0) return calculator;
  const inner = calculator.logger;
  const logger = Object.create(inner) as typeof inner;
  logger.debug = (message: string, ...args: unknown[]): void => {
    const prefix = prefixes.find((candidate) => message.startsWith(candidate));
    inner.debug(
      prefix === undefined ? message : `${prefix}${SECRET_MASK} to ${SECRET_MASK})`,
      ...args
    );
  };
  const wrapped = Object.create(calculator) as DiffCalculator;
  Object.defineProperty(wrapped, 'logger', { value: logger, enumerable: true });
  return wrapped;
}

export function recordedValuesOf(
  resources: Readonly<Record<string, ResourceState>>,
  tainted: ReadonlySet<string>
): RecordedSecretValues {
  const needles: RecordedSecretValues = new Map();
  for (const name of tainted) {
    const record = Object.hasOwn(resources, name) ? resources[name] : undefined;
    if (record === undefined) continue;
    const pending: unknown[] = [record.physicalId, record.attributes];
    const seen = new Set<object>();
    while (pending.length > 0) {
      const next = pending.pop();
      if (typeof next === 'string') {
        if (next.length > 0 && !isMaskLeaf(next)) recordLogOnlyValue(needles, next);
      } else if (next !== null && typeof next === 'object' && !seen.has(next)) {
        seen.add(next);
        pending.push(...Object.values(next));
      }
    }
  }
  return needles;
}

/** Keep the verdict and a non-empty `rendered`: `--fail-on` and the counts depend on them. */
export function securityDiffWithPassedSecretWithheld(
  securityDiff: StackDiffResult['securityDiff'],
  changes: ReadonlyMap<string, ResourceChange>,
  template: CloudFormationTemplate,
  tainted: ReadonlySet<string>
): StackDiffResult['securityDiff'] {
  const resources = recordOf(template.Resources as unknown);
  const touched = [...changes.values()].some((change) => {
    if (change.changeType === 'NO_CHANGE' || !tainted.has(change.logicalId)) return false;
    const properties = recordOf(
      recordOf(
        Object.hasOwn(resources, change.logicalId) ? resources[change.logicalId] : undefined
      )['Properties']
    );
    return (change.propertyChanges ?? []).some(
      (propertyChange) =>
        isScrutinizedProperty(change.resourceType, propertyChange.path) &&
        Object.hasOwn(properties, propertyChange.path) &&
        readsTainted(properties[propertyChange.path], tainted)
    );
  });
  if (!touched) return securityDiff;
  return async (allowance) => {
    const shown = await securityDiff(allowance);
    if (shown.rendered === '') return shown;
    return { ...shown, rendered: SECURITY_TABLE_WITHHELD };
  };
}

export const SECURITY_TABLE_WITHHELD =
  'IAM / security-group changes found; their table is withheld because this stack ' +
  'reads a parameter passed with a secret dynamic reference (go-to-k/cdkd#7068).';

export function maskPassedSecretReasons(
  reasons: string[],
  template: CloudFormationTemplate,
  tainted: ReadonlySet<string>,
  orphans: unknown
): string[] {
  if (tainted.size === 0 || reasons.length === 0) return reasons;
  const resources = recordOf(template.Resources as unknown);
  const tokenPrefixes: string[] = [];
  for (const logicalId of tainted) {
    if (!Object.hasOwn(resources, logicalId)) continue;
    const properties = recordOf(recordOf(resources[logicalId])['Properties']);
    if (readsTainted(properties['ServiceToken'], tainted)) {
      tokenPrefixes.push(`${displayIdent(logicalId)}: ServiceToken changes to `);
    }
  }
  const shownIds: string[] = [];
  for (const orphan of Array.isArray(orphans) ? (orphans as unknown[]) : []) {
    const entry = recordOf(orphan);
    const record = recordOf(entry['state']);
    if (typeof entry['logicalId'] !== 'string' || !tainted.has(entry['logicalId'])) continue;
    if (typeof record['physicalId'] !== 'string' || record['physicalId'] === '') continue;
    shownIds.push(
      displaySafe(String(displayPhysicalId(record['resourceType'], record['physicalId'])))
    );
  }
  let changed = false;
  const shown = reasons.map((reason) => {
    let next = reason;
    const prefix = tokenPrefixes.find((candidate) => next.startsWith(candidate));
    const end = next.indexOf(SERVICE_TOKEN_REASON_TAIL);
    if (prefix !== undefined && end > prefix.length) {
      next = `${prefix}${SECRET_MASK}${next.slice(end)}`;
    }
    for (const id of shownIds) next = next.split(id).join(SECRET_MASK);
    if (next !== reason) changed = true;
    return next;
  });
  return changed ? shown : reasons;
}

/** Must match the refusal text in `custom-resource-service-token.ts`. */
const SERVICE_TOKEN_REASON_TAIL = ', away from the handler its record names.';
