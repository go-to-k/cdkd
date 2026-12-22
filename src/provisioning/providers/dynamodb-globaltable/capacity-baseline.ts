import { asRecord } from './capacity.js';
import { localReplicaEntry } from './replica-shape.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../write-only-snapshot.generated.js';

const WRITE_SETTINGS = 'WriteProvisionedThroughputSettings';
const READ_SETTINGS = 'ReadProvisionedThroughputSettings';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lacks(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (isPlainObject(value) && Object.keys(value).length === 0)
  );
}

function holds(value: unknown): boolean {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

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

type FillBlock = (live: unknown, declared: unknown, path: readonly string[]) => unknown;

const GLOBAL_TABLE = 'AWS::DynamoDB::GlobalTable';

/**
 * Strip write-only members (`SeedCapacity`): no read returns them, so a baseline holding one
 * always drifts.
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

function deleteAt(value: unknown, rest: readonly string[]): unknown {
  if (!isPlainObject(value) || rest.length === 0) return value;
  const [head, ...tail] = rest;
  if (!Object.hasOwn(value, head!)) return value;
  const copy = { ...value };
  if (tail.length === 0) delete copy[head!];
  else copy[head!] = deleteAt(value[head!], tail);
  return copy;
}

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
 * Completes old baselines of PROVISIONED tables (empty write block, no mode or capacity) so they
 * do not falsely drift.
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
