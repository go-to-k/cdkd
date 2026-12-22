/** Lists AWS reads back with entries nobody sent. */
import type { UpdateContext } from '../../types/resource/contexts.js';
import { elbv2AttributeKeys } from '../elbv2-attributes-patch.js';
import { holdsStandIn, showsDesired } from './unapplied-update.js';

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
const valueOf = (entry: unknown): unknown => member(entry, ['Value']);
const listOf = (bag: Bag | undefined, name: string): unknown[] =>
  Array.isArray(bag?.[name]) ? (bag[name] as unknown[]) : [];

/**
 * Whether AWS shows the sent list, leaving out the entries it holds whatever list was sent.
 * Undefined for a list with no such entries.
 */
export function sentListShown(
  resourceType: string,
  name: string,
  sent: unknown,
  live: Bag,
  previous?: Bag,
  context?: UpdateContext
): boolean | undefined {
  const held = live[name];
  if (!Array.isArray(sent) || !Array.isArray(held)) return undefined;
  const own = new Set(sent.map(keyOf));
  if (isOwnTagList(resourceType, name)) {
    const system = (entry: unknown): boolean => String(keyOf(entry)).startsWith('aws:');
    return showsDesired(
      sent,
      held.filter((entry) => own.has(keyOf(entry)) || !system(entry))
    );
  }
  if (!isDefaultedAttributeList(resourceType, name)) return undefined;
  const values = new Map(held.map((entry) => [keyOf(entry), valueOf(entry)]));
  // Exact text: an S3 prefix is one of these values, and its case matters.
  return (
    sent.every(
      (entry) =>
        holdsStandIn(valueOf(entry)) ||
        (values.has(keyOf(entry)) && String(values.get(keyOf(entry))) === String(valueOf(entry)))
    ) &&
    !held.some((entry) => !own.has(keyOf(entry)) && dropped(name, entry, held, previous, context))
  );
}

/** Whether AWS still shows a key the template dropped as it was before the update. */
function dropped(
  name: string,
  entry: unknown,
  held: readonly unknown[],
  previous: Bag | undefined,
  context: UpdateContext | undefined
): boolean {
  const key = keyOf(entry);
  const at = (list: readonly unknown[]): unknown[] =>
    list.filter((old) => keyOf(old) === key).map(valueOf);
  const before = listOf(previous, name);
  const recorded = context?.unsettledRecordedValues;
  // The previous side of an unsettled property is AWS's own list, whose keys are not the template's.
  const readBack = held.every((shown) => before.some((old) => keyOf(old) === keyOf(shown)));
  const template = recorded?.[name] !== undefined ? listOf(recorded, name) : readBack ? [] : before;
  const given = at(template);
  if (given.length === 0) {
    return listOf(context?.unsettledForwardValues, name).some((old) => keyOf(old) === key);
  }
  // A failed update can have left a third value, which only the read before this one shows.
  return [...given, ...at(before)].some(
    (old) => holdsStandIn(old) || String(old) === String(valueOf(entry))
  );
}
