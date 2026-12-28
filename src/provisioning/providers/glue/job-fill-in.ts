/**
 * What AWS itself writes into a job. One created without a `GlueVersion` holds no worker settings
 * and Python 2; any `UpdateJob` then makes it `G.1X` workers of the same capacity and Python 3, and
 * counts a declared worker setting's `MaxCapacity` without the unit `CreateJob` adds.
 */
import type { MirroredMember, UpdateContext } from '../../../types/resource.js';
import { keyOrderFreeJson } from '../../../deployment/deploy-value-equality.js';
import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';
import type { GlueJobProvider } from '../glue-provider.js';
import { asRecord } from './shared.js';

type Bag = Record<string, unknown>;

const FILLED_WORKER_TYPE = 'G.1X';
const FILLED_PYTHON_VERSION = '3';
const WORKER_KEYS = ['WorkerType', 'NumberOfWorkers'] as const;
const CAPACITY_KEYS = ['MaxCapacity', 'AllocatedCapacity'] as const;

function settingsThatDiffer(a: Bag, b: Bag): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (key) => key !== 'Tags' && keyOrderFreeJson(a[key]) !== keyOrderFreeJson(b[key])
  );
}

/** An update with no change at all still sends `UpdateJob`: the caller has a reason cdkd cannot see. */
export function onlyJobTagsChanged(
  properties: Bag,
  previousProperties: Bag,
  context: UpdateContext | undefined
): boolean {
  if ([...(context?.unsettledProperties ?? [])].some((key) => key !== 'Tags')) return false;
  // On a deploy the previous side holds secret references, so only the engine can tell.
  const changed = context?.changedProperties;
  if (changed !== undefined) return changed.size === 1 && changed.has('Tags');
  return (
    keyOrderFreeJson(properties['Tags']) !== keyOrderFreeJson(previousProperties['Tags']) &&
    settingsThatDiffer(properties, previousProperties).length === 0
  );
}

/** `UpdateJob` sets an undeclared `Command.PythonVersion`, whatever it was before. */
export function jobGetMirroredMembers(
  this: GlueJobProvider,
  _resourceType: string,
  properties: Bag,
  sentFrom: readonly Bag[],
  read: Bag
): Promise<MirroredMember[]> {
  const command = asRecord(properties['Command']);
  // A secret differs from its own reference without having been sent.
  const updated =
    this.updatedJobs.has(String(read['Name'])) ||
    sentFrom.some((from) =>
      settingsThatDiffer(from, properties).some(
        (key) => !holdsSecretDerivedEntry([from[key], properties[key]])
      )
    );
  if (!updated || command === undefined || command['PythonVersion'] !== undefined) {
    return Promise.resolve([]);
  }
  return Promise.resolve([
    {
      path: ['Command', 'PythonVersion'],
      holdsDeclared: (live) => live === FILLED_PYTHON_VERSION,
    },
  ]);
}

const isUnset = (value: unknown): boolean => value === undefined || value === '' || value === 0;

/**
 * A revert's `UpdateJob` fills these in too, and no new baseline is read after it. Only the spelling
 * AWS derives from the same capacity is taken as the recorded one; any other value is a change.
 */
export function jobCanonicalizeDriftPair(
  _resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties?: Bag
): Promise<{ baseline: Bag; aws: Bag }> {
  const undeclared = (keys: readonly string[]): boolean =>
    keys.every((key) => properties?.[key] === undefined);
  const asRecorded = (keys: readonly string[]): { baseline: Bag; aws: Bag } => ({
    baseline,
    aws: {
      ...aws,
      ...Object.fromEntries(
        keys.filter((key) => Object.hasOwn(baseline, key)).map((key) => [key, baseline[key]])
      ),
    },
  });
  if (undeclared(WORKER_KEYS) && WORKER_KEYS.every((key) => isUnset(baseline[key]))) {
    const filled =
      aws['WorkerType'] === FILLED_WORKER_TYPE &&
      typeof aws['NumberOfWorkers'] === 'number' &&
      aws['NumberOfWorkers'] === aws['MaxCapacity'];
    if (filled) return Promise.resolve(asRecorded(WORKER_KEYS));
  } else if (
    undeclared(CAPACITY_KEYS) &&
    WORKER_KEYS.every((key) => !isUnset(aws[key]) && baseline[key] === aws[key])
  ) {
    return Promise.resolve(asRecorded(CAPACITY_KEYS));
  }
  return Promise.resolve({ baseline, aws });
}
