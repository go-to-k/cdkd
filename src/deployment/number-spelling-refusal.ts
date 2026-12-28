/**
 * Every cdkd before #9493 wrote a Number parameter into `Fn::Join` / `Fn::Sub` as its number
 * (`1.5` for `1.50`). A replacement that only that spelling causes is refused, never made.
 */
import type { ResourceChange } from '../types/state.js';
import { CdkdError } from '../utils/error-handler.js';
import { safeMsg } from '../utils/display-safe.js';
import { plainTextOf } from './padded-comparison.js';

const NUMBER = /[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/g;

/** Each number as its own text writes it; past 15 significant digits two share one double. */
function asNumbers(leaf: string): string {
  return plainTextOf(leaf).replace(NUMBER, (token) =>
    token
      .replace(/[eE].*$/, '')
      .replace(/[^0-9]/g, '')
      .replace(/^0+/, '').length > 15
      ? token
      : String(Number(token))
  );
}

function textOf(value: unknown, map: (leaf: string) => string): string {
  return (
    JSON.stringify(value, (_key, leaf: unknown) => (typeof leaf === 'string' ? map(leaf) : leaf)) ??
    ''
  );
}

/**
 * Whether two values differ, and only by how numbers are spelled. `respellings` maps a given text
 * to its number's, for a number written beside other digits (`q2${N}`).
 */
export function differsOnlyInNumberText(
  recorded: unknown,
  desired: unknown,
  respellings?: ReadonlyMap<string, string>
): boolean {
  if (textOf(recorded, (leaf) => leaf) === textOf(desired, (leaf) => leaf)) return false;
  if (textOf(recorded, asNumbers) === textOf(desired, asNumbers)) return true;
  if (respellings === undefined || respellings.size === 0) return false;
  const pairs = [...respellings].sort(([x], [y]) => y.length - x.length);
  const asEarlier = (leaf: string): string =>
    pairs.reduce((out, [given, number]) => out.split(given).join(number), plainTextOf(leaf));
  return textOf(recorded, plainTextOf) === textOf(desired, asEarlier);
}

/** Whether a template value reads a parameter or another stack: a literal is the user's own edit. */
export function readsInputs(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(readsInputs);
  if (node === null || typeof node !== 'object') return false;
  return Object.entries(node as Record<string, unknown>).some(
    ([key, value]) =>
      (key === 'Ref' && typeof value === 'string' && !value.startsWith('AWS::')) ||
      key === 'Fn::Sub' ||
      key === 'Fn::ImportValue' ||
      key === 'Fn::GetStackOutput' ||
      (key === 'Fn::GetAtt' && JSON.stringify(value).includes('Outputs.')) ||
      readsInputs(value)
  );
}

/** The replacing rows of `change` that only a Number's spelling causes. */
export function numberSpellingPaths(
  change: ResourceChange,
  properties: Readonly<Record<string, unknown>> | undefined,
  respellings?: ReadonlyMap<string, string>
): string[] {
  return (change.propertyChanges ?? [])
    .filter(
      (row) =>
        row.requiresReplacement === true &&
        readsInputs(properties?.[row.path.split('.')[0]!]) &&
        differsOnlyInNumberText(row.oldValue, row.newValue, respellings)
    )
    .map((row) => row.path);
}

export function numberSpellingRefusal(
  stackName: string,
  logicalId: string,
  paths: readonly string[]
): CdkdError {
  return new CdkdError(
    safeMsg`${stackName}: cdkd refuses to replace ${logicalId}: ${paths.join(', ')} differs from ` +
      'what an earlier cdkd sent only by how a Number parameter is spelled (it wrote 1.50 as 1.5 ' +
      'and 007 as 7, where CloudFormation writes the text given). Nothing was changed. Give the ' +
      'parameter in the form the resource holds (1.5, 7), or declare it String.',
    'NUMBER_SPELLING_REPLACEMENT'
  );
}

/** Each given text of `givenNumberTexts` to the text its number writes. */
export function numberRespellingsOf(
  texts: ReadonlyMap<string, string | readonly string[]>
): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const text of texts.values()) {
    for (const item of typeof text === 'string' ? [text] : text) {
      if (String(Number(item)) !== item) out.set(item, String(Number(item)));
    }
  }
  return out;
}

/** The refusal for the first planned replacement that only a Number's spelling causes. */
export function numberSpellingReplacementRefusal(
  stackName: string,
  changes: ReadonlyMap<string, ResourceChange>,
  resources: Readonly<Record<string, { Properties?: Record<string, unknown> } | undefined>>,
  respellings?: ReadonlyMap<string, string>
): CdkdError | undefined {
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE') continue;
    const properties = Object.hasOwn(resources, logicalId)
      ? resources[logicalId]?.Properties
      : undefined;
    const paths = numberSpellingPaths(change, properties, respellings);
    if (paths.length > 0) return numberSpellingRefusal(stackName, logicalId, paths);
  }
  return undefined;
}
