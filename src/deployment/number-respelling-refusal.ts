/**
 * Every cdkd before #9493 wrote a Number parameter's number into Fn::Join / Fn::Sub (`1.5` for a
 * given `1.50`). A replacement, or a nested stack's output change, that only that respelling causes
 * is refused before anything changes: cdkd never replaces a resource silently for it.
 */
import type { CloudFormationTemplate } from '../types/resource.js';
import type { ResourceChange } from '../types/state.js';
import { displayIdent, safeMsg } from '../utils/display-safe.js';
import { sameAroundPadding } from './padded-comparison.js';
import { mentionsMask } from './secret-redaction/recorded-secrecy.js';
import { isNestedRecordName } from '../state/nested-stack-name.js';

/** Each parameter's spellings: the text given, with the number's text an earlier cdkd wrote. */
export type ParameterSpellings = ReadonlyMap<string, ReadonlyMap<string, string>>;

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

const FIX =
  "give the parameter's Default, or the value passed to it, in canonical form (`1.5` rather than `1.50`, `7` rather than `007`)";

/** The parameters a template node reads by `Ref` or an `Fn::Sub` placeholder. */
function referencedNames(node: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(node)) {
    for (const item of node) referencedNames(item, out);
  } else if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === 'Ref' && typeof value === 'string') out.add(value);
      const text = key === 'Fn::Sub' ? (Array.isArray(value) ? value[0] : value) : undefined;
      if (typeof text === 'string') {
        for (const match of text.matchAll(/\$\{([^}!][^}]*)\}/g)) out.add(match[1]!.trim());
      }
      referencedNames(value, out);
    }
  }
  return out;
}

/** The spellings of the parameters `node` reads. They hold NoEcho text: never log them. */
function spellingsReadBy(node: unknown, spellings: ParameterSpellings): ParameterSpellings {
  const read = referencedNames(node);
  return new Map([...spellings].filter(([name]) => read.has(name)));
}

/** Whether `now` differs from `recorded` only by the spellings `node` reads. */
function onlyRespelled(
  recorded: unknown,
  now: unknown,
  node: unknown,
  spellings: ParameterSpellings,
  /** A replacing row: a masked record there shows no text to compare, so it fails closed. */
  replacing: boolean
): boolean {
  const read = spellingsReadBy(node, spellings);
  const all = new Map([...read.values()].flatMap((each) => [...each]));
  if (all.size === 0 || sameAroundPadding(recorded, now, '')) return false;
  if (mentionsMask(recorded)) return replacing;
  return sameAroundPadding(recorded, now, '', all);
}

/** The refusals, by logical id, for resources whose every replacing row only the respelling causes. */
export function numberRespellingReplacements(
  changes: ReadonlyMap<string, ResourceChange>,
  spellings: ParameterSpellings | undefined,
  replaceTargets: ReadonlySet<string> | undefined,
  template: CloudFormationTemplate
): Array<readonly [string, string]> {
  if (spellings === undefined || spellings.size === 0) return [];
  const refusals: Array<readonly [string, string]> = [];
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE' || replaceTargets?.has(logicalId) === true) continue;
    const properties = (template.Resources?.[logicalId]?.Properties ?? {}) as Record<
      string,
      unknown
    >;
    const nodeOf = (path: string): unknown =>
      Object.hasOwn(properties, path) ? properties[path] : properties;
    // A nested stack hands the text to its own resources, which can replace on it.
    const nested = change.resourceType === NESTED_STACK_TYPE;
    const rows = (change.propertyChanges ?? []).filter(
      (row) =>
        (nested && row.path === 'Parameters') ||
        (row.requiresReplacement && row.inPlacePropagated !== true)
    );
    const respelled = (row: (typeof rows)[number]): boolean =>
      onlyRespelled(row.oldValue, row.newValue, nodeOf(row.path), spellings, !nested);
    if (rows.length === 0 || !rows.every(respelled)) continue;
    const names = [
      ...spellingsReadBy(
        rows.map((row) => nodeOf(row.path)),
        spellings
      ).keys(),
    ];
    if (nested) {
      refusals.push([
        logicalId,
        safeMsg`Nested stack ${logicalId} would be handed new Parameters only because they read Number parameter ${names.map((name) => displayIdent(name)).join(', ')} through Fn::Join / Fn::Sub as the text it was given, as CloudFormation writes it, where the record holds the number's text (what cdkd wrote before #9493); a resource in it could be replaced. ${FIX.charAt(0).toUpperCase()}${FIX.slice(1)}. cdkd has no option to accept this change.`,
      ]);
      continue;
    }
    refusals.push([
      logicalId,
      safeMsg`${logicalId} (${change.resourceType}) would be replaced only because ${rows.map((row) => row.path).join(', ')} now reads Number parameter ${names.map((name) => displayIdent(name)).join(', ')} through Fn::Join / Fn::Sub as the text it was given, as CloudFormation writes it, where the record holds the number's text (what cdkd wrote before #9493), or cannot show which it holds. To keep the resource, ${FIX}. To accept the replacement, deploy with --replace-resource ${logicalId} (deprecated, still accepted).`,
    ]);
  }
  return refusals;
}

/** The refusals for a nested stack's outputs that only the respelling changes: a parent may read them. */
export function numberRespellingOutputs(
  stackName: string,
  { outputs: recorded }: { outputs?: Readonly<Record<string, unknown>> | undefined },
  { outputs: now }: { outputs: Readonly<Record<string, unknown>> },
  texts: { spellings: ParameterSpellings } | undefined,
  template: CloudFormationTemplate
): string[] {
  const spellings = texts?.spellings;
  if (!isNestedRecordName(stackName) || spellings === undefined || spellings.size === 0) return [];
  if (recorded === undefined) return [];
  const refusals: string[] = [];
  for (const [name, value] of Object.entries(now)) {
    const node = (template.Outputs?.[name] as { Value?: unknown } | undefined)?.Value;
    if (!Object.hasOwn(recorded, name)) continue;
    if (!onlyRespelled(recorded[name], value, node, spellings, false)) continue;
    const names = [...spellingsReadBy(node, spellings).keys()].map((each) => displayIdent(each));
    refusals.push(
      safeMsg`Output ${displayIdent(name)} of this nested stack would change only because it reads Number parameter ${names.join(', ')} through Fn::Join / Fn::Sub as the text it was given, as CloudFormation writes it, where the record holds the number's text (what cdkd wrote before #9493); a parent property reading it could be replaced. ${FIX.charAt(0).toUpperCase()}${FIX.slice(1)}. cdkd has no option to accept this change.`
    );
  }
  return refusals;
}
