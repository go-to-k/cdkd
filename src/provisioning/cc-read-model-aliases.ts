/** Add a row only by measurement against CloudFormation. */
import type { UpdateContext } from '../types/resource/contexts.js';
import type { JsonPatchOp } from './json-patch-generator.js';

export const CC_READ_MODEL_ALIASES: ReadonlyMap<string, Readonly<Record<string, string>>> = new Map<
  string,
  Readonly<Record<string, string>>
>([
  [
    'AWS::AutoScaling::AutoScalingGroup',
    { NotificationConfiguration: 'NotificationConfigurations' },
  ],
]);

export function readModelAliasTarget(resourceType: string, property: string): string | undefined {
  const row = CC_READ_MODEL_ALIASES.get(resourceType);
  return row !== undefined && Object.hasOwn(row, property) ? row[property] : undefined;
}

type Bag = Readonly<Record<string, unknown>>;

/** The member naming what an entry of an alias list is about. */
const ENTRY_KEY = 'TopicARN';

const topicsOf = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).flatMap((entry) => {
    const topic = (entry as Bag | null | undefined)?.[ENTRY_KEY];
    return (Array.isArray(topic) ? topic : [topic]).filter(
      (one): one is string => typeof one === 'string'
    );
  });

export interface AliasSides {
  readonly desired: Bag | undefined;
  /** The bags whose values this stack recorded or sent. */
  readonly owners: readonly (Bag | undefined)[];
  readonly attempted: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  readonly unsettled: ReadonlySet<string> | undefined;
}

/**
 * `live` as the declared spelling shows it. `null` under the singular name: AWS shows none.
 * `kept`: entries this stack never recorded or sent, hidden so that no removal clears them.
 */
export function withAliasesRead<T extends Bag | undefined>(
  resourceType: string,
  live: T,
  sides: AliasSides
): { live: T; kept: string[] } {
  const row = CC_READ_MODEL_ALIASES.get(resourceType);
  const same = { live, kept: [] };
  if (row === undefined || live === undefined) return same;
  for (const [alias, readBack] of Object.entries(row)) {
    // Cloud Control leaves the list out when AWS holds none.
    const list = live[readBack] ?? (Object.keys(live).length > 0 ? [] : undefined);
    const sent = sides.desired?.[alias] ?? undefined;
    if (!Array.isArray(list) || live[alias] !== undefined) continue;
    if ((sides.desired?.[readBack] ?? undefined) !== undefined) continue;
    if (![alias, readBack].some((name) => sides.unsettled?.has(name))) continue;
    const listed = sides.owners.some((bag) => (bag?.[readBack] ?? undefined) !== undefined);
    if (sent === undefined && listed) continue;

    const wanted = new Set(topicsOf(sent));
    const isWanted = (entry: unknown) => topicsOf(entry).some((topic) => wanted.has(topic));
    const matched = list.filter(isWanted);
    const rest = list.filter((entry) => !isWanted(entry));
    const owned = new Set([
      ...sides.owners.flatMap((bag) => topicsOf(bag?.[alias])),
      ...[alias, readBack].flatMap((name) => [...(sides.attempted?.get(name) ?? [])]),
    ]);
    const { [readBack]: _list, ...out }: Record<string, unknown> = live;
    const kept = listed ? [] : topicsOf(rest).filter((topic) => !owned.has(topic));
    if (kept.length === 0 && rest.length > 0) {
      out[alias] = list.length === 1 ? list[0] : list;
      out[readBack] = rest;
    } else if (matched.length > 0) {
      out[alias] =
        matched.length === 1
          ? matched[0]
          : { ...(matched[0] as Bag), [ENTRY_KEY]: topicsOf(matched) };
    } else if (sent !== undefined) {
      out[alias] = null;
    }
    return { live: out as T, kept };
  }
  return same;
}

export function keptAliasEntriesWarning(
  logicalId: string,
  resourceType: string,
  kept: readonly string[]
): string {
  return (
    `${logicalId} (${resourceType}): AWS also holds a notification to ${kept.join(', ')}, which cdkd ` +
    `has no record of sending, so it left the notifications AWS holds as they are. Remove the ones ` +
    `you do not want with 'aws autoscaling delete-notification-configuration'.`
  );
}

/** Names the entries `ops` sends, so that a later update can tell them from another writer's. */
export function markAttemptedAliasEntries(
  resourceType: string,
  ops: readonly JsonPatchOp[],
  desired: Bag,
  context: Pick<UpdateContext, 'markAttempted' | 'maskSecrets'> | undefined
): void {
  for (const names of Object.entries(CC_READ_MODEL_ALIASES.get(resourceType) ?? {})) {
    for (const name of names) {
      if (!ops.some((op) => op.op !== 'remove' && touches(op.path, name))) continue;
      const topics = topicsOf(desired[name]).filter(
        (topic) => context?.maskSecrets === undefined || context.maskSecrets(topic) === topic
      );
      if (topics.length > 0) context?.markAttempted?.(name, topics);
    }
  }
}

function touches(path: string, key: string): boolean {
  const pointer = `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
  return path === pointer || path.startsWith(`${pointer}/`);
}

export function withCcReadModelAliasOps(
  resourceType: string,
  patch: JsonPatchOp[],
  previous: Readonly<Record<string, unknown>>,
  desired: Readonly<Record<string, unknown>>
): JsonPatchOp[] {
  const row = CC_READ_MODEL_ALIASES.get(resourceType);
  if (row === undefined) return patch;
  let result = patch;
  const pointer = (key: string): string => `/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
  for (const [alias, readBack] of Object.entries(row)) {
    const onAlias = result.some((op) => touches(op.path, alias));
    const onReadBack = result.some((op) => touches(op.path, readBack));
    // AWS's model lacks the alias, so an op below it would have no parent.
    if (
      Object.hasOwn(desired, alias) &&
      result.some((op) => op.path !== pointer(alias) && touches(op.path, alias))
    ) {
      result = [
        ...result.filter((op) => !touches(op.path, alias)),
        { op: 'add', path: pointer(alias), value: desired[alias] },
      ];
    }
    if (onAlias && !onReadBack && Object.hasOwn(previous, alias)) {
      result = [
        ...result,
        Object.hasOwn(desired, readBack)
          ? { op: 'add', path: pointer(readBack), value: desired[readBack] }
          : { op: 'remove', path: pointer(readBack) },
      ];
    } else if (onReadBack && !onAlias && Object.hasOwn(desired, alias)) {
      result = [...result, { op: 'add', path: pointer(alias), value: desired[alias] }];
    }
  }
  return result;
}
