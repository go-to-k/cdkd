/** Add a row only by measurement against CloudFormation. */
import { createHash } from 'node:crypto';
import { UNSETTLED_ITEM_LENGTH_CAP, isUsableAttemptedName } from '../state/unsettled-properties.js';
import type { UpdateContext } from '../types/resource/contexts.js';
import type { ResourceUpdateResult } from '../types/resource/results.js';
import { sameUncutValue } from './cloud-control/unapplied-update.js';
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

/** `unsettledItems` drops a longer name, and a topic ARN can be longer. */
const topicKey = (topic: string): string =>
  topic.length <= UNSETTLED_ITEM_LENGTH_CAP
    ? topic
    : `sha256:${createHash('sha256').update(topic).digest('hex')}`;

/** Entries equal but for their topic as the one configuration that sends them; else as they are. */
function folded(entries: readonly unknown[]): unknown {
  if (entries.length < 2) return entries[0] ?? null;
  const others = (entry: unknown) => ({ ...(entry as Bag), [ENTRY_KEY]: undefined });
  return entries.every((entry) => sameUncutValue(others(entry), others(entries[0])))
    ? { ...(entries[0] as Bag), [ENTRY_KEY]: topicsOf(entries) }
    : entries;
}

export interface AliasSides {
  readonly desired: Bag | undefined;
  /** The bags whose values this stack recorded or sent. */
  readonly owners: readonly (Bag | undefined)[];
  readonly attempted: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  readonly unsettled: ReadonlySet<string> | undefined;
}

export interface AliasRead<T> {
  readonly live: T;
  /** The two spellings, when `live` was split between them. */
  readonly names?: readonly [alias: string, readBack: string];
  /**
   * Set when AWS holds entries this stack never recorded or sent, and the template declares no
   * list: no patch may clear the list then.
   */
  readonly kept?: { readonly others: string[]; readonly own: string[] };
}

/** Both spellings of an alias when either is unsettled: a change of spelling moves the value. */
export function unsettledAliasNames(
  resourceType: string,
  unsettled: ReadonlySet<string> | undefined
): string[] {
  return Object.entries(CC_READ_MODEL_ALIASES.get(resourceType) ?? {})
    .filter((names) => names.some((name) => unsettled?.has(name)))
    .flat();
}

/**
 * `live` with the entries of a declared singular under its name (`null`: AWS shows none) and the
 * others under the list's.
 */
export function withAliasesRead<T extends Bag | undefined>(
  resourceType: string,
  live: T,
  sides: AliasSides
): AliasRead<T> {
  const [alias, readBack] = unsettledAliasNames(resourceType, sides.unsettled);
  if (live === undefined || alias === undefined || readBack === undefined) return { live };
  // Cloud Control leaves the list out when AWS holds none.
  const list = live[readBack] ?? (Object.keys(live).length > 0 ? [] : undefined);
  if (!Array.isArray(list) || live[alias] !== undefined) return { live };
  const single = sides.desired?.[alias] ?? undefined;
  const declaredList = sides.desired?.[readBack] ?? undefined;
  const wanted = new Set(topicsOf(single));
  if (topicsOf(declaredList).some((topic) => wanted.has(topic))) return { live };

  const isWanted = (entry: unknown) => topicsOf(entry).some((topic) => wanted.has(topic));
  const rest = list.filter((entry) => !isWanted(entry));
  const owned = new Set([
    ...sides.owners.flatMap((bag) => [alias, readBack].flatMap((name) => topicsOf(bag?.[name]))),
    ...[alias, readBack].flatMap((name) => [...(sides.attempted?.get(name) ?? [])]),
  ]);
  const isOwn = (topic: string) => owned.has(topic) || owned.has(topicKey(topic));
  const others = declaredList === undefined ? topicsOf(rest).filter((t) => !isOwn(t)) : [];
  const { [readBack]: _list, ...out }: Record<string, unknown> = live;
  if (single !== undefined) out[alias] = folded(list.filter(isWanted));
  if (others.length === 0 && (rest.length > 0 || declaredList !== undefined)) out[readBack] = rest;
  return {
    live: out as T,
    names: [alias, readBack],
    ...(others.length > 0 && { kept: { others, own: topicsOf(rest).filter(isOwn) } }),
  };
}

/** `previous` with both spellings as `read` shows them, so that the patch follows that read. */
export function withAliasesPrevious(
  previous: Bag | undefined,
  read: AliasRead<Bag | undefined>
): Record<string, unknown> {
  const out = { ...previous };
  for (const name of read.names ?? []) {
    const value = read.live?.[name] ?? undefined;
    // A previous singular makes the patch clear the whole list.
    if (value === undefined || read.kept !== undefined) delete out[name];
    else out[name] = value;
  }
  return out;
}

export function keptAliasEntriesWarning(
  logicalId: string,
  resourceType: string,
  { others, own }: NonNullable<AliasRead<unknown>['kept']>
): string {
  return (
    `${logicalId} (${resourceType}): AWS also holds a notification to ${others.join(', ')}, which ` +
    `cdkd has no record of sending, so it removed none of them.` +
    (own.length > 0
      ? ` The notification to ${own.join(', ')}, which the template no longer declares, stays too.`
      : '') +
    ` Remove the ones you do not want with 'aws autoscaling delete-notification-configuration'.`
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
      if (topics.length > 0) context?.markAttempted?.(name, topics.map(topicKey));
    }
  }
}

/** The topics of `bags` by the name `unsettledItems` keeps them under, when `keys` has an alias. */
export function ownAliasItems(
  resourceType: string,
  keys: readonly string[],
  bags: readonly (Bag | undefined)[],
  maskSecrets: (text: string) => string = (text) => text
): Record<string, string[]> {
  const names = unsettledAliasNames(resourceType, new Set(keys));
  const topics = bags
    .flatMap((bag) => names.flatMap((name) => topicsOf(bag?.[name])))
    .filter((topic) => isUsableAttemptedName(topic) && maskSecrets(topic) === topic)
    .map(topicKey);
  return topics.length > 0 ? { [names[1]!]: [...new Set(topics)] } : {};
}

/**
 * `result` with both spellings unsettled when either is, and every topic this stack recorded or
 * sent: the record may name none of them by the time AWS drops them.
 */
export function withAliasesLeftUnsettled(
  resourceType: string,
  result: ResourceUpdateResult,
  sides: { readonly previous: Bag; readonly desired: Bag },
  context: UpdateContext | undefined
): ResourceUpdateResult {
  const left = result.leftUnsettled ?? [];
  const names = unsettledAliasNames(resourceType, new Set(left));
  const readBack = names[1];
  if (readBack === undefined) return result;
  // Else `previous` is what AWS showed, other writers' entries included.
  const previousIsOwn =
    context?.desiredFromAwsReadback !== true &&
    unsettledAliasNames(resourceType, context?.unsettledProperties).length === 0;
  const own = ownAliasItems(
    resourceType,
    names,
    [context?.unsettledRecordedValues, previousIsOwn ? sides.previous : undefined, sides.desired],
    context?.maskSecrets
  );
  const given = names.flatMap((name) => [...(context?.unsettledItems?.get(name) ?? [])]);
  return {
    ...result,
    leftUnsettled: [...new Set([...left, ...names])].sort(),
    leftUnsettledItems: {
      ...result.leftUnsettledItems,
      [readBack]: [...new Set([...given, ...(own[readBack] ?? [])])],
    },
  };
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
