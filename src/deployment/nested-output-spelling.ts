import { subVariableText } from '../utils/json-text-mark.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { boundParameterText } from '../utils/parameter-types.js';
import type {
  ChildTemplateLoader,
  NestedTemplate,
} from './masked-property-fingerprints/input-walk.js';
import {
  inheritedParameterExpression,
  isSameGenerationBag,
  isSingleDynamicReferenceToken,
  type RecordedSecretValues,
  redactForState,
} from './secret-redaction.js';
import { cutParametersInScope } from './secret-redaction/cut-parameter-scope.js';
import { cutSecretParameters } from './secret-redaction/nested-stack/parameter-tables.js';
import { mapReadClass } from './masked-property-fingerprints/input-walk.js';
import { declaresNoEcho } from './noecho-declared.js';
import { dynamicReferenceSpans } from './secret-redaction/redact-path/reference-tokens.js';
import { isWrittenFromDeployedTemplate } from './masked-property-fingerprints.js';
import { nestedRowParametersByName } from './secret-redaction/nested-row-parameters.js';
import { holdsMaskLeaf, mentionsDynamicReference } from './secret-redaction/recorded-secrecy.js';
import { isCustomResourceType } from './secret-redaction/secret-attribute-keys.js';
import { NESTED_STACK_RESOURCE_TYPE } from './rollback-executor/types.js';

const OUTPUT_PREFIX = 'Outputs.';
const CREDENTIAL_ATTRIBUTE = /secret|password|token|credential|api_?key/i;
const MAX_DEPTH = 32;
const MAX_PARTS = 10_000;

/** Text no secret can reach: a resource's own name or attribute, a value picked from plain ones. */
const GAP = Symbol('gap');
type Parts = ReadonlyArray<string | typeof GAP>;

interface Scope {
  readonly entry: Pick<NestedTemplate, 'template' | 'childTemplate'>;
  /** `undefined`: the text cannot be told, so nothing that reads it can. */
  readonly passed: (name: string) => Parts | undefined;
  readonly names: ReadonlySet<string>;
  readonly depth: number;
  readonly budget: { left: number };
}

/** The stack being deployed: its template, and what its own parent passed it. */
export interface OwnStack {
  readonly template: CloudFormationTemplate;
  readonly childTemplate: ChildTemplateLoader;
  readonly inherited: RecordedSecretValues | undefined;
  readonly parameters: Readonly<Record<string, unknown>> | undefined;
}

export interface NestedRow {
  readonly logicalId: string;
  readonly record: ResourceState;
  /** The recorded `Parameters`, each secret as its reference. */
  readonly parameters: unknown;
}

/**
 * Whether a nested stack's recorded output is the child's `Value` over what the row passes it,
 * each secret as its whole reference. False for a piece cut out of a secret and for the plaintext
 * an older cdkd recorded, both of which can stand beside another part's reference.
 */
export function spellsWholeReferences(
  own: OwnStack,
  row: NestedRow,
  attribute: string,
  text: string
): boolean {
  const { record, logicalId } = row;
  if (record.wholeReferenceOutputs?.includes(attribute)) return true;
  const named: unknown = record.secretNamedAttributes;
  if (!Array.isArray(named) || named.includes(attribute)) return false;
  if (!attribute.startsWith(OUTPUT_PREFIX)) return false;
  const recorded = recordOf(row.parameters);
  // Another template may have made a text this run did not write: guess no part of it.
  const told = (parts: Parts | undefined): parts is Parts =>
    parts !== undefined && (!parts.includes(GAP) || writtenThisRun(record));
  const parts = attributeParts(`${logicalId}.${attribute}`, ownScope(own), (name, passed) => {
    const value = boundText(recorded[name]);
    return value !== undefined && told(passed) && matches(trimmed(passed), value)
      ? [value]
      : undefined;
  });
  return told(parts) && matches(parts, text);
}

/** Whether a value of this stack holds no piece of a secret beside what it reads. */
export function carriesWholeSecrets(own: OwnStack, value: unknown): boolean {
  return partsOf(value, ownScope(own)) !== undefined;
}

/** The outputs of a nested stack's saved row that hold text around a secret's whole reference. */
export function wholeReferenceOutputsOf(own: () => OwnStack, row: NestedRow): string[] {
  return Object.entries(row.record.attributes ?? {}).flatMap(([attribute, text]) =>
    typeof text === 'string' &&
    mentionsDynamicReference(text) &&
    !isSingleDynamicReferenceToken(text) &&
    spellsWholeReferences(own(), row, attribute, text)
      ? [attribute]
      : []
  );
}

export function writtenThisRun(record: ResourceState): boolean {
  return isSameGenerationBag(record.properties) || isWrittenFromDeployedTemplate(record.properties);
}

function ownScope(own: OwnStack): Scope {
  const given = own.parameters ?? {};
  return {
    entry: { template: own.template, childTemplate: own.childTemplate },
    names: new Set(Object.keys(given)),
    passed: (name) => ownParameterParts(own.inherited, name, given[name]),
    depth: 0,
    budget: { left: MAX_PARTS },
  };
}

/** A text this stack's parent could not spell can hold a cut piece. */
function ownParameterParts(
  inherited: RecordedSecretValues | undefined,
  name: string,
  value: unknown
): Parts | undefined {
  if (inherited === undefined || typeof value !== 'string') return recordedText(value);
  const spelled = inheritedParameterExpression(inherited, name, value);
  if (spelled !== undefined) return recordedText(spelled);
  if (cutParametersInScope().has(name) || cutSecretParameters.get(inherited)?.has(name)) {
    return undefined;
  }
  const holds = redactForState(value, { provenance: 'value-scan', secrets: inherited }) !== value;
  return holds ? undefined : recordedText(value);
}

function boundText(value: unknown): string | undefined {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'string' || holdsMaskLeaf(value)) return undefined;
  return boundParameterText(value);
}

function recordedText(value: unknown): Parts | undefined {
  const text = boundText(value);
  return text === undefined ? undefined : [text];
}

function outputParts(name: string, scope: Scope): Parts | undefined {
  const outputs = recordOf(scope.entry.template.Outputs);
  if (!Object.hasOwn(outputs, name)) return undefined;
  return partsOf(recordOf(outputs[name])['Value'], scope);
}

function partsOf(node: unknown, scope: Scope): Parts | undefined {
  if (scope.depth > MAX_DEPTH || scope.budget.left-- <= 0) return undefined;
  if (typeof node === 'string') return [node];
  if (typeof node === 'number' || typeof node === 'boolean') return [String(node)];
  const record = recordOf(node);
  const keys = Object.keys(record);
  if (keys.length !== 1) return undefined;
  const key = keys[0]!;
  const argument = record[key];
  if (key === 'Ref') return typeof argument === 'string' ? refParts(argument, scope) : undefined;
  if (key === 'Fn::GetAtt') {
    const path = Array.isArray(argument) ? argument.join('.') : argument;
    return typeof path === 'string' ? attributeParts(path, scope) : undefined;
  }
  if (key === 'Fn::Join') {
    if (!Array.isArray(argument)) return undefined;
    const [delimiter, items] = argument as unknown[];
    if (typeof delimiter !== 'string' || !Array.isArray(items)) return undefined;
    return joined(
      items.flatMap((item, i) => [
        ...(i === 0 ? [] : [[delimiter] as Parts]),
        partsOf(item, scope),
      ]),
      scope
    );
  }
  if (key === 'Fn::Sub') return subParts(argument, scope);
  return readsNoSecret(record, scope) ? [GAP] : undefined;
}

function joined(all: ReadonlyArray<Parts | undefined>, scope: Scope): Parts | undefined {
  const out: Array<string | typeof GAP> = [];
  for (const parts of all) {
    if (parts === undefined || (scope.budget.left -= parts.length) < 0) return undefined;
    for (const part of parts) out.push(part);
  }
  return out;
}

function subParts(argument: unknown, scope: Scope): Parts | undefined {
  const [text, given] = Array.isArray(argument) ? (argument as unknown[]) : [argument, {}];
  if (typeof text !== 'string') return undefined;
  const variables = recordOf(given);
  const all: Array<Parts | undefined> = [];
  let cursor = 0;
  for (const match of text.matchAll(/\$\{(!)?([^}]*)\}/g)) {
    all.push([text.slice(cursor, match.index)]);
    cursor = match.index + match[0].length;
    const name = match[2]!;
    if (match[1] !== undefined) all.push([`\${${name}}`]);
    else if (Object.hasOwn(variables, name)) {
      all.push(
        partsOf(variables[name], scope)?.map((part) =>
          part === GAP ? part : subVariableText(name, part)
        )
      );
    } else all.push(name.includes('.') ? attributeParts(name, scope) : refParts(name, scope));
  }
  all.push([text.slice(cursor)]);
  return joined(all, scope);
}

function refParts(name: string, scope: Scope): Parts | undefined {
  const declared = recordOf(scope.entry.template.Parameters);
  if (!Object.hasOwn(declared, name)) return [GAP];
  const { Type: type, Default: fallback } = recordOf(declared[name]);
  if (declaresNoEcho(declared[name])) return undefined;
  if (typeof type === 'string' && type.includes('List')) return undefined;
  const parts = scope.names.has(name) ? scope.passed(name) : recordedText(fallback);
  if (typeof type !== 'string' || !type.startsWith('AWS::SSM::Parameter::')) return parts;
  // The parameter names a public one: its value is in no template.
  return parts !== undefined && isPlain(parts) ? [GAP] : undefined;
}

function attributeParts(
  path: string,
  scope: Scope,
  bound: (name: string, passed: Parts | undefined) => Parts | undefined = (_name, passed) => passed
): Parts | undefined {
  const dot = path.indexOf('.');
  const id = path.slice(0, dot);
  const attribute = path.slice(dot + 1);
  const resources = recordOf(scope.entry.template.Resources);
  if (dot < 0 || !Object.hasOwn(resources, id)) return undefined;
  const { Type: type, Properties: given } = recordOf(resources[id]);
  // A custom resource can answer any part of what it is sent.
  if (isCustomResourceType(type)) return undefined;
  const properties = recordOf(given);
  if (type === NESTED_STACK_RESOURCE_TYPE && attribute.startsWith(OUTPUT_PREFIX)) {
    const child = scope.entry.childTemplate(id);
    const passed = nestedRowParametersByName(properties['Parameters'] ?? {});
    if (child === undefined || passed === undefined) return undefined;
    return outputParts(attribute.slice(OUTPUT_PREFIX.length), {
      entry: child,
      names: new Set(Object.keys(passed)),
      passed: (name) => bound(name, partsOf(passed[name], scope)),
      depth: scope.depth + 1,
      budget: scope.budget,
    });
  }
  // A credential AWS minted, or an output of a product, which can echo what it was sent.
  if (CREDENTIAL_ATTRIBUTE.test(attribute) || attribute.startsWith(OUTPUT_PREFIX)) return undefined;
  // An attribute that answers a property answers its text.
  const property = attribute.split('.')[0]!;
  return Object.hasOwn(properties, property) ? partsOf(properties[property], scope) : [GAP];
}

const isPlain = (parts: Parts): boolean =>
  parts.every((part) => part === GAP || !mentionsDynamicReference(part));

function readsNoSecret(node: unknown, scope: Scope, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;
  if (typeof node === 'string') return !mentionsDynamicReference(node);
  if (Array.isArray(node)) return node.every((item) => readsNoSecret(item, scope, depth + 1));
  if (node === null || typeof node !== 'object') return true;
  return Object.entries(node).every(([key, inner]) => {
    if (key === 'Fn::ImportValue' || key === 'Fn::GetStackOutput') return false;
    if (key === 'Fn::FindInMap' && mapReadClass(inner, scope.entry.template) !== 'clean') {
      return false;
    }
    if (key === 'Ref' || key === 'Fn::GetAtt' || key === 'Fn::Sub') {
      const parts = partsOf({ [key]: inner }, scope);
      return parts !== undefined && isPlain(parts);
    }
    return readsNoSecret(inner, scope, depth + 1);
  });
}

/** What each nested stack's row holds. Can hold a secret an older cdkd recorded: compare only. */
export function nestedOutputsOf(
  resources: Readonly<Record<string, ResourceState>>
): Map<string, Readonly<Record<string, unknown>>> {
  return new Map(
    Object.entries(resources).flatMap(([id, row]) =>
      // A malformed record is refused later, with its cause.
      row?.resourceType === NESTED_STACK_RESOURCE_TYPE && row.attributes !== undefined
        ? [[id, { ...row.attributes }] as const]
        : []
    )
  );
}

/**
 * Whether an output's text changed. False where it gained a reference: an older cdkd recorded some
 * secrets beside a reference as their values.
 */
export function outputTextChanged(before: unknown, now: string): boolean {
  if (typeof before !== 'string' || !mentionsDynamicReference(before)) return false;
  if (dynamicReferenceSpans(before).length < dynamicReferenceSpans(now).length) return false;
  return withoutReferencePadding(before) !== withoutReferencePadding(now);
}

/** A parameter keeps a secret's edge whitespace beside the reference, or drops it. */
function withoutReferencePadding(text: string): string {
  let out = '';
  let cursor = 0;
  for (const { start, end } of dynamicReferenceSpans(text)) {
    const between = text.slice(cursor, start).trimEnd();
    out += (cursor === 0 ? between : between.trimStart()) + text.slice(start, end);
    cursor = end;
  }
  const rest = text.slice(cursor);
  return out + (cursor === 0 ? rest : rest.trimStart());
}

/** A parameter is bound without its edge whitespace. */
function trimmed(parts: Parts): Parts {
  const out = [...parts];
  if (typeof out[0] === 'string') out[0] = out[0].trimStart();
  const last = out.length - 1;
  if (typeof out[last] === 'string') out[last] = out[last].trimEnd();
  return out;
}

function matches(parts: Parts, recorded: string): boolean {
  const text = withoutReferencePadding(recorded);
  const literals: string[] = [''];
  for (const part of parts) {
    if (part === GAP) literals.push('');
    else literals[literals.length - 1] += part;
  }
  for (const [i, literal] of literals.entries()) literals[i] = withoutReferencePadding(literal);
  if (literals.length === 1) return text === literals[0];
  const last = literals.pop()!;
  const first = literals.shift()!;
  if (!text.startsWith(first)) return false;
  let cursor = first.length;
  for (const literal of literals) {
    const at = text.indexOf(literal, cursor);
    if (at < 0) return false;
    cursor = at + literal.length;
  }
  return text.length - last.length >= cursor && text.endsWith(last);
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
