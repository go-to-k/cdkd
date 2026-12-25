/**
 * NoEcho parameters whose text holds a `{{resolve:...}}` reference. The value takes the place of
 * the text once per deploy, so that everything after it treats the parameter as a literal one.
 */
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange } from '../types/state.js';
import { safeMsg } from '../utils/display-safe.js';
import { declaresNoEcho } from './noecho-declared.js';
import { markNonRetryable } from './retryable-errors.js';
import {
  dynamicReferenceTokens,
  MIN_NEEDLE_LENGTH,
  noEchoParametersReadBy,
  type NoEchoPositionSources,
} from './secret-redaction.js';

export interface HeldNoEchoReferences {
  /** The text of this stack's own parameters. Conditions, splits and selects read it. */
  readonly own: ReadonlyMap<string, unknown>;
  /** `own`, and the text behind a value a parent resolved before it handed it down. */
  readonly texts: ReadonlyMap<string, unknown>;
  /** Parameters of `own` whose value could not be read: thrown where a resource needs it. */
  readonly failed: ReadonlyMap<string, Error>;
  /** The names of `texts` that stand for a secret, which no custom resource may be given. */
  readonly secure: ReadonlySet<string>;
}

/** What a parent stack hands a nested one beside the values: in memory only. */
export type PassedHeldTexts = Pick<HeldNoEchoReferences, 'texts' | 'secure'> & {
  /** What `referenceTextsPassed` gives: an earlier cdkd handed those texts down unresolved. */
  references: ReadonlyMap<string, unknown>;
};

export const NO_HELD_NOECHO: HeldNoEchoReferences = {
  own: new Map(),
  texts: new Map(),
  failed: new Map(),
  secure: new Set(),
};

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value.includes('{{resolve:');

export const holdsReferenceText = (value: unknown): boolean =>
  Array.isArray(value) ? value.some(isText) : isText(value);

const SECURE_SERVICES = new Set(['secretsmanager', 'ssm-secure']);

export const holdsSecureReference = (text: unknown): boolean =>
  dynamicReferenceTokens(JSON.stringify(text) ?? '').some((token) =>
    SECURE_SERVICES.has(token.split(':')[1]!)
  );

/** The NoEcho parameters that hold a reference in their text, without those a parent supplied. */
export function heldNoEchoTexts(
  template: Pick<CloudFormationTemplate, 'Parameters'>,
  values: Readonly<Record<string, unknown>> | undefined,
  suppliedByParent?: Readonly<Record<string, unknown>>
): Map<string, unknown> {
  const texts = new Map<string, unknown>();
  for (const [name, definition] of Object.entries(template.Parameters ?? {})) {
    if (!declaresNoEcho(definition) || values === undefined || !Object.hasOwn(values, name)) {
      continue;
    }
    if (suppliedByParent !== undefined && Object.hasOwn(suppliedByParent, name)) continue;
    // Never an SSM-typed one: Parameter Store refuses to store a `{{...}}` value.
    if (holdsReferenceText(values[name])) texts.set(name, values[name]);
  }
  return texts;
}

/** The text, its tokens, and the name each token looks up. */
function printedNeedlesOf(text: unknown): string[] {
  const needles = new Set<string>();
  for (const item of Array.isArray(text) ? text : [text]) {
    if (!isText(item)) continue;
    needles.add(item);
    for (const token of dynamicReferenceTokens(item)) {
      needles.add(token);
      const body = token.slice('{{resolve:'.length, -2);
      const reference = body.slice(body.indexOf(':') + 1);
      const name = /^(?:arn:[^:]*:[^:]*:[^:]*:[^:]*:[^:]*:)?[^:]*/.exec(reference)?.[0];
      if (name) needles.add(name);
    }
  }
  return [...needles]
    .filter((needle) => needle.length >= MIN_NEEDLE_LENGTH)
    .sort((a, b) => b.length - a.length);
}

export function unreadableNoEchoError(name: string, text: unknown, error: unknown): Error {
  let detail = error instanceof Error ? error.message : String(error);
  for (const needle of printedNeedlesOf(text)) detail = detail.split(needle).join('***');
  return markNonRetryable(
    new Error(
      safeMsg`The NoEcho parameter ${name} holds a {{resolve:...}} reference that could not be resolved: ${detail}`
    )
  );
}

/** The held NoEcho parameters `node` reads. */
export function heldNoEchoReadBy(
  node: unknown,
  held: ReadonlyMap<string, unknown>,
  conditions: NoEchoPositionSources['conditions']
): string[] {
  if (held.size === 0) return [];
  return noEchoParametersReadBy(node, {
    parameters: new Set(held.keys()),
    ...(conditions !== undefined && { conditions }),
  });
}

/** The keys of a custom resource that read a secret out of a NoEcho parameter. */
export function secureHeldKeys(
  properties: unknown,
  secure: ReadonlySet<string>,
  conditions: Record<string, boolean> | undefined
): string[] {
  if (secure.size === 0 || properties === null || typeof properties !== 'object') return [];
  const held = new Map([...secure].map((name) => [name, undefined]));
  return Object.entries(properties)
    .filter(([, node]) => heldNoEchoReadBy(node, held, conditions).length > 0)
    .map(([key]) => key);
}

/**
 * Whether an earlier cdkd could have sent the text at `node`: it refused a secret that `Fn::Sub`
 * or `Fn::Join` builds in, and resolved a plain reference there.
 */
export function readsHeldTextAlone(node: unknown, held: ReadonlyMap<string, unknown>): boolean {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((item) => readsHeldTextAlone(item, held));
  const record = node as Record<string, unknown>;
  if (typeof record['Ref'] === 'string' && held.has(record['Ref'])) return true;
  return Object.entries(record).some(
    ([key, child]) => key !== 'Fn::Sub' && key !== 'Fn::Join' && readsHeldTextAlone(child, held)
  );
}

/** Whether the plan changes the resource itself, not only re-checks what a NoEcho value feeds. */
export function changesMoreThanNoEcho(change: ResourceChange): boolean {
  return (
    change.changeType !== 'UPDATE' ||
    (change.attributeChanges?.length ?? 0) > 0 ||
    (change.propertyChanges ?? []).some((row) => row.noEchoPromoted !== true)
  );
}

const passedTexts = new WeakMap<object, PassedHeldTexts>();

/** Lets the nested stack that `bag` goes to tell a rotated secret from another reference. */
export function recordPassedHeldTexts(bag: object, passed: PassedHeldTexts): void {
  if (passed.texts.size > 0 || passed.references.size > 0) passedTexts.set(bag, passed);
  else passedTexts.delete(bag);
}

export function passedHeldTextsOf(bag: object | undefined): PassedHeldTexts | undefined {
  return bag === undefined ? undefined : passedTexts.get(bag);
}
