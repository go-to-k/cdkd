import type { ReadCurrentStateContext } from '../types/resource.js';
import { hasOwnKey } from '../utils/own-keys.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import {
  previousMaySurvive,
  type TemplatePolicies,
  type WriterRecord,
} from './iam-sibling-managed-policies.js';
import { isRedactedRecordedValue } from './redacted-delete-address.js';

const BUS_TYPE = 'AWS::Events::EventBus';
const STATEMENT_TYPE = 'AWS::Events::EventBusPolicy';
export const BUS_POLICY_KEY = 'Policy';

type Bag = Record<string, unknown>;
interface Bus {
  resourceType: string;
  physicalId: string | undefined;
  properties: Bag | undefined;
}

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const holdsRedaction = (value: unknown): boolean =>
  holdsMaskLeaf(value) || valueMentionsDynamicReference(value);

const sidOf = (statement: unknown): string | undefined =>
  isBag(statement) && typeof statement['Sid'] === 'string' ? statement['Sid'] : undefined;

const busNameOf = (value: string): string => value.replace(/^arn:[^:]+:events:.*:event-bus\//, '');

/** `undefined` where the value is not a policy cdkd can take apart. */
export function busStatementsOf(policy: unknown): unknown[] | undefined {
  if (policy === undefined || policy === null || policy === '') return [];
  if (!isBag(policy)) return undefined;
  const statement = policy['Statement'];
  if (statement === undefined) return [];
  return Array.isArray(statement) ? (statement as unknown[]) : [statement];
}

/**
 * The statement ids other resources write on a bus whose template sets no policy. `undefined`
 * where the template sets one, or where a resource's statement cannot be told from another.
 */
function siblingSids(
  { resourceType, physicalId, properties }: Bus,
  context: ReadCurrentStateContext | undefined
): ReadonlySet<string> | undefined {
  if (resourceType !== BUS_TYPE || hasOwnKey(properties ?? {}, BUS_POLICY_KEY)) return undefined;
  if (context?.siblings === undefined || !physicalId) return undefined;
  const sids = new Set<string>();
  for (const sibling of Object.values(context.siblings)) {
    if (sibling.resourceType !== STATEMENT_TYPE) continue;
    if (!isBag(sibling.properties)) return undefined;
    const bus = sibling.properties['EventBusName'] ?? 'default';
    if (typeof bus !== 'string' || isRedactedRecordedValue(bus)) return undefined;
    if (busNameOf(bus) !== busNameOf(physicalId)) continue;
    const sid = sibling.properties['StatementId'];
    // Every state write drops the policy of a bus beside such a resource.
    if (typeof sid !== 'string' || holdsRedaction(sibling.properties)) return undefined;
    sids.add(sid);
  }
  return sids;
}

const isOwned = (sids: ReadonlySet<string>, statement: unknown): boolean =>
  sids.has(sidOf(statement) ?? '');

const without = (bag: Bag, key: string): Bag => {
  const { [key]: _removed, ...rest } = bag;
  return rest;
};

/** Key order says nothing, and a statement without an id is known by its content only. */
const contentOf = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    isBag(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
      : item
  );
const identityOf = (statement: unknown): string => sidOf(statement) ?? contentOf(statement);

/**
 * Both sides with only the statements no other resource writes. A recorded one that AWS lost is
 * left out, so that a revert never grants access again. `undefined`: the policy is not compared.
 */
export function comparedBusPolicy(
  bus: Bus,
  sides: { baseline: Bag; aws: Bag },
  context: ReadCurrentStateContext | undefined
): { baseline: Bag; aws: Bag } | undefined {
  const sids = siblingSids(bus, context);
  const live = busStatementsOf(sides.aws[BUS_POLICY_KEY]);
  const recorded = busStatementsOf(sides.baseline[BUS_POLICY_KEY]);
  if (sids === undefined || live === undefined || recorded === undefined) return undefined;
  const added = live.filter((statement) => !isOwned(sids, statement));
  if (added.length === 0) {
    return {
      baseline: without(sides.baseline, BUS_POLICY_KEY),
      aws: without(sides.aws, BUS_POLICY_KEY),
    };
  }
  const held = new Set(added.map(identityOf));
  const known = recorded.filter(
    (statement) => !isOwned(sids, statement) && held.has(identityOf(statement))
  );
  const document = sides.aws[BUS_POLICY_KEY] as Bag;
  return {
    baseline: { ...sides.baseline, [BUS_POLICY_KEY]: { ...document, Statement: known } },
    aws: { ...sides.aws, [BUS_POLICY_KEY]: { ...document, Statement: added } },
  };
}

const holds = (statements: readonly unknown[], statement: unknown): boolean =>
  statements.some((other) => contentOf(other) === contentOf(statement));

/**
 * Whether every statement in `live` that `recorded` lacks can be taken off by its id. One without
 * an id, or changed under a recorded id, needs a write of the whole document, which would undo
 * what another writer puts there meanwhile or grant access again.
 */
export function onlyAddsRemovableStatements(recorded: unknown, live: unknown): boolean {
  const before = busStatementsOf(recorded);
  const after = busStatementsOf(live);
  if (before === undefined || after === undefined) return false;
  const sids = [...before, ...after.filter((statement) => !holds(before, statement))].map(sidOf);
  return after.every((statement) => {
    const sid = sidOf(statement);
    return (
      holds(before, statement) ||
      (sid !== undefined && sids.filter((other) => other === sid).length === 1)
    );
  });
}

/** What a revert sends: AWS's policy, less the statements it can take off by id. */
export function busPolicyRevertDesired(
  bus: Bus,
  desired: Bag,
  aws: Bag,
  context: ReadCurrentStateContext | undefined
): Bag {
  if (bus.resourceType !== BUS_TYPE || hasOwnKey(bus.properties ?? {}, BUS_POLICY_KEY)) {
    return desired;
  }
  if (!hasOwnKey(aws, BUS_POLICY_KEY)) return without(desired, BUS_POLICY_KEY);
  const live = busStatementsOf(aws[BUS_POLICY_KEY]);
  const recorded = busStatementsOf(desired[BUS_POLICY_KEY]);
  const sids = siblingSids(bus, context);
  // Left out, it is left as AWS has it.
  if (sids === undefined && !hasOwnKey(desired, BUS_POLICY_KEY)) return desired;
  const kept =
    sids === undefined || live === undefined || recorded === undefined
      ? undefined
      : live.filter(
          (statement) =>
            isOwned(sids, statement) ||
            !onlyAddsRemovableStatements({ Statement: recorded }, { Statement: [statement] }) ||
            holds(recorded, statement)
        );
  return {
    ...desired,
    [BUS_POLICY_KEY]:
      kept === undefined || kept.length === live?.length
        ? aws[BUS_POLICY_KEY]
        : { ...(aws[BUS_POLICY_KEY] as Bag), Statement: kept },
  };
}

/**
 * `baseline` with only the statements the earlier one records. One another resource writes is
 * left out too: it is compared on that resource, and must not count as expected once that is gone.
 */
export function withoutAddedBusStatements(
  bus: Bus,
  baseline: Bag,
  earlier: Bag,
  context: ReadCurrentStateContext | undefined
): Bag {
  const sids = siblingSids(bus, context);
  const live = busStatementsOf(baseline[BUS_POLICY_KEY]);
  const recorded = busStatementsOf(earlier[BUS_POLICY_KEY]);
  if (sids === undefined || live === undefined || recorded === undefined) return baseline;
  const known = new Map(recorded.map((statement) => [identityOf(statement), statement]));
  const kept = live.flatMap((statement) => {
    const was = isOwned(sids, statement) ? undefined : known.get(identityOf(statement));
    return was === undefined ? [] : [was];
  });
  if (contentOf(kept) === contentOf(live)) return baseline;
  return kept.length === 0
    ? without(baseline, BUS_POLICY_KEY)
    : {
        ...baseline,
        [BUS_POLICY_KEY]: { ...(baseline[BUS_POLICY_KEY] as Bag), Statement: kept },
      };
}

/** The ids to take off where a write does nothing but remove statements that have one. */
export function removedStatementIds(previous: unknown, desired: unknown): string[] | undefined {
  const before = busStatementsOf(previous);
  const after = busStatementsOf(desired);
  if (before === undefined || after === undefined || !isBag(previous) || !isBag(desired)) {
    return undefined;
  }
  if (contentOf(without(previous, 'Statement')) !== contentOf(without(desired, 'Statement'))) {
    return undefined;
  }
  if (!after.every((statement) => holds(before, statement))) return undefined;
  if (!onlyAddsRemovableStatements(desired, previous)) return undefined;
  const removed = before.filter((statement) => !holds(after, statement)).map(sidOf);
  return removed.length === 0 ? undefined : (removed as string[]);
}

type Records = Readonly<Record<string, WriterRecord>>;

/** The bus and the statement id a resource writes, `undefined` where they cannot be read. */
function writtenSid(record: WriterRecord): { bus: string; sid: string } | undefined {
  const bus = record.properties?.['EventBusName'] ?? 'default';
  const sid = record.properties?.['StatementId'];
  return typeof bus !== 'string' ||
    typeof sid !== 'string' ||
    isRedactedRecordedValue(bus) ||
    isRedactedRecordedValue(sid)
    ? undefined
    : { bus: busNameOf(bus), sid };
}

/** By bus, the ids of the statements whose resource this deploy removed. */
export function busStatementsStoppedWriting(
  previous: Records,
  next: Records,
  oldMaySurvive: (logicalId: string) => boolean,
  templatePolicies: TemplatePolicies | undefined
): Map<string, ReadonlySet<string>> {
  const out = new Map<string, ReadonlySet<string>>();
  const writers = Object.values(next).filter((record) => record.resourceType === STATEMENT_TYPE);
  const still = writers.map(writtenSid);
  if (still.includes(undefined)) return out;
  const stopped = Object.entries(previous).flatMap(([logicalId, record]) => {
    if (record.resourceType !== STATEMENT_TYPE) return [];
    const was = writtenSid(record);
    if (was === undefined) return [];
    if (still.some((now) => now!.bus === was.bus && now!.sid === was.sid)) return [];
    return previousMaySurvive(logicalId, record, next, oldMaySurvive, templatePolicies)
      ? []
      : [was];
  });
  if (stopped.length === 0) return out;
  for (const [logicalId, { resourceType, physicalId }] of Object.entries(next)) {
    if (resourceType !== BUS_TYPE || typeof physicalId !== 'string') continue;
    const sids = stopped.filter(({ bus }) => bus === busNameOf(physicalId)).map(({ sid }) => sid);
    if (sids.length > 0) out.set(logicalId, new Set(sids));
  }
  return out;
}

/** Left in the snapshot, the same access granted again by hand would count as expected. */
export function withoutStoppedBusStatements(
  observed: Bag,
  stopped: ReadonlySet<string>,
  properties: Bag | undefined
): Bag {
  const recorded = busStatementsOf(observed[BUS_POLICY_KEY]);
  if (recorded === undefined || hasOwnKey(properties ?? {}, BUS_POLICY_KEY)) return observed;
  const kept = recorded.filter((statement) => !isOwned(stopped, statement));
  if (kept.length === recorded.length) return observed;
  if (kept.length === 0) return without(observed, BUS_POLICY_KEY);
  const document = observed[BUS_POLICY_KEY] as Bag;
  return { ...observed, [BUS_POLICY_KEY]: { ...document, Statement: kept } };
}
