/**
 * AWS creates a job without `GlueVersion` with no worker settings and Python 2. Any `UpdateJob` then
 * makes it `G.1X` workers of the same capacity and Python 3.
 */
import type {
  MirroredMember,
  ReadCurrentStateContext,
  UpdateContext,
} from '../../../types/resource.js';
import { keyOrderFreeJson } from '../../../deployment/deploy-value-equality.js';
import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';
import type { GlueJobProvider } from '../glue-provider.js';
import { asRecord } from './shared.js';

type Bag = Record<string, unknown>;

const FILLED_WORKER_TYPE = 'G.1X';
const FILLED_PYTHON_VERSION = '3';
const WORKER_KEYS = ['WorkerType', 'NumberOfWorkers'] as const;
const CAPACITY_KEYS = ['MaxCapacity', 'AllocatedCapacity'] as const;

function settingsOf(bag: Readonly<Bag> | undefined): Bag {
  const { Tags: _tags, ...settings } = bag ?? {};
  return settings;
}

const settingsDiffer = (a: Bag, b: Bag): boolean =>
  keyOrderFreeJson(settingsOf(a)) !== keyOrderFreeJson(settingsOf(b));

/**
 * A rotated secret reaches the job with any update, and a read of a job that was not sent it could
 * store the old value. The bags can be resolved: the record and its baseline show where one was.
 */
function maySettingsHoldSecret(previous: Bag, context: UpdateContext | undefined): boolean {
  const recorded = context?.recordSecretProperties;
  const restored = context?.restoredObservedProperties;
  return (
    [...(recorded ?? [])].some((key) => key !== 'Tags') ||
    [previous, restored].some((bag) => holdsSecretDerivedEntry(settingsOf(bag))) ||
    (context?.replayingState === true && recorded === undefined && restored === undefined)
  );
}

/** An update with no change at all still sends `UpdateJob`: the caller has a reason cdkd cannot see. */
export function onlyJobTagsChanged(
  properties: Bag,
  previousProperties: Bag,
  context: UpdateContext | undefined
): boolean {
  if ([...(context?.unsettledProperties ?? [])].some((key) => key !== 'Tags')) return false;
  if (maySettingsHoldSecret(previousProperties, context)) return false;
  const changed = context?.changedProperties;
  if (changed !== undefined) return changed.size === 1 && changed.has('Tags');
  return (
    keyOrderFreeJson(properties['Tags']) !== keyOrderFreeJson(previousProperties['Tags']) &&
    !settingsDiffer(properties, previousProperties)
  );
}

/**
 * After an update that sent no job setting, a setting AWS reads differently is a change by hand. Only
 * one the earlier baseline lacks is taken from the read.
 */
export function jobSettingsToRecord(
  this: GlueJobProvider,
  physicalId: string,
  read: Bag,
  context: ReadCurrentStateContext | undefined
): Bag {
  const earlier = context?.previousBaseline;
  return context?.afterOwnWrite === true &&
    earlier !== undefined &&
    this.sentUpdateJob.get(physicalId) === false
    ? { ...read, ...settingsOf(earlier) }
    : read;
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
  const sent =
    this.sentUpdateJob.get(String(read['Name'])) ??
    sentFrom.some((from) => settingsDiffer(from, properties));
  if (!sent || command === undefined || command['PythonVersion'] !== undefined) {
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

/** Takes only what AWS derives from the same capacity as the recorded value: no other change. */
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
    // `CreateJob` without a version counts one unit more than the workers hold.
    return Promise.resolve(asRecorded(CAPACITY_KEYS));
  }
  return Promise.resolve({ baseline, aws });
}
