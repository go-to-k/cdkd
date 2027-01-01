import { subVariableText } from '../../../utils/json-text-mark.js';
import { mentionsDynamicReference } from '../recorded-secrecy.js';
import { resolvedPlaintextOf, type RecordedSecretValues } from '../pairs.js';
import { isPlainObject } from '../rules.js';
import { redactForState } from '../context.js';
import { literalTextHoldsSubFloorSecret, rendersLiteralTo } from '../positions.js';
import { dynamicReferenceSpans, deepEqualJsonValue } from '../redact-path.js';
import { spanNamesResolvableService } from '../anchors.js';
import { takenIfBranchOf } from '../resolver-outcomes.js';
import {
  inheritedParameterReads,
  persistedInheritedParameterValue,
} from './inherited-parameters.js';
import { type ParameterBinding, REREAD_TRIGGERS, pseudoBindingOf } from './pseudo-parameters.js';
import { carriesChildOnlyPlaintext } from './child-only-plaintext.js';

const MAX_REREAD_DEPTH = 16;
const MAX_REREAD_CONDITIONS = 4;
const REREAD_NO_VALUE: unique symbol = Symbol('cdkd.reread.no-value');

/**
 * Keep resolved tokens whole (they contain `:`); token text the real pass treats as plain text
 * must still be split.
 */
export function splitOutsideDynamicReferences(
  text: string,
  delimiter: string,
  standsForSecret: (token: string) => boolean
): string[] {
  if (delimiter === '') return text.split(delimiter);
  const spans = dynamicReferenceSpans(text).filter((span) => {
    const token = text.slice(span.start, span.end);
    return spanNamesResolvableService(token) && standsForSecret(token);
  });
  if (spans.length === 0) return text.split(delimiter);
  const pieces: string[] = [];
  let cursor = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf(delimiter, from);
    if (at === -1) break;
    const end = at + delimiter.length;
    const token = spans.find((span) => span.start < end && at < span.end);
    if (token !== undefined) {
      from = token.end;
      continue;
    }
    pieces.push(text.slice(cursor, at));
    cursor = end;
    from = end;
  }
  pieces.push(text.slice(cursor));
  return pieces;
}

/**
 * A row only passing an ancestor's secret on records no pair, so a bag entry spelling the token
 * also counts.
 */
export function standsForInheritedSecret(
  parentSecrets: RecordedSecretValues | undefined,
  token: string
): boolean {
  if (parentSecrets === undefined) return false;
  if (resolvedPlaintextOf(parentSecrets, token) !== undefined) return true;
  for (const expression of parentSecrets.values()) if (expression === token) return true;
  return false;
}

const plainSplit = (text: string, delimiter: string): string[] => text.split(delimiter);

type IfBranchChoice = (condition: string, node: object) => boolean | undefined;

function evaluatePureRead(
  node: unknown,
  bind: ParameterBinding,
  pseudo: ParameterBinding,
  split: (text: string, delimiter: string) => string[],
  choose: IfBranchChoice,
  depth = 0
): { value: unknown } | undefined {
  if (depth > MAX_REREAD_DEPTH) return undefined;
  const evaluate = (child: unknown): { value: unknown } | undefined =>
    evaluatePureRead(child, bind, pseudo, split, choose, depth + 1);
  if (typeof node === 'string') return mentionsDynamicReference(node) ? undefined : { value: node };
  if (Array.isArray(node)) {
    const out: unknown[] = [];
    for (const element of node) {
      const evaluated = evaluate(element);
      if (evaluated === undefined || evaluated.value === REREAD_NO_VALUE) return undefined;
      out.push(evaluated.value);
    }
    return { value: out };
  }
  if (!isPlainObject(node)) return undefined;
  const keys = Object.keys(node);
  if (keys.length !== 1) return undefined;
  const key = keys[0]!;
  const args = node[key];
  if (key === 'Ref') {
    if (args === 'AWS::NoValue') return { value: REREAD_NO_VALUE };
    return typeof args === 'string' ? bindReadName(args, bind, pseudo) : undefined;
  }
  if (key === 'Fn::If') {
    if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string') return undefined;
    const tookTrue = choose(args[0], node);
    if (tookTrue === undefined) return undefined;
    return evaluate(tookTrue ? args[1] : args[2]);
  }
  if (key === 'Fn::Sub') return evaluatePureSub(args, bind, pseudo, evaluate);
  if (!Array.isArray(args) || args.length !== 2) return undefined;
  if (key === 'Fn::Select') {
    // Keep in step with `selectIndexPosition` (`intrinsic-resolver/context/refusals.ts`).
    const index = args[0];
    const position =
      typeof index === 'number'
        ? index
        : typeof index === 'string' && /^(0|[1-9][0-9]*)$/.test(index)
          ? Number(index)
          : undefined;
    if (position === undefined || !Number.isSafeInteger(position) || position < 0) return undefined;
    const list = evaluate(args[1]);
    if (list === undefined || !Array.isArray(list.value) || position >= list.value.length) {
      return undefined;
    }
    return { value: list.value[position] };
  }
  const delimiter = args[0];
  if (typeof delimiter !== 'string') return undefined;
  if (key === 'Fn::Split') {
    const value = evaluate(args[1]);
    if (value === undefined || typeof value.value !== 'string') return undefined;
    return { value: split(value.value, delimiter) };
  }
  if (key === 'Fn::Join') {
    const parts = evaluate(args[1]);
    if (parts === undefined || !Array.isArray(parts.value)) return undefined;
    if (!parts.value.every((part) => typeof part === 'string')) return undefined;
    return { value: parts.value.join(delimiter) };
  }
  return undefined;
}

function evaluatePureSub(
  args: unknown,
  bind: ParameterBinding,
  pseudo: ParameterBinding,
  evaluate: (child: unknown) => { value: unknown } | undefined
): { value: unknown } | undefined {
  const [text, variables] =
    typeof args === 'string'
      ? [args, {}]
      : Array.isArray(args) && args.length === 2
        ? [args[0], args[1]]
        : [undefined, undefined];
  if (typeof text !== 'string' || mentionsDynamicReference(text) || !isPlainObject(variables)) {
    return undefined;
  }
  const bound = new Map<string, string>();
  for (const [name, variable] of Object.entries(variables)) {
    const evaluated = evaluate(variable);
    if (evaluated === undefined || typeof evaluated.value !== 'string') return undefined;
    bound.set(name, evaluated.value);
  }
  let out = '';
  let cursor = 0;
  for (const match of text.matchAll(/\$\{(!)?([^}]*)\}/g)) {
    const name = match[2] ?? '';
    let replacement: string;
    if (match[1] === '!') replacement = `\${${name}}`;
    else if (name === '') replacement = match[0];
    else if (bound.has(name)) replacement = subVariableText(name, bound.get(name)!);
    else {
      if (name.includes('.')) return undefined;
      const value = bindReadName(name, bind, pseudo);
      if (value === undefined || typeof value.value !== 'string') return undefined;
      replacement = value.value;
    }
    out += text.slice(cursor, match.index) + replacement;
    cursor = match.index + match[0].length;
  }
  return { value: out + text.slice(cursor) };
}

/**
 * An `AWS::` name that `bind` also answers refuses: `resolveRef` prefers the parameter,
 * `resolveSub` the pseudo parameter.
 */
function bindReadName(
  name: string,
  bind: ParameterBinding,
  pseudo: ParameterBinding
): { value: unknown } | undefined {
  if (!name.startsWith('AWS::')) return bind(name);
  return bind(name) === undefined ? pseudo(name) : undefined;
}

function collectRereadConditions(node: unknown, names: Set<string>, depth = 0): boolean {
  if (depth > MAX_REREAD_DEPTH) return false;
  if (Array.isArray(node)) {
    return node.every((element) => collectRereadConditions(element, names, depth + 1));
  }
  if (!isPlainObject(node)) return true;
  if (Object.hasOwn(node, 'Fn::If')) {
    const args = node['Fn::If'];
    if (!Array.isArray(args) || typeof args[0] !== 'string') return false;
    names.add(args[0]);
  }
  return Object.values(node).every((child) => collectRereadConditions(child, names, depth + 1));
}

function holdsRereadTrigger(node: unknown, depth = 0): boolean {
  if (depth > MAX_REREAD_DEPTH) return false;
  if (Array.isArray(node)) return node.some((element) => holdsRereadTrigger(element, depth + 1));
  if (!isPlainObject(node)) return false;
  return Object.entries(node).some(
    ([key, child]) => REREAD_TRIGGERS.has(key) || holdsRereadTrigger(child, depth + 1)
  );
}

function rendersReadTo(
  spelling: unknown,
  parentSecrets: RecordedSecretValues,
  value: unknown
): boolean {
  if (typeof spelling === 'string' && typeof value === 'string') {
    if (literalTextHoldsSubFloorSecret(spelling, parentSecrets)) return false;
    if (spelling === value)
      return (
        redactForState(spelling, { provenance: 'value-scan', secrets: parentSecrets }) === spelling
      );
    return rendersLiteralTo(spelling, parentSecrets, value);
  }
  if (Array.isArray(spelling) && Array.isArray(value) && spelling.length === value.length) {
    return spelling.every((element, i) => rendersReadTo(element, parentSecrets, value[i]));
  }
  return false;
}

interface ParameterReread {
  readonly resolved: unknown;
  readonly redacted: unknown;
}

const REREAD_UNBOUND: unique symbol = Symbol('cdkd.reread.unbound');

const REREAD_PARAMETER_FREE: unique symbol = Symbol('cdkd.reread.parameter-free');

type RereadOutcome =
  | ParameterReread
  | typeof REREAD_NO_VALUE
  | typeof REREAD_UNBOUND
  | typeof REREAD_PARAMETER_FREE
  | undefined;

function diffSideReading(
  bind: ParameterBinding,
  parentSecrets: RecordedSecretValues
): { bind: ParameterBinding; split: (text: string, delimiter: string) => string[] } {
  return {
    bind: (name) => {
      const bound = bind(name);
      return bound && { value: persistedInheritedParameterValue(parentSecrets, name, bound.value) };
    },
    split: (text, delimiter) =>
      splitOutsideDynamicReferences(text, delimiter, (token) =>
        standsForInheritedSecret(parentSecrets, token)
      ),
  };
}

function rereadUnder(
  source: unknown,
  bind: ParameterBinding,
  parentSecrets: RecordedSecretValues,
  choose: IfBranchChoice
): ParameterReread | typeof REREAD_NO_VALUE | undefined {
  const pseudo = pseudoBindingOf(parentSecrets);
  const resolved = evaluatePureRead(source, bind, pseudo, plainSplit, choose);
  if (resolved === undefined) return undefined;
  const diffSide = diffSideReading(bind, parentSecrets);
  const redacted = evaluatePureRead(source, diffSide.bind, pseudo, diffSide.split, choose);
  if (redacted === undefined) return undefined;
  if (resolved.value === REREAD_NO_VALUE || redacted.value === REREAD_NO_VALUE) {
    return resolved.value === redacted.value ? REREAD_NO_VALUE : undefined;
  }
  if (!rendersReadTo(redacted.value, parentSecrets, resolved.value)) return undefined;
  return { resolved: resolved.value, redacted: redacted.value };
}

/**
 * `{{resolve:` counts as a parameter: `cdkd scrub` records `Fn::If` branches on a copy, so the
 * persist walk finds none.
 */
function namesParameterOnBranches(
  node: unknown,
  choose: IfBranchChoice,
  isParameter: (name: string) => boolean,
  depth = 0
): boolean {
  if (depth > MAX_REREAD_DEPTH) return true;
  if (typeof node === 'string') return mentionsDynamicReference(node);
  if (Array.isArray(node)) {
    return node.some((element) =>
      namesParameterOnBranches(element, choose, isParameter, depth + 1)
    );
  }
  if (!isPlainObject(node)) return false;
  if (Object.hasOwn(node, 'Fn::If')) {
    const args = node['Fn::If'];
    if (Object.keys(node).length !== 1) return true;
    if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string') return true;
    const tookTrue = choose(args[0], node);
    if (tookTrue === undefined) return true;
    return namesParameterOnBranches(tookTrue ? args[1] : args[2], choose, isParameter, depth + 1);
  }
  if (typeof node['Ref'] === 'string' && isParameter(node['Ref'])) return true;
  const sub = node['Fn::Sub'];
  const text = typeof sub === 'string' ? sub : Array.isArray(sub) ? sub[0] : undefined;
  if (typeof text === 'string') {
    for (const match of text.matchAll(/\$\{([^}!][^}]*)\}/g)) {
      if (isParameter(match[1]!.trim()) || isParameter(match[1]!)) return true;
    }
  }
  return Object.values(node).some((child) =>
    namesParameterOnBranches(child, choose, isParameter, depth + 1)
  );
}

function rereadAssignments(
  source: unknown,
  bind: ParameterBinding,
  parentSecrets: RecordedSecretValues,
  untakenWhenUnbound: (name: string) => boolean = () => false,
  parameterFree?: (name: string) => boolean
): RereadOutcome[] | undefined {
  if (!holdsRereadTrigger(source)) return undefined;
  const conditions = new Set<string>();
  if (!collectRereadConditions(source, conditions)) return undefined;
  if (conditions.size > MAX_REREAD_CONDITIONS) return undefined;
  const names = [...conditions];
  const out: RereadOutcome[] = [];
  for (let assignment = 0; assignment < 2 ** names.length; assignment++) {
    const choose: IfBranchChoice = (condition) =>
      Math.floor(assignment / 2 ** names.indexOf(condition)) % 2 === 1;
    let unbound = false;
    const tracked: ParameterBinding = (name) => {
      const bound = bind(name);
      if (bound === undefined && untakenWhenUnbound(name)) unbound = true;
      return bound;
    };
    const reread = rereadUnder(source, tracked, parentSecrets, choose);
    if (unbound) out.push(REREAD_UNBOUND);
    else if (reread !== undefined) out.push(reread);
    else if (
      parameterFree !== undefined &&
      !namesParameterOnBranches(source, choose, parameterFree)
    ) {
      out.push(REREAD_PARAMETER_FREE);
    } else out.push(undefined);
  }
  return out;
}

export function rereadParameterExpression(
  source: unknown,
  bind: ParameterBinding,
  parentSecrets: RecordedSecretValues
): ParameterReread | undefined {
  const assignments = rereadAssignments(
    source,
    bind,
    parentSecrets,
    undefined,
    (name) => bind(name) !== undefined
  );
  if (
    assignments === undefined ||
    assignments.includes(undefined) ||
    assignments.includes(REREAD_UNBOUND)
  ) {
    return undefined;
  }
  return assignments.find(
    (entry): entry is ParameterReread =>
      entry !== undefined &&
      entry !== REREAD_NO_VALUE &&
      entry !== REREAD_UNBOUND &&
      entry !== REREAD_PARAMETER_FREE
  );
}

function ambiguousRereads(rereads: readonly ParameterReread[]): boolean {
  return rereads.some((a, i) =>
    rereads
      .slice(i + 1)
      .some(
        (b) =>
          deepEqualJsonValue(a.resolved, b.resolved) && !deepEqualJsonValue(a.redacted, b.redacted)
      )
  );
}

/**
 * Branch records are keyed by object: `source` must be the very object resolved into `secrets`,
 * not a structural copy.
 */
export function positionByParameterReread(
  bag: unknown,
  source: Record<string, unknown>,
  secrets: RecordedSecretValues
): unknown {
  const reads = inheritedParameterReads.get(secrets);
  if (reads === undefined || typeof reads === 'symbol') return undefined;
  if (typeof bag !== 'string' && !Array.isArray(bag)) return undefined;
  if (!holdsRereadTrigger(source)) return undefined;
  const bind: ParameterBinding = (name) =>
    reads.values.has(name) ? { value: reads.values.get(name) } : undefined;
  let unrecorded = false;
  const recorded = rereadUnder(source, bind, reads.parent, (_, node) => {
    const taken = takenIfBranchOf(secrets, node);
    if (taken === undefined) unrecorded = true;
    return taken;
  });
  let answer: unknown;
  if (!unrecorded) {
    // The save re-redacts this walk's own output, so an already persisted answer must also be
    // accepted.
    if (
      recorded === undefined ||
      recorded === REREAD_NO_VALUE ||
      (!deepEqualJsonValue(recorded.resolved, bag) && !deepEqualJsonValue(recorded.redacted, bag))
    ) {
      return undefined;
    }
    answer = recorded.redacted;
  } else {
    const declared = reads.declared;
    const assignments = rereadAssignments(
      source,
      bind,
      reads.parent,
      (name) => declared?.has(name) === true
    );
    if (assignments === undefined || assignments.includes(undefined)) return undefined;
    const matching = assignments.filter(
      (entry): entry is ParameterReread =>
        entry !== undefined &&
        entry !== REREAD_NO_VALUE &&
        entry !== REREAD_UNBOUND &&
        entry !== REREAD_PARAMETER_FREE &&
        deepEqualJsonValue(entry.resolved, bag)
    );
    if (matching.length === 0 || ambiguousRereads(matching)) return undefined;
    answer = matching[0]!.redacted;
  }
  if (carriesChildOnlyPlaintext(bag, secrets, reads.parent)) return undefined;
  if (!deepEqualJsonValue(redactForState(answer, { provenance: 'value-scan', secrets }), answer))
    return undefined;
  return answer;
}
