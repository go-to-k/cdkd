import { stringifyValue } from '../../utils/stringify.js';
import { displayIdent, UNRENDERABLE } from '../../utils/display-safe.js';
import { isInertUnquoted } from '../../utils/pasteable-command.js';
import { isListParameterType } from '../../utils/parameter-types.js';
import {
  MIN_NEEDLE_LENGTH,
  SECRET_MASK,
  inheritedParameterExpression,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import { TemplateParser } from '../../analyzer/template-parser.js';
import { declaresNoEcho } from '../noecho-declared.js';
import { parametersReadByRules } from '../template-rules.js';
export * from './ref-values.js';
export * from './context.js';
export * from './account-drain.js';

/**
 * `Rules`-read parameters count too, except CDK's `CheckBootstrapVersion`: its `BootstrapVersion`
 * must stay unresolved.
 */
export function collectReferencedParameterNames(template: CloudFormationTemplate): Set<string> {
  const parser = new TemplateParser();
  const referenced = new Set<string>();
  for (const section of [template.Resources, template.Outputs, template.Conditions]) {
    if (!section || typeof section !== 'object') continue;
    for (const name of parser.extractReferences(section)) {
      referenced.add(name);
    }
  }
  for (const name of parametersReadByRules(template)) referenced.add(name);
  return referenced;
}

export interface ParameterDefinition {
  Type: string;
  Default?: unknown;
  AllowedValues?: unknown[];
  AllowedPattern?: string;
  MinLength?: number;
  MaxLength?: number;
  MinValue?: number;
  MaxValue?: number;
  Description?: string;
  ConstraintDescription?: string;
  /** May be the string "true": read it with `isNoEchoDeclared`. */
  NoEcho?: boolean | string;
}

/**
 * Must match `resolveParameters`: an `undefined` value is unbound. `Default` parameters are
 * excluded: import's fallback can leave them unbound.
 */
export function isUnboundTemplateParameter(
  name: string,
  template: CloudFormationTemplate | undefined,
  boundParameters: Record<string, unknown> | undefined
): boolean {
  const declaredParameters = template?.Parameters;
  if (
    declaredParameters === undefined ||
    declaredParameters === null ||
    typeof declaredParameters !== 'object'
  ) {
    return false;
  }
  if (!Object.hasOwn(declaredParameters, name)) return false;
  const definition = declaredParameters[name] as ParameterDefinition | undefined;
  if (definition === undefined || definition === null || typeof definition !== 'object') {
    return false;
  }
  if ('Default' in definition) return false;
  if (boundParameters === undefined) return true;
  // `Object.hasOwn`, not `in`: a parameter may be named `constructor`.
  return !Object.hasOwn(boundParameters, name) || boundParameters[name] === undefined;
}

/**
 * Must keep a comma and surrounding whitespace, the separators coercion splits or trims on: it
 * probes the real coercion for types that can shred a secret.
 */
export const SECRET_IDENTITY_CANARY = 'a, b';

export function parameterTypeMayLoseSecretIdentity(type: string): boolean {
  return coerceParameterTypedValue(SECRET_IDENTITY_CANARY, type) !== SECRET_IDENTITY_CANARY;
}

export function coerceParameterTypedValue(value: string, type: string): unknown {
  switch (type) {
    case 'Number':
      return Number(value);
    case 'List<Number>':
      return value.split(',').map((v) => Number(v.trim()));
  }
  if (isListParameterType(type)) {
    return value.split(',').map((v) => v.trim());
  }
  return value;
}

/**
 * Coerce only strings: synth and YAML also yield number, array and boolean defaults, which
 * stringifying would damage.
 */
export function coerceParameterDefault(defaultValue: unknown, type: string): unknown {
  if (typeof defaultValue !== 'string') return defaultValue;
  return coerceParameterTypedValue(defaultValue, type);
}

/**
 * Shared by the recording and refusal sides, which must not diverge; its two arms mirror
 * `redactSecretsForState`.
 */
export function inheritedSecretsCarriedBy(
  value: unknown,
  inherited: RecordedSecretValues
): Array<[string, string]> {
  const candidates: string[] = [];
  if (typeof value === 'string') {
    candidates.push(value);
  } else if (Array.isArray(value)) {
    for (const element of value) {
      if (typeof element === 'string') candidates.push(element);
    }
  }
  if (candidates.length === 0) return [];

  const carried: Array<[string, string]> = [];
  for (const [plaintext, expression] of inherited) {
    const hit = candidates.some(
      (candidate) =>
        candidate === plaintext ||
        (plaintext.length >= MIN_NEEDLE_LENGTH && candidate.includes(plaintext))
    );
    if (hit) carried.push([plaintext, expression]);
  }
  return carried;
}

export function stringifyParameterForLog(
  paramDef: ParameterDefinition | undefined,
  value: unknown
): string {
  if (declaresNoEcho(paramDef)) return '<redacted>';
  return stringifyValue(value);
}

/**
 * Compare with the ORIGINAL: `displayIdent` sees only sanitized text, so a trimmed `ProdStack `
 * would print bare (spoofing).
 */
export function boundAltered(original: string, shown: string, maxCodePoints?: number): string {
  const bounded = displayIdent(shown, maxCodePoints === undefined ? undefined : { maxCodePoints });
  return shown !== original && !bounded.startsWith('"') && bounded !== UNRENDERABLE
    ? `${JSON.stringify(bounded.split(' [cut: ')[0])}${bounded.includes(' [cut: ') ? bounded.slice(bounded.indexOf(' [cut: ')) : ''}`
    : bounded;
}

/**
 * Keep every character literal inside either quote, and admit no whitespace: renders get pasted
 * into shells.
 */
export const QUOTABLE_RENDER = /^[A-Za-z0-9:_@./+=,~|*<>-]*$/;

/**
 * Describe a non-inert value, never JSON-quote it: double quotes still expand `$( )`, backticks
 * and `!`.
 */
export function isLogInert(text: string): boolean {
  return !LOG_ASSIGNMENT.test(text) && isInertUnquoted(text.split(SECRET_MASK).join('x'));
}

/**
 * Every key and string leaf must be inert: an unpaired `"` above the line flips the render's
 * quoting.
 */
export function isLogInertJson(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  const inert = (node: unknown): boolean => {
    if (typeof node === 'string') return isLogInert(node);
    if (Array.isArray(node)) return node.every(inert);
    if (node !== null && typeof node === 'object') {
      return Object.entries(node).every(([key, child]) => isLogInert(key) && inert(child));
    }
    return true;
  };
  return inert(parsed);
}

/**
 * A pasted `HISTFILE=x` or `PATH+=:.` is a shell assignment, and `isInertUnquoted` admits a
 * mid-word `=`.
 */
export const LOG_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

export function isStructured(value: unknown): boolean {
  return typeof value === 'object' && value !== null;
}

export function quotedRender(
  rendered: string,
  quote: "'" | '"',
  described = '(not shown: it is not a plain identifier)'
): string {
  return QUOTABLE_RENDER.test(rendered) ? `${quote}${rendered}${quote}` : described;
}

/**
 * A sub-floor secret placed by the parent's rendered spelling must be carried too, else child
 * state keeps it in plaintext.
 */
export function carriedWithRenderedSpelling(
  value: unknown,
  inherited: RecordedSecretValues,
  parameterName: string
): Array<[string, string]> {
  const carried = inheritedSecretsCarriedBy(value, inherited);
  if (typeof value !== 'string') return carried;
  // Two levels down only the pair of the whole text spells it.
  const spelling =
    inheritedParameterExpression(inherited, parameterName, value) ?? inherited.get(value);
  if (typeof spelling !== 'string') return carried;
  const have = new Set(carried.map(([plaintext]) => plaintext));
  for (const [plaintext, expression] of inherited) {
    if (have.has(plaintext) || plaintext === '' || expression === SECRET_MASK) continue;
    if (spelling.includes(expression) && value.includes(plaintext)) {
      carried.push([plaintext, expression]);
    }
  }
  return carried;
}
