/** Settings that exist only in one mode of a resource: AWS clears them when the mode changes. */
import { defineOwnKey, hasOwnKey } from '../utils/own-keys.js';
import { coerceCfnBoolean } from './config-shape.js';

type Bag = Record<string, unknown>;
type ReadonlyBag = Readonly<Bag>;

interface ModeRule {
  /** The mode a value of the key exists in; `undefined` when it exists in any, or cannot be read. */
  readonly modeAt: Readonly<Record<string, (value: unknown) => string | undefined>>;
  /** Keys that only tune a mode: declaring one does not choose it. */
  readonly tuning?: readonly string[];
  /** The mode of a template whose mode keys name none. */
  readonly unnamed?: (declared: ReadonlyBag) => string | undefined;
  /** What the SDK route's read reports at a key of the mode when nobody set it. */
  readonly defaults?: Readonly<Record<string, ReadonlyBag>>;
}

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const oneOf =
  (...modes: readonly string[]) =>
  (value: unknown): string | undefined =>
    typeof value === 'string' && modes.includes(value) ? value : undefined;
const whenSet =
  (mode: string) =>
  (value: unknown): string | undefined =>
    value === undefined ||
    value === null ||
    value === '' ||
    (isBag(value) && Object.keys(value).length === 0)
      ? undefined
      : mode;

const MODE_RULES: Readonly<Record<string, ModeRule>> = {
  'AWS::DynamoDB::Table': {
    modeAt: {
      BillingMode: oneOf('PROVISIONED', 'PAY_PER_REQUEST'),
      // An on-demand table reads back 0 / 0.
      ProvisionedThroughput: (value) =>
        isBag(value) && Number(value['ReadCapacityUnits']) > 0 ? 'PROVISIONED' : undefined,
      OnDemandThroughput: whenSet('PAY_PER_REQUEST'),
    },
    tuning: ['OnDemandThroughput'],
    defaults: {
      PAY_PER_REQUEST: { ProvisionedThroughput: { ReadCapacityUnits: 0, WriteCapacityUnits: 0 } },
    },
  },
  'AWS::Kinesis::Stream': {
    modeAt: {
      StreamModeDetails: (value) =>
        isBag(value) ? oneOf('PROVISIONED', 'ON_DEMAND')(value['StreamMode']) : undefined,
      ShardCount: whenSet('PROVISIONED'),
      RecordDistributionStrategy: whenSet('ON_DEMAND'),
    },
    tuning: ['RecordDistributionStrategy'],
    defaults: {
      PROVISIONED: { StreamModeDetails: { StreamMode: 'PROVISIONED' } },
      ON_DEMAND: { RecordDistributionStrategy: 'USER_PARTITION_KEY' },
    },
  },
  'AWS::SQS::Queue': {
    modeAt: {
      KmsMasterKeyId: (value) =>
        value === '' ? 'not-kms' : typeof value === 'string' ? 'kms' : undefined,
      SqsManagedSseEnabled: (value) => (coerceCfnBoolean(value) ? 'not-kms' : undefined),
      KmsDataKeyReusePeriodSeconds: whenSet('kms'),
    },
    tuning: ['KmsDataKeyReusePeriodSeconds'],
    unnamed: (declared) =>
      hasOwnKey(declared, 'SqsManagedSseEnabled') && !hasOwnKey(declared, 'KmsMasterKeyId')
        ? 'not-kms'
        : undefined,
    defaults: {
      kms: { SqsManagedSseEnabled: false, KmsDataKeyReusePeriodSeconds: 300 },
      'not-kms': { KmsMasterKeyId: '' },
    },
  },
  'AWS::EFS::FileSystem': {
    modeAt: {
      ThroughputMode: (value) =>
        value === 'provisioned' ? value : oneOf('bursting', 'elastic')(value) && 'not-provisioned',
      ProvisionedThroughputInMibps: whenSet('provisioned'),
    },
    tuning: ['ProvisionedThroughputInMibps'],
  },
  'AWS::AutoScaling::AutoScalingGroup': {
    modeAt: {
      LaunchTemplate: whenSet('template'),
      MixedInstancesPolicy: whenSet('mixed'),
    },
  },
};

const ruleOf = (resourceType: string): ModeRule | undefined =>
  hasOwnKey(MODE_RULES, resourceType) ? MODE_RULES[resourceType] : undefined;

const modeAt = (rule: ModeRule, bag: ReadonlyBag, key: string): string | undefined =>
  hasOwnKey(bag, key) ? rule.modeAt[key]!(bag[key]) : undefined;

/** The mode `keys` of `bag` agree on. */
function agreedMode(rule: ModeRule, bag: ReadonlyBag, keys: readonly string[]): string | undefined {
  const modes = new Set(keys.map((key) => modeAt(rule, bag, key)).filter((m) => m !== undefined));
  return modes.size > 1 ? 'conflict' : [...modes][0];
}

/** The template's keys decide; AWS may have moved the others. */
function modeOf(rule: ModeRule, bag: ReadonlyBag, declared: ReadonlyBag): string | undefined {
  const keys = Object.keys(rule.modeAt).filter((key) => !rule.tuning?.includes(key));
  const own = agreedMode(
    rule,
    bag,
    keys.filter((key) => hasOwnKey(declared, key))
  );
  const mode = own ?? agreedMode(rule, bag, keys);
  return mode === 'conflict' ? undefined : mode;
}

/**
 * The live settings that go away by themselves once a revert restores the mode `baseline` holds.
 */
export function settingsOfAnotherMode(
  resourceType: string,
  baseline: ReadonlyBag,
  declared: ReadonlyBag,
  live: ReadonlyBag,
  restored: ReadonlySet<string>
): string[] {
  const rule = ruleOf(resourceType);
  if (rule === undefined) return [];
  const mode = modeOf(rule, baseline, declared);
  if (mode === undefined) return [];
  const keys = Object.keys(rule.modeAt);
  if (!keys.some((key) => restored.has(key) && modeAt(rule, baseline, key) === mode)) return [];
  return keys.filter((key) => {
    const other = modeAt(rule, live, key);
    return other !== undefined && other !== mode;
  });
}

/**
 * A baseline that keeps the recorded mode while AWS holds another must not take the settings of
 * AWS's. Same object if nothing applies.
 */
export function withOneMode(
  resourceType: string,
  baseline: Bag,
  declared: ReadonlyBag,
  route: 'sdk' | 'cc-api' | undefined,
  from?: {
    read: ReadonlyBag;
    earlier: ReadonlyBag | undefined;
    /** The write took the key out of the template, so `earlier` no longer says what AWS holds. */
    removed: (key: string) => boolean;
  }
): Bag {
  const rule = ruleOf(resourceType);
  if (rule === undefined) return baseline;
  const unnamed = rule.unnamed?.(declared);
  const earlierNamed = from?.earlier && modeOf(rule, from.earlier, declared);
  const earlierMode = from?.earlier && (earlierNamed ?? unnamed);
  const mode =
    unnamed !== undefined && unnamed === earlierMode ? unnamed : modeOf(rule, baseline, declared);
  if (mode === undefined) return baseline;
  const keys = Object.keys(rule.modeAt).filter((key) => !hasOwnKey(declared, key));
  const isOther = (key: string): boolean => {
    const at = modeAt(rule, baseline, key);
    return at !== undefined && at !== mode;
  };
  const live = from && modeOf(rule, from.read, {});
  const movedInAws = live !== undefined && live !== mode;
  if (!movedInAws && !keys.some(isOther)) return baseline;
  const defaults = (route !== 'cc-api' && rule.defaults?.[mode]) || {};
  const earlier =
    from?.earlier !== undefined && earlierMode === mode
      ? {
          // An older snapshot can lack the key that names the mode; a revert needs it.
          ...(earlierNamed === undefined && defaults),
          ...withOneMode(resourceType, from.earlier, declared, route),
        }
      : undefined;
  const out = { ...baseline };
  for (const key of keys) {
    const kept = from?.removed(key) ? undefined : earlier;
    const source = kept ?? (isOther(key) || !hasOwnKey(out, key) ? defaults : out);
    if (hasOwnKey(source, key)) defineOwnKey(out, key, source[key]);
    else delete out[key];
  }
  return out;
}

/** A record an earlier version saved with the settings of two modes. Same object if nothing applies. */
export function withOneModeRecorded<
  T extends {
    resourceType: string;
    provisionedBy?: 'sdk' | 'cc-api' | undefined;
    properties?: Bag;
    observedProperties?: Bag;
    ccUnsetKeysAtCapture?: string[];
  },
>(record: T): T {
  const recorded: unknown = record.observedProperties;
  if (!isBag(recorded)) return record;
  const healed = withOneMode(
    record.resourceType,
    recorded,
    record.properties ?? {},
    record.provisionedBy
  );
  if (healed === recorded) return record;
  const dropped = Object.keys(recorded).filter((key) => !hasOwnKey(healed, key));
  const unset = record.ccUnsetKeysAtCapture;
  return {
    ...record,
    observedProperties: healed,
    ...(Array.isArray(unset) && {
      ccUnsetKeysAtCapture: [...new Set([...unset, ...dropped])].sort(),
    }),
  };
}
