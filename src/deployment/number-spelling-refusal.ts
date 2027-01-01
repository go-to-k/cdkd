/**
 * Every cdkd before #9493 wrote a Number parameter into `Fn::Join` / `Fn::Sub` as its number
 * (`1.5` for `1.50`). A replacement that only that spelling causes is refused, never made.
 */
import type { ResourceChange, ResourceState } from '../types/state.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { CdkdError } from '../utils/error-handler.js';
import type { RecordedSecretValues } from './secret-redaction.js';
import { safeMsg } from '../utils/display-safe.js';
import { declaresNoEcho } from './noecho-declared.js';
import type { ChildTemplateLoader } from './masked-property-fingerprints.js';
import { plainTextOf } from './padded-comparison.js';
import { exportNameText } from './intrinsic-resolver/number-text.js';

function textOf(value: unknown, map: (leaf: string) => string): string {
  return (
    JSON.stringify(value, (_key, leaf: unknown) => (typeof leaf === 'string' ? map(leaf) : leaf)) ??
    ''
  );
}

/** Whether `recorded` is `desired` with some of its given texts written as their numbers. */
function asEarlierText(
  recorded: string,
  desired: string,
  pairs: ReadonlyArray<readonly [string, string]>
): boolean {
  // Each occurrence, overlapping ones too, may stay or take its number's text. Iterative: a
  // UserData script is longer than the call stack.
  const seen = new Set<number>();
  const pending: Array<readonly [number, number]> = [[0, 0]];
  const visit = (at: number, from: number): void => {
    const key = at * (recorded.length + 1) + from;
    if (seen.has(key)) return;
    seen.add(key);
    pending.push([at, from]);
  };
  while (pending.length > 0) {
    const [at, from] = pending.pop()!;
    if (at === desired.length) {
      if (from === recorded.length) return true;
      continue;
    }
    if (desired[at] === recorded[from]) visit(at + 1, from + 1);
    for (const [given, number] of pairs) {
      if (desired.startsWith(given, at) && recorded.startsWith(number, from)) {
        visit(at + given.length, from + number.length);
      }
    }
  }
  return false;
}

/**
 * Whether two values differ, and only by a Number parameter's spelling: `respellings` maps each
 * given text to its number's (`numberRespellingsOf`), and writing some of the desired value's
 * given texts as numbers gives the record.
 */
export function differsOnlyInNumberText(
  recorded: unknown,
  desired: unknown,
  respellings: ReadonlyMap<string, string>
): boolean {
  if (respellings.size === 0) return false;
  const pairs = [...respellings];
  // As sent, or as one base64 encoding carries it: decoding again misreads a word as base64.
  return [(leaf: string) => leaf, (leaf: string) => plainTextOf(leaf, 1)].some((read) => {
    const [then, now] = [textOf(recorded, read), textOf(desired, read)];
    return then !== now && asEarlierText(then, now, pairs);
  });
}

/**
 * Whether a template value reads one of `names` (a Number parameter given another spelling, or in
 * a nested stack any parameter its parent passes) or another stack: never a literal edit.
 */
export function readsInputs(node: unknown, names: ReadonlySet<string>): boolean {
  if (Array.isArray(node)) return node.some((item) => readsInputs(item, names));
  if (node === null || typeof node !== 'object') return false;
  return Object.entries(node as Record<string, unknown>).some(
    ([key, value]) =>
      (key === 'Ref' && typeof value === 'string' && names.has(value)) ||
      (key === 'Fn::Sub' &&
        [...(JSON.stringify(value) ?? '').matchAll(/\$\{([^}!]+)\}/g)].some(
          ([, name]) => names.has(name!) || name!.includes('.Outputs.')
        )) ||
      key === 'Fn::ImportValue' ||
      key === 'Fn::GetStackOutput' ||
      (key === 'Fn::GetAtt' && JSON.stringify(value).includes('Outputs.')) ||
      readsInputs(value, names)
  );
}

/** What a stack's refusal reads: the respellings, and the parameters that may carry them. */
export interface NumberSpellings {
  readonly respellings: ReadonlyMap<string, string>;
  readonly readers: ReadonlySet<string>;
}

export const NO_NUMBER_SPELLINGS: NumberSpellings = { respellings: new Map(), readers: new Set() };

/** A stack's spellings: its own respelled Numbers, and in a nested stack its parents'. */
export function numberSpellingsOf(
  givenTexts: ReadonlyMap<string, string | readonly string[]>,
  inherited: ReadonlyMap<string, string> | undefined,
  parameterNames: readonly string[]
): NumberSpellings {
  const handed = inherited !== undefined && inherited.size > 0;
  return {
    respellings: new Map([...(inherited ?? []), ...numberRespellingsOf(givenTexts)]),
    readers: new Set([...givenTexts.keys(), ...(handed ? parameterNames : [])]),
  };
}

/** What a nested stack's parameter may be given. */
export interface GivenTexts {
  readonly texts: readonly string[];
  /** Whether only a deploy knows the rest. */
  readonly open: boolean;
}

/** Each text a value may bring: its literals, and what the parameters it reads were given. */
function textsIn(node: unknown, above: ReadonlyMap<string, GivenTexts>): GivenTexts {
  if (typeof node === 'string' || typeof node === 'number') {
    return { texts: String(node).split(','), open: false };
  }
  if (typeof node !== 'object' || node === null) return { texts: [], open: false };
  const ref = (node as { Ref?: unknown }).Ref;
  if (ref === 'AWS::NoValue') return { texts: [], open: false };
  if (ref !== undefined) return above.get(String(ref)) ?? { texts: [], open: true };
  const arms = (node as { 'Fn::If'?: unknown })['Fn::If'];
  if (Array.isArray(arms)) return textsIn(arms.slice(1), above);
  const parts = Object.values(node).map((value) => textsIn(value, above));
  return {
    texts: parts.flatMap(({ texts }) => texts),
    open: !Array.isArray(node) || parts.some(({ open }) => open),
  };
}

export function givenParameterTexts(
  template: CloudFormationTemplate,
  passed: Readonly<Record<string, unknown>>,
  /** The same for the stack that passes them. */
  above: ReadonlyMap<string, GivenTexts> = new Map()
): Map<string, GivenTexts> {
  return new Map(
    Object.entries(template.Parameters ?? {}).map(([name, definition]) => {
      const fallback = (definition as { Default?: unknown } | null)?.Default;
      if (!Object.hasOwn(passed, name)) return [name, textsIn(fallback, above)];
      // A dropped `AWS::NoValue` leaves the default.
      const dropped = JSON.stringify(passed[name])?.includes('"AWS::NoValue"') === true;
      return [name, textsIn(dropped ? [passed[name], fallback] : passed[name], above)];
    })
  );
}

/**
 * `spellings` with those of the Number parameters declared below: an output of a nested stack
 * brings their text into this stack.
 */
export function withChildSpellings(
  spellings: NumberSpellings,
  template: CloudFormationTemplate,
  loader: ChildTemplateLoader | undefined,
  /** The rows recorded for this stack's nested stacks: they hold the texts it passed. */
  records: Readonly<Record<string, ResourceState>>
): NumberSpellings {
  const texts = new Map<string, string>();
  const walk = (
    parent: CloudFormationTemplate,
    load: ChildTemplateLoader,
    chain: ReadonlySet<string>,
    above: ReadonlyMap<string, GivenTexts>,
    /** The outputs of `parent` that the stack above it reads. */
    outputs: unknown,
    rows?: Readonly<Record<string, ResourceState>>
  ): void => {
    const readers = JSON.stringify([parent.Resources, outputs]);
    const outputsRead = new Set([...readers.matchAll(/Outputs\.([A-Za-z0-9]+)/g)].map((m) => m[1]));
    for (const [logicalId, resource] of Object.entries(parent.Resources ?? {})) {
      if (resource?.Type !== 'AWS::CloudFormation::Stack') continue;
      const child = load(logicalId);
      if (child === undefined || chain.has(child.identity)) continue;
      const row = rows && Object.hasOwn(rows, logicalId) ? rows[logicalId] : undefined;
      const passed = {
        ...(resource.Properties?.['Parameters'] as Record<string, unknown> | undefined),
        ...(row?.properties?.['Parameters'] as Record<string, unknown> | undefined),
      };
      const given = givenParameterTexts(child.template, passed, above);
      const read = Object.entries(child.template.Outputs ?? {}).flatMap(([name, output]) =>
        outputsRead.has(name) ? [output] : []
      );
      const published = JSON.stringify(read);
      for (const [name, definition] of Object.entries(child.template.Parameters ?? {})) {
        const { Type } = (definition ?? {}) as { Type?: unknown };
        if ((Type !== 'Number' && Type !== 'List<Number>') || declaresNoEcho(definition)) continue;
        if (!published.includes(`"Ref":"${name}"`) && !published.includes(`\${${name}}`)) continue;
        for (const item of given.get(name)?.texts ?? []) {
          const text = item.trim();
          if (text !== '' && Number.isFinite(Number(text))) texts.set(text, text);
        }
      }
      walk(child.template, child.childTemplate, new Set(chain).add(child.identity), given, read);
    }
  };
  if (loader !== undefined) {
    walk(template, loader, new Set(), givenParameterTexts(template, {}), template.Outputs, records);
  }
  const below = numberRespellingsOf(texts);
  return below.size === 0
    ? spellings
    : { ...spellings, respellings: new Map([...below, ...spellings.respellings]) };
}

/** The replacing rows of `change` that only a Number's spelling causes. */
export function numberSpellingPaths(
  change: ResourceChange,
  properties: Readonly<Record<string, unknown>> | undefined,
  { respellings, readers }: NumberSpellings
): string[] {
  return (change.propertyChanges ?? [])
    .filter(
      (row) =>
        row.requiresReplacement === true &&
        readsInputs(properties?.[row.path.split('.')[0]!], readers) &&
        differsOnlyInNumberText(row.oldValue, row.newValue, respellings)
    )
    .map((row) => row.path);
}

export function numberSpellingRefusal(
  stackName: string,
  logicalId: string,
  paths: readonly string[],
  /** Decided while the deploy runs, so other resources may be updated already. */
  { midDeploy = false }: { midDeploy?: boolean } = {}
): CdkdError {
  return new CdkdError(
    safeMsg`${stackName}: cdkd refuses to replace ${logicalId}: ${paths.join(', ')} differs from ` +
      'what an earlier cdkd sent only by how a Number parameter is spelled (it wrote 1.50 as 1.5 ' +
      'and 007 as 7, where CloudFormation writes the text given). ' +
      (midDeploy ? 'This resource was not changed. ' : 'Nothing was changed. ') +
      'Give the ' +
      'parameter in the form the resource holds (1.5, 7), or declare it String.',
    'NUMBER_SPELLING_REPLACEMENT'
  );
}

/**
 * Names the outputs an export refusal finds changed only because an earlier cdkd published a Number
 * parameter as its number. Published as a number or as text built from one.
 */
export async function numberSpellingExportHint({
  stackName,
  outputs,
  published,
  refusedExports,
  resolve,
  spellings,
}: {
  stackName: string;
  outputs: CloudFormationTemplate['Outputs'];
  published: Readonly<Record<string, unknown>>;
  refusedExports: ReadonlySet<string>;
  resolve: (value: unknown) => Promise<unknown>;
  spellings: NumberSpellings;
}): Promise<string | undefined> {
  if (spellings.respellings.size === 0) return undefined;
  const respelled: string[] = [];
  for (const [key, output] of Object.entries(outputs ?? {})) {
    const name = (output as { Export?: { Name?: unknown } } | null)?.Export?.Name;
    if (name === undefined || !readsInputs(output.Value, spellings.readers)) continue;
    try {
      const exportName = exportNameText(typeof name === 'string' ? name : await resolve(name));
      if (typeof exportName !== 'string' || !refusedExports.has(exportName)) continue;
      const recorded = Object.hasOwn(published, exportName) ? published[exportName] : undefined;
      if (
        differsOnlyInNumberText(
          typeof recorded === 'number' ? String(recorded) : recorded,
          await resolve(output.Value),
          spellings.respellings
        )
      ) {
        respelled.push(key);
      }
    } catch {
      continue;
    }
  }
  if (respelled.length === 0) return undefined;
  return (
    safeMsg`${stackName}: output ${respelled.join(', ')} differs from the published value only by how ` +
    'a Number parameter is spelled: an earlier cdkd published 1.50 as 1.5 and 007 as 7, where ' +
    'CloudFormation publishes the text given. To keep the published value, give the parameter in ' +
    'that form (1.5, 7). To publish the text given, deploy the importing stacks together with this one.'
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

/** Each planned replacement that only a Number's spelling causes: its logical id and refusal. */
export function numberSpellingRefusals(
  stackName: string,
  changes: ReadonlyMap<string, ResourceChange>,
  resources: Readonly<Record<string, { Properties?: Record<string, unknown> } | undefined>>,
  spellings: NumberSpellings
): Array<readonly [string, string]> {
  if (spellings.respellings.size === 0) return [];
  const refused: Array<readonly [string, string]> = [];
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE') continue;
    const properties = Object.hasOwn(resources, logicalId)
      ? resources[logicalId]?.Properties
      : undefined;
    const paths = numberSpellingPaths(change, properties, spellings);
    if (paths.length > 0) {
      refused.push([logicalId, numberSpellingRefusal(stackName, logicalId, paths).message]);
    }
  }
  return refused;
}

/** The refusal for the first planned replacement that only a Number's spelling causes. */
export function numberSpellingReplacementRefusal(
  stackName: string,
  changes: ReadonlyMap<string, ResourceChange>,
  resources: Readonly<Record<string, { Properties?: Record<string, unknown> } | undefined>>,
  spellings: NumberSpellings
): CdkdError | undefined {
  const [first] = numberSpellingRefusals(stackName, changes, resources, spellings);
  return first && new CdkdError(first[1], 'NUMBER_SPELLING_REPLACEMENT');
}

const handedDown = new WeakMap<object, ReadonlyMap<string, string>>();

/** Hands a nested stack, beside `bag`, the respellings of the texts its parent passes it. */
export function passNumberRespellings(
  bag: RecordedSecretValues | object,
  respellings: ReadonlyMap<string, string> | undefined
): void {
  if (respellings === undefined || respellings.size === 0) handedDown.delete(bag);
  else handedDown.set(bag, respellings);
}

export const numberRespellingsHandedTo = (
  bag: object | undefined
): ReadonlyMap<string, string> | undefined => (bag === undefined ? undefined : handedDown.get(bag));
