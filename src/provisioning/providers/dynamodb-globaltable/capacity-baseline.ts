import { asRecord } from './capacity.js';
import { localReplicaEntry } from './replica-shape.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../write-only-snapshot.generated.js';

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
 * How one capacity block a baseline lacks is completed, given the live block
 * and the declared one at `path` (the GlobalTable property path, `*` for a
 * list entry); `undefined` leaves it absent.
 */
type FillBlock = (live: unknown, declared: unknown, path: readonly string[]) => unknown;

const GLOBAL_TABLE = 'AWS::DynamoDB::GlobalTable';

/**
 * `block` (the value at `path`) without the members the schema declares
 * write-only below it (`SeedCapacity`): the read-back never returns one, so a
 * declared value copied into the baseline would differ from every read
 * (go-to-k/cdkd#7471 review).
 */
function withoutWriteOnly(block: unknown, path: readonly string[]): unknown {
  let out = block;
  for (const writeOnly of WRITE_ONLY_PATHS_SNAPSHOT.get(GLOBAL_TABLE) ?? []) {
    if (writeOnly.length <= path.length) continue;
    if (!path.every((segment, i) => writeOnly[i] === segment)) continue;
    out = deleteAt(out, writeOnly.slice(path.length));
  }
  return out;
}

/** `value` without the member at `rest` (plain objects only). */
function deleteAt(value: unknown, rest: readonly string[]): unknown {
  if (!isPlainObject(value) || rest.length === 0) return value;
  const [head, ...tail] = rest;
  if (!Object.hasOwn(value, head!)) return value;
  const copy = { ...value };
  if (tail.length === 0) delete copy[head!];
  else copy[head!] = deleteAt(value[head!], tail);
  return copy;
}

/**
 * One index list: each baseline entry lacking `member` is completed by
 * `fill`. With `addFrom`, an index the `source` list names and the
 * baseline's list omits is added when `addFrom` names it (the table's own
 * indexes), so an index nobody recorded is never invented.
 */
function completeIndexList(
  baselineList: unknown,
  awsList: unknown,
  declaredList: unknown,
  member: string,
  path: readonly string[],
  fill: FillBlock,
  addFrom?: { names: ReadonlySet<string>; source: unknown }
): unknown {
  const base: unknown[] = Array.isArray(baselineList) ? baselineList : [];
  let changed = false;
  const blockPath = [...path, '*', member];
  const filled = (name: string): unknown =>
    fill(
      entryByKey(awsList, 'IndexName', name)?.[member],
      entryByKey(declaredList, 'IndexName', name)?.[member],
      blockPath
    );
  const out = base.map((element) => {
    const entry = asRecord(element);
    const name = entry?.['IndexName'];
    if (!entry || typeof name !== 'string' || !lacks(entry[member])) return element;
    const block = filled(name);
    if (block === undefined) return element;
    changed = true;
    return { ...entry, [member]: block };
  });
  if (addFrom !== undefined && Array.isArray(addFrom.source)) {
    for (const element of addFrom.source) {
      const name = asRecord(element)?.['IndexName'];
      if (typeof name !== 'string' || !addFrom.names.has(name)) continue;
      if (entryByKey(base, 'IndexName', name) !== undefined) continue;
      const block = filled(name);
      if (block === undefined) continue;
      changed = true;
      out.push({ IndexName: name, [member]: block });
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
 * `WriteProvisionedThroughputSettings: {}`, no `BillingMode` and no replica,
 * index or replica index capacity. Compared as is against the read-back that
 * now holds them, every untouched provisioned table would drift.
 *
 * The mode: that read-back always wrote `WriteProvisionedThroughputSettings`,
 * as `{}` for a table AWS reported no mode for, and wrote `BillingMode`
 * whenever AWS reported one, so a baseline holding an EMPTY write block
 * without a mode recorded a PROVISIONED table, whatever the template or the
 * live table now say. It takes `PROVISIONED`. Any other baseline without a
 * mode takes the declared mode, else the read-back's: a template bag (the
 * baseline of a record without `observedProperties`) may declare a populated
 * write block and no mode, which cdkd creates on demand (go-to-k/cdkd#7471
 * review). `drift
 * --revert` sends this baseline, and `update()` reads a bag without a mode as
 * on-demand and drops its capacity.
 *
 * Each capacity block the baseline lacks while the read-back holds one takes
 * the value the TEMPLATE declares there (what the deploy sent), laid over the
 * live block so a member the template leaves to AWS compares equal
 * (`overlayDeclared`), without the members the schema declares write-only
 * (`SeedCapacity`), which no read returns. A capacity changed out of band is
 * reported from the first drift after the upgrade, against the declared
 * value; an undeclared block takes the live one and is compared from the next
 * capture on, as CloudFormation compares only declared values.
 *
 * When the baseline's mode is PROVISIONED and the table now reports
 * PAY_PER_REQUEST (switched out of band), the live blocks are empty, so each
 * block takes the DECLARED value whole (write-only members included): the
 * comparison reports it, and `drift --revert` sends the template's capacity
 * with the flip instead of `update()`'s 5/5 default (go-to-k/cdkd#7471
 * review).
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
 * provisioned reports its capacity beside the mode.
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
  if (baseline['BillingMode'] === undefined) {
    if (Object.hasOwn(baseline, WRITE_SETTINGS) && lacks(baseline[WRITE_SETTINGS])) {
      set('BillingMode', 'PROVISIONED');
    } else if (typeof aws['BillingMode'] === 'string') {
      set(
        'BillingMode',
        typeof declared['BillingMode'] === 'string' ? declared['BillingMode'] : aws['BillingMode']
      );
    }
  }
  if (out['BillingMode'] === 'PAY_PER_REQUEST') return out;

  const switchedToOnDemand =
    out['BillingMode'] === 'PROVISIONED' && aws['BillingMode'] === 'PAY_PER_REQUEST';
  const fill: FillBlock = switchedToOnDemand
    ? (_live, declaredBlock) => (holds(declaredBlock) ? declaredBlock : undefined)
    : (live, declaredBlock, path) =>
        holds(live) ? withoutWriteOnly(overlayDeclared(live, declaredBlock), path) : undefined;

  if (lacks(baseline[WRITE_SETTINGS])) {
    const block = fill(aws[WRITE_SETTINGS], declared[WRITE_SETTINGS], [WRITE_SETTINGS]);
    if (block !== undefined) set(WRITE_SETTINGS, block);
  }

  if (Array.isArray(baseline['GlobalSecondaryIndexes'])) {
    set(
      'GlobalSecondaryIndexes',
      completeIndexList(
        baseline['GlobalSecondaryIndexes'],
        aws['GlobalSecondaryIndexes'],
        declared['GlobalSecondaryIndexes'],
        WRITE_SETTINGS,
        ['GlobalSecondaryIndexes'],
        fill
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
      if (lacks(entry[READ_SETTINGS])) {
        const block = fill(live[READ_SETTINGS], declaredReplica?.[READ_SETTINGS], [
          'Replicas',
          '*',
          READ_SETTINGS,
        ]);
        if (block !== undefined) next = { ...next, [READ_SETTINGS]: block };
      }
      const indexes = completeIndexList(
        entry['GlobalSecondaryIndexes'],
        live['GlobalSecondaryIndexes'],
        declaredReplica?.['GlobalSecondaryIndexes'],
        READ_SETTINGS,
        ['Replicas', '*', 'GlobalSecondaryIndexes'],
        fill,
        {
          names: tableIndexes,
          source: switchedToOnDemand
            ? declaredReplica?.['GlobalSecondaryIndexes']
            : live['GlobalSecondaryIndexes'],
        }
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
