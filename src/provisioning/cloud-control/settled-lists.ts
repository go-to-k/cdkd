/** Which entries of a list AWS shows can speak against the list an update sent. */
import type { UpdateContext } from '../../types/resource/contexts.js';
import { elbv2AttributeKeys } from '../elbv2-attributes-patch.js';
import { holdsStandIn, sameUncutValue } from './unapplied-update.js';

type Bag = Readonly<Record<string, unknown>>;

/** Lists that hold the resource's own tags. A list that only selects by tag must not be here. */
const OWN_TAG_LISTS: ReadonlySet<string> = new Set([
  'Tags',
  'AccessPointTags',
  'BotAliasTags',
  'BotTags',
  'FileSystemTags',
  'FrameworkTags',
  'HealthCheckTags',
  'HostedZoneTags',
  'IdentityPoolTags',
  'PipelineTags',
  'ReportPlanTags',
  'TestBotAliasTags',
]);
/** `ResourceTags` selects resources by tag in the other types that have it. */
const OWN_RESOURCE_TAGS: ReadonlySet<string> = new Set([
  'AWS::Budgets::Budget',
  'AWS::Budgets::BudgetsAction',
  'AWS::CE::AnomalyMonitor',
  'AWS::CE::AnomalySubscription',
  'AWS::Invoicing::InvoiceUnit',
]);

export function isOwnTagList(resourceType: string, name: string): boolean {
  return (
    OWN_TAG_LISTS.has(name) || (name === 'ResourceTags' && OWN_RESOURCE_TAGS.has(resourceType))
  );
}

/** A `Key`/`Value` list AWS reads back whole, with the default of every key not set. */
export function isDefaultedAttributeList(resourceType: string, name: string): boolean {
  if (resourceType === 'AWS::ElasticLoadBalancingProxy::Proxy') return name === 'Attributes';
  return elbv2AttributeKeys(resourceType).includes(name);
}

const member = (entry: unknown, names: readonly string[]): unknown => {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
  const bag = entry as Bag;
  return names.map((name) => bag[name]).find((value) => value !== undefined);
};
const keyOf = (entry: unknown): unknown => member(entry, ['Key', 'key', 'TagKey']);
const listOf = (bag: Bag | undefined, name: string): unknown[] =>
  Array.isArray(bag?.[name]) ? (bag[name] as unknown[]) : [];

/** `live[name]` without the entries AWS holds whatever list was sent. */
export function liveToConfirm(
  resourceType: string,
  name: string,
  sent: unknown,
  live: Bag,
  previous: Bag | undefined,
  context: UpdateContext | undefined
): unknown {
  const held = live[name];
  if (!Array.isArray(sent) || !Array.isArray(held)) return held;
  const own = new Set(sent.map(keyOf));
  if (isOwnTagList(resourceType, name)) {
    return held.filter(
      (entry) => own.has(keyOf(entry)) || !String(keyOf(entry)).startsWith('aws:')
    );
  }
  if (!isDefaultedAttributeList(resourceType, name)) return held;
  const stale = droppedEntries(name, held, previous, context);
  return held.filter((entry) => own.has(keyOf(entry)) || stale(entry));
}

/** Whether AWS still shows an entry the template dropped at the value the template gave it. */
function droppedEntries(
  name: string,
  held: readonly unknown[],
  previous: Bag | undefined,
  context: UpdateContext | undefined
): (entry: unknown) => boolean {
  const recorded = context?.unsettledRecordedValues;
  const before = listOf(previous, name);
  // An unsettled previous side is AWS's own list: its keys are not the template's.
  const readBack = held.every((entry) => before.some((old) => keyOf(old) === keyOf(entry)));
  const set = recorded?.[name] !== undefined ? listOf(recorded, name) : readBack ? [] : before;
  const forward = new Set(listOf(context?.unsettledForwardValues, name).map(keyOf));
  return (entry) => {
    const key = keyOf(entry);
    const value = member(entry, ['Value']);
    const given = set.filter((old) => keyOf(old) === key).map((old) => member(old, ['Value']));
    if (given.length === 0) return forward.has(key);
    return given.some((old) => holdsStandIn(old) || sameUncutValue(old, value));
  };
}
