import { asRecord } from './capacity.js';
import { localReplicaEntry } from './replica-shape.js';

const WRITE_SETTINGS = 'WriteProvisionedThroughputSettings';
const READ_SETTINGS = 'ReadProvisionedThroughputSettings';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A capacity block the baseline holds nothing in: absent, `null` or `{}`. */
function lacks(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (isPlainObject(value) && Object.keys(value).length === 0)
  );
}

/** A capacity block the readback reports a value in. */
function holds(value: unknown): boolean {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

/**
 * The live `aws` block with each member the template declares set to the
 * declared value (recursively), so the comparison reports a declared member
 * AWS no longer holds and passes a member the template leaves to AWS (an
 * auto-scaling default). A declared scalar whose string form equals the live
 * one (a template's `"2"`, the API's `2`) takes the live spelling.
 */
function overlayDeclared(aws: unknown, declared: unknown): unknown {
  if (declared === undefined || declared === null) return aws;
  if (isPlainObject(aws) && isPlainObject(declared)) {
    const out: Record<string, unknown> = { ...aws };
    for (const [key, value] of Object.entries(declared)) {
      out[key] = overlayDeclared(aws[key], value);
    }
    return out;
  }
  if (
    (typeof declared === 'string' || typeof declared === 'number') &&
    (typeof aws === 'string' || typeof aws === 'number') &&
    String(declared) === String(aws)
  ) {
    return aws;
  }
  return declared;
}

function entryByKey(
  list: unknown,
  key: string,
  name: unknown
): Record<string, unknown> | undefined {
  if (!Array.isArray(list)) return undefined;
  for (const element of list) {
    const entry = asRecord(element);
    if (entry && entry[key] === name) return entry;
  }
  return undefined;
}

/**
 * One index list: each baseline entry lacking `member` takes the readback's,
 * under the declaration. With `addFrom`, an index the readback reports and
 * the baseline's list omits is added when `addFrom` names it (the table's
 * own indexes), so an index nobody recorded is never invented.
 */
function completeIndexList(
  baselineList: unknown,
  awsList: unknown,
  declaredList: unknown,
  member: string,
  addFrom?: ReadonlySet<string>
): unknown {
  if (!Array.isArray(awsList)) return baselineList;
  const base: unknown[] = Array.isArray(baselineList) ? baselineList : [];
  let changed = false;
  const out = base.map((element) => {
    const entry = asRecord(element);
    const name = entry?.['IndexName'];
    if (!entry || typeof name !== 'string' || !lacks(entry[member])) return element;
    const live = entryByKey(awsList, 'IndexName', name)?.[member];
    if (!holds(live)) return element;
    changed = true;
    return {
      ...entry,
      [member]: overlayDeclared(live, entryByKey(declaredList, 'IndexName', name)?.[member]),
    };
  });
  if (addFrom !== undefined) {
    for (const element of awsList) {
      const live = asRecord(element);
      const name = live?.['IndexName'];
      if (typeof name !== 'string' || !addFrom.has(name) || !holds(live?.[member])) continue;
      if (entryByKey(base, 'IndexName', name) !== undefined) continue;
      changed = true;
      out.push({
        IndexName: name,
        [member]: overlayDeclared(
          live![member],
          entryByKey(declaredList, 'IndexName', name)?.[member]
        ),
      });
    }
  }
  if (!changed) return baselineList;
  return out;
}

/**
 * go-to-k/cdkd#7462: complete a drift baseline written before the read-back
 * read a provisioned table's capacity.
 *
 * DynamoDB reports no `BillingModeSummary` for a table created PROVISIONED,
 * and the read-back read capacity only under a reported PROVISIONED, so the
 * `observedProperties` it captured for such a table carry
 * `WriteProvisionedThroughputSettings: {}` and no replica, index or replica
 * index capacity. Compared as is against the read-back that now holds them,
 * every untouched provisioned table would drift.
 *
 * A baseline without `BillingMode` (the read-back emitted none for such a
 * table) takes the declared mode, else the read-back's: `drift --revert`
 * sends this baseline, and `update()` reads a bag without a mode as
 * on-demand and drops its capacity.
 *
 * Each capacity block the baseline lacks while the read-back holds one takes
 * the value the TEMPLATE declares there (what the deploy sent), laid over the
 * live block so a member the template leaves to AWS compares equal
 * (`overlayDeclared`). A capacity changed out of band is therefore reported
 * from the first drift after the upgrade, against the declared value; an
 * undeclared block takes the live one and is compared from the next capture
 * on, as CloudFormation compares only declared values.
 *
 * The blocks: the table's `WriteProvisionedThroughputSettings`; each
 * `GlobalSecondaryIndexes[]` entry's write settings; each `Replicas[]` entry's
 * `ReadProvisionedThroughputSettings`, and its `GlobalSecondaryIndexes[]` read
 * settings, where an index the baseline's own top-level list names is added
 * when the replica's list lacks it.
 *
 * Why it hides nothing that was compared: a baseline written by the current
 * read-back holds every one of these blocks for a provisioned table, so only
 * a baseline that never recorded the block is completed. A baseline on
 * demand (`BillingMode: PAY_PER_REQUEST`) gets no capacity, so a move to
 * provisioned reports its capacity beside the mode. `drift --revert` sends
 * the completed baseline: the declared capacity, which is the template's.
 *
 * Pure, non-mutating, and identity-returning when nothing applies.
 */
export function completeCapacityBaseline(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): Record<string, unknown> {
  const declared = properties ?? {};
  let out = baseline;
  const set = (key: string, value: unknown): void => {
    if (value === out[key]) return;
    if (out === baseline) out = { ...baseline };
    out[key] = value;
  };
  if (baseline['BillingMode'] === undefined && typeof aws['BillingMode'] === 'string') {
    set(
      'BillingMode',
      typeof declared['BillingMode'] === 'string' ? declared['BillingMode'] : aws['BillingMode']
    );
  }
  if (out['BillingMode'] === 'PAY_PER_REQUEST') return out;

  if (lacks(baseline[WRITE_SETTINGS]) && holds(aws[WRITE_SETTINGS])) {
    set(WRITE_SETTINGS, overlayDeclared(aws[WRITE_SETTINGS], declared[WRITE_SETTINGS]));
  }

  if (Array.isArray(baseline['GlobalSecondaryIndexes'])) {
    set(
      'GlobalSecondaryIndexes',
      completeIndexList(
        baseline['GlobalSecondaryIndexes'],
        aws['GlobalSecondaryIndexes'],
        declared['GlobalSecondaryIndexes'],
        WRITE_SETTINGS
      )
    );
  }

  const tableIndexes = new Set<string>();
  if (Array.isArray(baseline['GlobalSecondaryIndexes'])) {
    for (const element of baseline['GlobalSecondaryIndexes']) {
      const name = asRecord(element)?.['IndexName'];
      if (typeof name === 'string') tableIndexes.add(name);
    }
  }
  const replicas = baseline['Replicas'];
  if (Array.isArray(replicas)) {
    let changed = false;
    const completed = replicas.map((element) => {
      const entry = asRecord(element);
      const region = entry?.['Region'];
      if (!entry || typeof region !== 'string') return element;
      const live = entryByKey(aws['Replicas'], 'Region', region);
      if (!live) return element;
      const declaredReplica = localReplicaEntry(declared, region);
      let next = entry;
      if (lacks(entry[READ_SETTINGS]) && holds(live[READ_SETTINGS])) {
        next = {
          ...next,
          [READ_SETTINGS]: overlayDeclared(live[READ_SETTINGS], declaredReplica?.[READ_SETTINGS]),
        };
      }
      const indexes = completeIndexList(
        entry['GlobalSecondaryIndexes'],
        live['GlobalSecondaryIndexes'],
        declaredReplica?.['GlobalSecondaryIndexes'],
        READ_SETTINGS,
        tableIndexes
      );
      if (indexes !== entry['GlobalSecondaryIndexes']) {
        next = { ...next, GlobalSecondaryIndexes: indexes };
      }
      if (next !== entry) changed = true;
      return next;
    });
    if (changed) set('Replicas', completed);
  }
  return out;
}
