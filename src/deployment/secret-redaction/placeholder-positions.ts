import { isPlainObject, MIN_NEEDLE_LENGTH } from './rules.js';
import { type RecordedSecretValues, intrinsicLeafResolutionOf } from './pairs.js';
import { crossStackSourceKey, crossStackAssociations } from './cross-stack.js';
import { redactForState } from './context.js';
import { UNKNOWN_PART, joinPartLiteralText } from './positions.js';
import { certifiedExpressionForLeaf } from './certified-positions.js';
import { inheritedPseudoSpan, inheritedRenderedSpan } from './nested-stack.js';
import { keptJoinParts } from './resolver-outcomes.js';

type PlaceholderPart = string | { readonly key: string } | typeof UNKNOWN_PART;

function keyedPart(source: Record<string, unknown>): PlaceholderPart {
  const key = crossStackSourceKey(source);
  return key === undefined ? UNKNOWN_PART : { key };
}

/**
 * Bounds expansion: repeated bound Fn::Sub variables grow k^d and can overflow the stack after the
 * provider call.
 */
interface PlaceholderPartBudget {
  remaining: number;
  exhausted: boolean;
  readonly secrets: RecordedSecretValues;
}
const MAX_PLACEHOLDER_DEPTH = 8;

function pushPlaceholderPart(
  out: PlaceholderPart[],
  part: PlaceholderPart,
  budget: PlaceholderPartBudget
): void {
  if (budget.remaining <= 0) {
    budget.exhausted = true;
    return;
  }
  budget.remaining -= 1;
  out.push(part);
}

function appendValuePlaceholderParts(
  value: unknown,
  out: PlaceholderPart[],
  budget: PlaceholderPartBudget,
  depth: number
): void {
  if (budget.exhausted) return;
  const literal = joinPartLiteralText(value);
  if (literal !== undefined) return pushPlaceholderPart(out, literal, budget);
  if (isPlainObject(value) && Object.keys(value).length === 1) {
    const ref = value['Ref'];
    if (typeof ref === 'string' && ref !== '') {
      return pushPlaceholderPart(out, keyedPart({ Ref: ref }), budget);
    }
    if (depth >= MAX_PLACEHOLDER_DEPTH) {
      budget.exhausted = true;
      return;
    }
    if (appendParameterPlaceholderParts(value, out, budget, depth + 1)) return;
    return pushPlaceholderPart(out, keyedPart(value), budget);
  }
  pushPlaceholderPart(out, UNKNOWN_PART, budget);
}

function appendParameterPlaceholderParts(
  source: Record<string, unknown>,
  out: PlaceholderPart[],
  budget: PlaceholderPartBudget,
  depth: number
): boolean {
  const keys = Object.keys(source);
  if (keys.length !== 1) return false;
  const key = keys[0]!;

  if (key === 'Fn::Join') {
    const args = source[key];
    if (!Array.isArray(args) || args.length !== 2) return false;
    const [delimiter, parts] = args as [unknown, unknown];
    if (typeof delimiter !== 'string' || !Array.isArray(parts)) return false;
    const kept = keptJoinParts(budget.secrets, parts);
    for (let index = 0; index < kept.length && !budget.exhausted; index++) {
      if (index > 0) pushPlaceholderPart(out, delimiter, budget);
      appendValuePlaceholderParts(kept[index], out, budget, depth);
    }
    return true;
  }

  if (key === 'Fn::Sub') {
    const args = source[key];
    let template: unknown;
    let variables: Record<string, unknown> = {};
    if (typeof args === 'string') {
      template = args;
    } else if (Array.isArray(args) && args.length === 2 && isPlainObject(args[1])) {
      template = args[0];
      variables = args[1];
    } else {
      return false;
    }
    if (typeof template !== 'string') return false;
    let cursor = 0;
    for (const hit of template.matchAll(/\$\{(!)?([^}]*)\}/g)) {
      if (budget.exhausted) return true;
      pushPlaceholderPart(out, template.slice(cursor, hit.index), budget);
      cursor = hit.index + hit[0].length;
      const name = hit[2] ?? '';
      if (hit[1] === '!') pushPlaceholderPart(out, `\${${name}}`, budget);
      else if (name === '') pushPlaceholderPart(out, hit[0], budget);
      else if (Object.hasOwn(variables, name)) {
        appendValuePlaceholderParts(variables[name], out, budget, depth);
      } else if (name.includes('.')) {
        pushPlaceholderPart(out, keyedPart({ 'Fn::GetAtt': name }), budget);
      } else pushPlaceholderPart(out, keyedPart({ Ref: name }), budget);
    }
    pushPlaceholderPart(out, template.slice(cursor), budget);
    return true;
  }

  return false;
}

function parameterPlaceholderParts(
  source: Record<string, unknown>,
  bag: string,
  secrets: RecordedSecretValues
): PlaceholderPart[] | undefined {
  const budget: PlaceholderPartBudget = {
    remaining: bag.length * 2 + 16,
    exhausted: false,
    secrets,
  };
  const out: PlaceholderPart[] = [];
  if (!appendParameterPlaceholderParts(source, out, budget, 0)) return undefined;
  return budget.exhausted ? undefined : out;
}

export function positionByParameterPlaceholders(
  bag: string,
  source: Record<string, unknown>,
  secrets: RecordedSecretValues
): string | undefined {
  const associations = crossStackAssociations.get(secrets);
  const spanned = positionByRecordedParameterSpans(bag, source, secrets, associations);
  if (spanned !== undefined) return spanned;
  const parts = parameterPlaceholderParts(source, bag, secrets);
  if (parts === undefined) return undefined;
  const before: [string, string] = ['', ''];
  const after: [string, string] = ['', ''];
  let side = before;
  let unknown = false;
  let certified = 0;
  const spans: Array<[typeof before, number, number]> = [];
  for (const part of parts) {
    let rendered: string;
    let persisted: string;
    if (typeof part === 'string') {
      rendered = part;
      persisted = part;
    } else {
      let expression: string | undefined;
      let plaintext = '';
      if (part !== UNKNOWN_PART) {
        const association = associations?.get(part.key);
        if (association !== undefined && typeof association !== 'symbol') {
          plaintext = association.plaintext;
          expression = certifiedExpressionForLeaf(secrets, association, plaintext);
        }
        if (expression === undefined) {
          const inherited = inheritedRenderedSpan(secrets, part.key);
          if (inherited !== undefined) {
            plaintext = inherited.value;
            expression = inherited.spelling;
          }
        }
      }
      const pseudo =
        expression === undefined && part !== UNKNOWN_PART
          ? inheritedPseudoSpan(secrets, part.key)
          : undefined;
      if (pseudo !== undefined) {
        side[0] += pseudo;
        side[1] += pseudo;
        continue;
      }
      if (expression === undefined) {
        if (unknown) return undefined;
        unknown = true;
        side = after;
        continue;
      }
      rendered = plaintext;
      persisted = expression;
      certified += 1;
      spans.push([side, side[0].length, plaintext.length]);
    }
    side[0] += rendered;
    side[1] += persisted;
  }
  if (certified === 0) return undefined;
  let persisted: string;
  if (!unknown) {
    if (before[0] !== bag) return undefined;
    persisted = before[1];
  } else {
    if (bag.length < before[0].length + after[0].length) return undefined;
    if (!bag.startsWith(before[0]) || !bag.endsWith(after[0])) return undefined;
    const middle = bag.slice(before[0].length, bag.length - after[0].length);
    // Don't redact the slice alone: its scan differs from the whole leaf's (short whole-value
    // match, inline `***`), so refuse.
    if (redactForState(middle, { provenance: 'value-scan', secrets }) !== middle) return undefined;
    persisted = before[1] + middle + after[1];
  }
  const afterStart = bag.length - after[0].length;
  return acceptedPlaceholderRendering(
    bag,
    persisted,
    spans.map(([side, offset, length]) => [(side === before ? 0 : afterStart) + offset, length]),
    secrets
  );
}

/**
 * A needle straddling a span edge vanishes from `persisted`, so it must be checked on the resolved
 * `bag`.
 */
function acceptedPlaceholderRendering(
  bag: string,
  persisted: string,
  spans: ReadonlyArray<readonly [number, number]>,
  secrets: RecordedSecretValues
): string | undefined {
  for (const plaintext of secrets.keys()) {
    if (plaintext.length < MIN_NEEDLE_LENGTH) continue;
    for (let at = bag.indexOf(plaintext); at !== -1; at = bag.indexOf(plaintext, at + 1)) {
      const end = at + plaintext.length;
      for (const [start, length] of spans) {
        const overlaps = at < start + length && end > start;
        if (overlaps && (at < start || end > start + length)) return undefined;
      }
    }
  }
  if (redactForState(persisted, { provenance: 'value-scan', secrets }) !== persisted)
    return undefined;
  return persisted;
}

function positionByRecordedParameterSpans(
  bag: string,
  source: Record<string, unknown>,
  secrets: RecordedSecretValues,
  associations: ReturnType<typeof crossStackAssociations.get>
): string | undefined {
  const resolution = intrinsicLeafResolutionOf(secrets, source);
  if (resolution === undefined || resolution.output !== bag) return undefined;
  const recorded = resolution.parameterSpans;
  if (recorded === undefined) return undefined;
  let previousEnd = 0;
  let cursor = 0;
  let persisted = '';
  const gaps: string[] = [];
  const certified: Array<readonly [number, number]> = [];
  for (const { start, length, key } of recorded) {
    // The upper bound is required: `slice` clamps, so an overlong span could certify text the
    // record never described.
    if (!(start >= previousEnd && length > 0 && start + length <= bag.length)) return undefined;
    previousEnd = start + length;
    const text = bag.slice(start, start + length);
    const association = associations?.get(key);
    const expression =
      (association !== undefined && typeof association !== 'symbol'
        ? certifiedExpressionForLeaf(secrets, association, text)
        : undefined) ?? inheritedRenderedSpan(secrets, key, text)?.spelling;
    if (expression === undefined) continue;
    const gap = bag.slice(cursor, start);
    gaps.push(gap);
    persisted += gap + expression;
    certified.push([start, length]);
    cursor = start + length;
  }
  if (certified.length === 0) return undefined;
  const tail = bag.slice(cursor);
  gaps.push(tail);
  persisted += tail;
  for (const gap of gaps) {
    if (redactForState(gap, { provenance: 'value-scan', secrets }) !== gap) return undefined;
  }
  return acceptedPlaceholderRendering(bag, persisted, certified, secrets);
}
