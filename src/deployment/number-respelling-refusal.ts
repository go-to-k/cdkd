/**
 * Every cdkd before #9493 wrote a Number parameter's number into Fn::Join / Fn::Sub (`1.5` for a
 * given `1.50`). A replacement, or a nested stack's output change, that only that respelling causes
 * is refused before anything changes: cdkd never replaces a resource silently for it.
 */
import type { ResourceChange } from '../types/state.js';
import { displayIdent, safeMsg } from '../utils/display-safe.js';
import { sameAroundPadding } from './padded-comparison.js';
import { isNestedRecordName } from '../state/nested-stack-name.js';

/** Each parameter's spellings: the text given, with the number's text an earlier cdkd wrote. */
export type ParameterSpellings = ReadonlyMap<string, ReadonlyMap<string, string>>;

const FIX =
  "give the parameter's Default, or the value passed to it, in canonical form (`1.5` rather than `1.50`, `7` rather than `007`)";

/** Whether `now` differs from `recorded` only by the parameters' spellings. They hold NoEcho text. */
function onlyRespelled(recorded: unknown, now: unknown, spellings: ParameterSpellings): boolean {
  const all = new Map([...spellings.values()].flatMap((each) => [...each]));
  return (
    all.size > 0 &&
    !sameAroundPadding(recorded, now, '') &&
    sameAroundPadding(recorded, now, '', all)
  );
}

function namesIn(value: unknown, spellings: ParameterSpellings): string[] {
  const text = JSON.stringify(value) ?? '';
  const named = [...spellings]
    .filter(([, each]) => [...each.keys()].some((given) => text.includes(given)))
    .map(([name]) => name);
  return named.length > 0 ? named : [...spellings.keys()];
}

/** The refusals, by logical id, for resources whose every replacing row only the respelling causes. */
export function numberRespellingReplacements(
  changes: ReadonlyMap<string, ResourceChange>,
  spellings: ParameterSpellings | undefined,
  replaceTargets: ReadonlySet<string> | undefined
): Array<readonly [string, string]> {
  if (spellings === undefined || spellings.size === 0) return [];
  const refusals: Array<readonly [string, string]> = [];
  for (const [logicalId, change] of changes) {
    if (change.changeType !== 'UPDATE' || replaceTargets?.has(logicalId) === true) continue;
    const rows = (change.propertyChanges ?? []).filter(
      (row) => row.requiresReplacement && row.inPlacePropagated !== true
    );
    if (
      rows.length === 0 ||
      !rows.every((row) => onlyRespelled(row.oldValue, row.newValue, spellings))
    ) {
      continue;
    }
    const names = namesIn(
      rows.map((row) => row.newValue),
      spellings
    );
    refusals.push([
      logicalId,
      safeMsg`${logicalId} (${change.resourceType}) would be replaced only because ${rows.map((row) => row.path).join(', ')} now reads Number parameter ${names.map((name) => displayIdent(name)).join(', ')} through Fn::Join / Fn::Sub as the text it was given, as CloudFormation writes it, where an earlier cdkd wrote the number. To keep the resource, ${FIX}. To accept the replacement, deploy with --replace-resource ${logicalId} (deprecated, still accepted).`,
    ]);
  }
  return refusals;
}

/** The refusals for a nested stack's outputs that only the respelling changes: a parent may read them. */
export function numberRespellingOutputs(
  stackName: string,
  { outputs: recorded }: { outputs?: Readonly<Record<string, unknown>> | undefined },
  { outputs: now }: { outputs: Readonly<Record<string, unknown>> },
  texts: { spellings: ParameterSpellings } | undefined
): string[] {
  const spellings = texts?.spellings;
  if (!isNestedRecordName(stackName) || spellings === undefined || spellings.size === 0) return [];
  if (recorded === undefined) return [];
  const refusals: string[] = [];
  for (const [name, value] of Object.entries(now)) {
    if (!Object.hasOwn(recorded, name) || !onlyRespelled(recorded[name], value, spellings))
      continue;
    refusals.push(
      safeMsg`Output ${displayIdent(name)} of this nested stack would change only because it reads Number parameter ${namesIn(
        value,
        spellings
      )
        .map((each) => displayIdent(each))
        .join(
          ', '
        )} through Fn::Join / Fn::Sub as the text it was given, as CloudFormation writes it, where an earlier cdkd wrote the number; a parent property reading it could be replaced. ${FIX.charAt(0).toUpperCase()}${FIX.slice(1)}. cdkd has no option to accept this change.`
    );
  }
  return refusals;
}
