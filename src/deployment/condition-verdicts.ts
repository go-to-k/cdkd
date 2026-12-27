/**
 * Fingerprints and records must never include a resolved secret or a plain NoEcho value: a short
 * value's hash can be brute forced.
 */
import { createHash } from 'node:crypto';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { RecordedConditionVerdict, StackState } from '../types/state.js';
import { carriesDynamicReference } from './intrinsic-resolver/context.js';
import { coerceParameterTypedValue } from './intrinsic-resolver/support.js';
import { conditionsAssumedFalse } from './assumed-conditions.js';
import {
  DYNAMIC_REFERENCE_TOKEN_SCAN,
  printingCorpusOf,
  redactForState,
} from './secret-redaction.js';
import type { RecordedSecretValues } from './secret-redaction.js';
import { nullPrototypeRecord } from '../utils/own-keys.js';
import { boundParameterText } from '../utils/parameter-types.js';
import { declaresNoEcho } from './noecho-declared.js';

export type ConditionParameterInput =
  | { kind: 'token'; expression: string }
  | { kind: 'value'; value: unknown }
  | undefined;

export function conditionInputsFrom(args: {
  tokens: Readonly<Record<string, string>>;
  bound: Readonly<Record<string, unknown>>;
  unavailable?: ReadonlySet<string>;
}): (parameter: string) => ConditionParameterInput {
  return (parameter) => {
    if (args.unavailable?.has(parameter)) return undefined;
    if (Object.hasOwn(args.tokens, parameter)) {
      return { kind: 'token', expression: args.tokens[parameter]! };
    }
    if (Object.hasOwn(args.bound, parameter)) {
      return { kind: 'value', value: args.bound[parameter] };
    }
    return undefined;
  };
}

/** Bump when the fingerprint's input layout changes; this invalidates every record. */
const FINGERPRINT_LAYOUT = 1;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  const encoded = JSON.stringify(value);
  return encoded === undefined ? 'undefined' : encoded;
}

function walkModelledDefinition(
  value: unknown,
  declaredParameters: ReadonlySet<string>,
  parameters: Set<string>,
  conditions: Set<string>
): boolean {
  if (typeof value === 'string') return !carriesDynamicReference(value);
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  const [key] = keys as [string];
  const operand = value[key];
  switch (key) {
    case 'Ref':
      if (typeof operand !== 'string' || !declaredParameters.has(operand)) return false;
      parameters.add(operand);
      return true;
    case 'Condition':
      if (typeof operand !== 'string') return false;
      conditions.add(operand);
      return true;
    case 'Fn::Equals':
      return (
        Array.isArray(operand) &&
        operand.length === 2 &&
        operand.every((element) =>
          walkModelledDefinition(element, declaredParameters, parameters, conditions)
        )
      );
    case 'Fn::Not':
      return (
        Array.isArray(operand) &&
        operand.length === 1 &&
        walkModelledDefinition(operand[0], declaredParameters, parameters, conditions)
      );
    case 'Fn::And':
    case 'Fn::Or':
      return (
        Array.isArray(operand) &&
        operand.length >= 1 &&
        operand.every((element) =>
          walkModelledDefinition(element, declaredParameters, parameters, conditions)
        )
      );
    default:
      return false;
  }
}

export function conditionFingerprint(
  template: CloudFormationTemplate,
  name: string,
  inputOf: (parameter: string) => ConditionParameterInput
): { fingerprint: string; hasToken: boolean } | undefined {
  const definitions = template.Conditions;
  if (!isPlainObject(definitions)) return undefined;
  const declared = isPlainObject(template.Parameters) ? template.Parameters : {};
  const declaredNames = new Set(Object.keys(declared));

  const closure = nullPrototypeRecord<unknown>();
  const parameters = new Set<string>();
  const pending = [name];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (Object.hasOwn(closure, current)) continue;
    if (!Object.hasOwn(definitions, current)) return undefined;
    const definition = definitions[current];
    const referenced = new Set<string>();
    if (!walkModelledDefinition(definition, declaredNames, parameters, referenced)) {
      return undefined;
    }
    closure[current] = definition;
    for (const next of referenced) {
      if (next === name) return undefined;
      pending.push(next);
    }
  }

  const inputs = nullPrototypeRecord<unknown>();
  let hasToken = false;
  for (const parameter of parameters) {
    const definition = declared[parameter];
    const type = isPlainObject(definition) ? definition['Type'] : undefined;
    if (typeof type !== 'string') return undefined;
    const input = inputOf(parameter);
    if (input === undefined) return undefined;
    if (input.kind === 'token') {
      if (!carriesDynamicReference(input.expression)) return undefined;
      if (coerceParameterTypedValue(input.expression, type) !== input.expression) {
        return undefined;
      }
      inputs[parameter] = { token: input.expression };
      hasToken = true;
    } else {
      if (declaresNoEcho(definition)) return undefined;
      if (typeof input.value !== 'string') return undefined;
      if (carriesDynamicReference(input.value)) return undefined;
      const text = boundParameterText(input.value);
      if (coerceParameterTypedValue(text, type) !== text) return undefined;
      inputs[parameter] = { value: text };
    }
  }

  const digest = createHash('sha256')
    .update(canonicalJson({ layout: FINGERPRINT_LAYOUT, conditions: closure, parameters: inputs }))
    .digest('hex');
  return { fingerprint: `sha256:${digest}`, hasToken };
}

function collectIfConditionNames(
  value: unknown,
  names: Set<string>,
  conditions?: Readonly<Record<string, boolean>>
): void {
  if (Array.isArray(value)) {
    for (const element of value) collectIfConditionNames(element, names, conditions);
    return;
  }
  if (!isPlainObject(value)) return;
  const ifArgs = value['Fn::If'];
  if (Array.isArray(ifArgs) && typeof ifArgs[0] === 'string') {
    names.add(ifArgs[0]);
    if (conditions !== undefined && Object.hasOwn(conditions, ifArgs[0])) {
      collectIfConditionNames(conditions[ifArgs[0]] ? ifArgs[1] : ifArgs[2], names, conditions);
      return;
    }
  }
  for (const nested of Object.values(value)) collectIfConditionNames(nested, names, conditions);
}

export function conditionsReadByDiff(
  template: CloudFormationTemplate,
  conditions?: Readonly<Record<string, boolean>>
): Set<string> {
  const names = new Set<string>();
  for (const section of [template.Resources, template.Outputs] as unknown[]) {
    if (!isPlainObject(section)) continue;
    for (const entry of Object.values(section)) {
      if (!isPlainObject(entry)) continue;
      const gate = entry['Condition'];
      if (typeof gate === 'string') {
        names.add(gate);
        // Skip pruned entries: recording their verdicts would persist a bit that state does not
        // otherwise reveal.
        if (conditions !== undefined && Object.hasOwn(conditions, gate) && !conditions[gate]) {
          continue;
        }
      }
      collectIfConditionNames(entry, names, conditions);
    }
  }
  return names;
}

export function buildConditionVerdictRecord(
  template: CloudFormationTemplate,
  conditions: Record<string, boolean>,
  inputOf: (parameter: string) => ConditionParameterInput
): Record<string, RecordedConditionVerdict> | undefined {
  const assumed = conditionsAssumedFalse(conditions);
  const record = nullPrototypeRecord<RecordedConditionVerdict>();
  let any = false;
  for (const name of conditionsReadByDiff(template, conditions)) {
    if (!Object.hasOwn(conditions, name) || assumed.has(name)) continue;
    const verdict = conditions[name];
    if (typeof verdict !== 'boolean') continue;
    const fingerprinted = conditionFingerprint(template, name, inputOf);
    if (fingerprinted === undefined || !fingerprinted.hasToken) continue;
    record[name] = { verdict, fingerprint: fingerprinted.fingerprint };
    any = true;
  }
  return any ? record : undefined;
}

export function readRecordedConditionVerdicts(
  state: Pick<StackState, 'conditionVerdicts'> | undefined
): Record<string, RecordedConditionVerdict> {
  const read = nullPrototypeRecord<RecordedConditionVerdict>();
  const field: unknown = state?.conditionVerdicts;
  if (!isPlainObject(field)) return read;
  for (const name of Object.keys(field)) {
    const entry = field[name];
    if (
      isPlainObject(entry) &&
      typeof entry['verdict'] === 'boolean' &&
      typeof entry['fingerprint'] === 'string'
    ) {
      read[name] = { verdict: entry['verdict'], fingerprint: entry['fingerprint'] };
    }
  }
  return read;
}

/**
 * Over-mark as unavailable: a secret (even short or log-only) must never be hashed; over-marking
 * only costs the diff its FALSE fallback.
 */
export function deployConditionInputs(
  parameterValues: Readonly<Record<string, unknown>>,
  inheritedSecrets: RecordedSecretValues | undefined,
  shadowedBy: ReadonlySet<string> = new Set()
): { tokens: Record<string, string>; unavailable: Set<string> } {
  const tokens = nullPrototypeRecord<string>();
  const unavailable = new Set<string>();
  for (const name of Object.keys(parameterValues)) if (shadowedBy.has(name)) unavailable.add(name);
  if (inheritedSecrets === undefined) return { tokens, unavailable };
  const needles = [...printingCorpusOf(inheritedSecrets).keys()].filter((n) => n.length > 0);
  if (needles.length === 0) return { tokens, unavailable };
  const containsNeedle = (text: string): boolean => needles.some((n) => text.includes(n));
  for (const [name, value] of Object.entries(parameterValues)) {
    if (unavailable.has(name)) continue;
    if (typeof value !== 'string') {
      unavailable.add(name);
      continue;
    }
    const redacted: unknown = redactForState(value, {
      provenance: 'value-scan',
      secrets: inheritedSecrets,
    });
    if (!containsNeedle(value)) {
      if (redacted !== value) unavailable.add(name);
      continue;
    }
    if (
      typeof redacted === 'string' &&
      carriesDynamicReference(redacted) &&
      !containsNeedle(redacted.replace(DYNAMIC_REFERENCE_TOKEN_SCAN, ''))
    ) {
      tokens[name] = redacted;
    } else {
      unavailable.add(name);
    }
  }
  return { tokens, unavailable };
}

/**
 * Needed beyond the needle check: the inherited secret corpus can miss 1-3 character secrets
 * embedded in a parent-supplied value.
 */
export function parentSuppliedValues(
  template: CloudFormationTemplate,
  supplied: Readonly<Record<string, unknown>> | undefined,
  tokens: ReadonlySet<string>
): Set<string> {
  const names = new Set<string>();
  if (supplied === undefined) return names;
  const declared = isPlainObject(template.Parameters) ? template.Parameters : {};
  for (const [name, value] of Object.entries(supplied)) {
    if (tokens.has(name)) continue;
    const definition = declared[name];
    const fallback = isPlainObject(definition) ? definition['Default'] : undefined;
    if (fallback === undefined || boundTextOf(fallback) !== boundTextOf(value)) names.add(name);
  }
  return names;
}

function boundTextOf(value: unknown): string {
  if (typeof value === 'string') return boundParameterText(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value))
    return boundParameterText(value.map((item) => boundTextOf(item)).join(','));
  return JSON.stringify(value) ?? '';
}

export function conditionVerdictRecordsEqual(
  a: Readonly<Record<string, RecordedConditionVerdict>> | undefined,
  b: Readonly<Record<string, RecordedConditionVerdict>> | undefined
): boolean {
  const left = a ?? {};
  const right = b ?? {};
  const names = Object.keys(left);
  if (names.length !== Object.keys(right).length) return false;
  return names.every(
    (name) =>
      Object.hasOwn(right, name) &&
      left[name]!.verdict === right[name]!.verdict &&
      left[name]!.fingerprint === right[name]!.fingerprint
  );
}
