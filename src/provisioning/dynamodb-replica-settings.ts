import {
  CONTRIBUTOR_INSIGHTS_KEY,
  INDEX_CONTRIBUTOR_INSIGHTS_PATH,
  indexEntriesByName,
  planContributorInsightsOp,
  readContributorInsightsSpec,
} from './dynamodb-contributor-insights.js';
import { noteFreshTags, planTagDiff, readTagList, type CfnTagEntry } from './tag-list.js';
import { tagHolderAt } from './tag-sends.js';
import {
  coerceCfnBoolean,
  coerceCfnInteger,
  configBooleanRefusal,
  configIntegerRefusal,
  configStringRefusal,
} from './config-shape.js';

export const PITR_KEY = 'PointInTimeRecoverySpecification';
export const KINESIS_KEY = 'KinesisStreamSpecification';
export const TABLE_POLICY_KEY = 'ResourcePolicy';
export const REPLICA_STREAM_KEY = 'ReplicaStreamSpecification';

export const replicaTagHolder = (region: string): string => tagHolderAt(['Replicas', region]);
export const replicaStreamTagHolder = (region: string): string =>
  tagHolderAt(['Replicas', region], REPLICA_STREAM_KEY);

const DEFAULT_RECOVERY_PERIOD_DAYS = 35;

/**
 * Always send the period on enable: DynamoDB keeps the previous window on an already-enabled
 * table, CloudFormation resets it to 35 days.
 */
export function pointInTimeRecoveryWireSpec(
  enabled: boolean,
  recoveryPeriodInDays: number | undefined
): { PointInTimeRecoveryEnabled: boolean; RecoveryPeriodInDays?: number } {
  if (!enabled) return { PointInTimeRecoveryEnabled: false };
  return {
    PointInTimeRecoveryEnabled: true,
    RecoveryPeriodInDays: recoveryPeriodInDays ?? DEFAULT_RECOVERY_PERIOD_DAYS,
  };
}

export const DEFAULT_KINESIS_PRECISION = 'MILLISECOND';

const PITR_PATH = `Replicas[].${PITR_KEY}`;
const CI_PATH = `Replicas[].${CONTRIBUTOR_INSIGHTS_KEY}`;
const KINESIS_PATH = `Replicas[].${KINESIS_KEY}`;
const TABLE_POLICY_PATH = `Replicas[].${TABLE_POLICY_KEY}`;
const STREAM_POLICY_PATH = `Replicas[].${REPLICA_STREAM_KEY}.ResourcePolicy`;
const INDEX_CI_PATH = `Replicas[].${INDEX_CONTRIBUTOR_INSIGHTS_PATH}`;
export const STREAM_TAGS_PATH = `Replicas[].${REPLICA_STREAM_KEY}.Tags`;
const REPLICA_INDEXES_KEY = 'GlobalSecondaryIndexes';

interface Unusable {
  kind: 'unusable';
  reason: string;
}
interface Absent {
  kind: 'absent';
}

export type PitrRead =
  | Absent
  | { kind: 'usable'; enabled: boolean; recoveryPeriodInDays?: number }
  | Unusable;

export type KinesisRead =
  | Absent
  | { kind: 'usable'; streamArn: string; precision?: string }
  | Unusable;

export type PolicyRead = Absent | { kind: 'usable'; document: string } | Unusable;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readPitrSpec(value: unknown): PitrRead {
  if (value === undefined || value === null) return { kind: 'absent' };
  const refusal =
    configBooleanRefusal(value, 'PointInTimeRecoveryEnabled', PITR_PATH) ??
    configIntegerRefusal(value, 'RecoveryPeriodInDays', PITR_PATH, 1, 35);
  if (refusal !== undefined) return { kind: 'unusable', reason: refusal };
  const block = value as Record<string, unknown>;
  const enabled = coerceCfnBoolean(block['PointInTimeRecoveryEnabled']) ?? false;
  const period = enabled ? coerceCfnInteger(block['RecoveryPeriodInDays']) : undefined;
  return period === undefined
    ? { kind: 'usable', enabled }
    : { kind: 'usable', enabled, recoveryPeriodInDays: period };
}

export function readKinesisSpec(value: unknown): KinesisRead {
  if (value === undefined || value === null) return { kind: 'absent' };
  const refusal =
    configStringRefusal(value, 'StreamArn', 'required', KINESIS_PATH) ??
    configStringRefusal(value, 'ApproximateCreationDateTimePrecision', '', KINESIS_PATH);
  if (refusal !== undefined) return { kind: 'unusable', reason: refusal };
  const block = value as Record<string, unknown>;
  const streamArn = block['StreamArn'];
  if (typeof streamArn !== 'string') {
    return { kind: 'unusable', reason: `${KINESIS_PATH}.StreamArn is required` };
  }
  const precision = block['ApproximateCreationDateTimePrecision'];
  return typeof precision === 'string' && precision.length > 0
    ? { kind: 'usable', streamArn, precision }
    : { kind: 'usable', streamArn };
}

/**
 * A block without PolicyDocument is unusable, not absent: reading it as absent would DELETE the
 * live policy.
 */
function readPolicyBlock(value: unknown, path: string): PolicyRead {
  if (value === undefined || value === null) return { kind: 'absent' };
  if (!isPlainObject(value)) {
    return { kind: 'unusable', reason: `${path} must be an object with a PolicyDocument` };
  }
  const document = value['PolicyDocument'];
  if (typeof document === 'string') {
    return document.trim() === ''
      ? { kind: 'unusable', reason: `${path}.PolicyDocument must not be a blank string` }
      : { kind: 'usable', document };
  }
  if (!isPlainObject(document)) {
    return {
      kind: 'unusable',
      reason: `${path}.PolicyDocument must be a policy object or a JSON string`,
    };
  }
  const keys = Object.keys(document);
  if (keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'))) {
    return { kind: 'unusable', reason: `${path}.PolicyDocument is an unresolved intrinsic` };
  }
  return { kind: 'usable', document: JSON.stringify(document) };
}

export function readTablePolicy(replica: Record<string, unknown> | undefined): PolicyRead {
  return readPolicyBlock(replica?.[TABLE_POLICY_KEY], TABLE_POLICY_PATH);
}

export function readStreamPolicy(replica: Record<string, unknown> | undefined): PolicyRead {
  const stream = replica?.[REPLICA_STREAM_KEY];
  if (stream === undefined || stream === null) return { kind: 'absent' };
  if (!isPlainObject(stream)) {
    return { kind: 'unusable', reason: `Replicas[].${REPLICA_STREAM_KEY} must be an object` };
  }
  return readPolicyBlock(stream['ResourcePolicy'], STREAM_POLICY_PATH);
}

export type StreamTagsRead = { kind: 'tags'; tags: CfnTagEntry[] } | Unusable;

export function readStreamTags(replica: Record<string, unknown> | undefined): StreamTagsRead {
  const stream = replica?.[REPLICA_STREAM_KEY];
  if (stream === undefined || stream === null) return { kind: 'tags', tags: [] };
  if (!isPlainObject(stream)) {
    return { kind: 'unusable', reason: `Replicas[].${REPLICA_STREAM_KEY} must be an object` };
  }
  const read = readTagList(stream['Tags'], 'desired');
  return read.kind === 'tags'
    ? { kind: 'tags', tags: read.tags }
    : {
        kind: 'unusable',
        reason: `${STREAM_TAGS_PATH} must be a list of tags with a non-empty string Key and a scalar Value`,
      };
}

function replicaIndexInsightsRefusals(replica: Record<string, unknown> | undefined): string[] {
  const indexes = replica?.[REPLICA_INDEXES_KEY];
  if (!Array.isArray(indexes)) return [];
  return (indexes as unknown[]).flatMap((entry, position) => {
    if (!isPlainObject(entry)) return [];
    const read = readContributorInsightsSpec(
      entry[CONTRIBUTOR_INSIGHTS_KEY],
      `Replicas[].${REPLICA_INDEXES_KEY}[${position}].${CONTRIBUTOR_INSIGHTS_KEY}`
    );
    return read.kind === 'unusable' ? [read.reason] : [];
  });
}

export function replicaSettingRefusals(replica: Record<string, unknown> | undefined): string[] {
  const reads = [
    readPitrSpec(replica?.[PITR_KEY]),
    readContributorInsightsSpec(replica?.[CONTRIBUTOR_INSIGHTS_KEY], CI_PATH),
    readKinesisSpec(replica?.[KINESIS_KEY]),
    readTablePolicy(replica),
    readStreamPolicy(replica),
    readStreamTags(replica),
  ];
  return [
    ...reads.flatMap((read) => (read.kind === 'unusable' ? [read.reason] : [])),
    ...replicaIndexInsightsRefusals(replica),
  ];
}

export type ReplicaSettingOp =
  | { kind: 'pitr'; enabled: boolean; recoveryPeriodInDays?: number }
  | { kind: 'contributorInsights'; action: 'ENABLE' | 'DISABLE'; mode?: string }
  | { kind: 'kinesisDisable'; streamArn: string }
  | { kind: 'kinesisEnable'; streamArn: string; precision?: string }
  | { kind: 'kinesisPrecision'; streamArn: string; precision: string }
  | { kind: 'deleteTablePolicy' }
  | { kind: 'putTablePolicy'; document: string }
  | { kind: 'deleteStreamPolicy' }
  | { kind: 'putStreamPolicy'; document: string }
  | {
      kind: 'indexContributorInsights';
      indexName: string;
      action: 'ENABLE' | 'DISABLE';
      mode?: string;
    }
  | { kind: 'untagStream'; keys: string[] }
  | { kind: 'tagStream'; tags: CfnTagEntry[] };

export type ReplicaSetting =
  | 'pitr'
  | 'contributorInsights'
  | 'kinesis'
  | 'tablePolicy'
  | 'streamPolicy'
  | 'indexContributorInsights'
  | 'streamTags';

export function settingOf(op: ReplicaSettingOp): ReplicaSetting {
  switch (op.kind) {
    case 'pitr':
      return 'pitr';
    case 'contributorInsights':
      return 'contributorInsights';
    case 'kinesisDisable':
    case 'kinesisEnable':
    case 'kinesisPrecision':
      return 'kinesis';
    case 'deleteTablePolicy':
    case 'putTablePolicy':
      return 'tablePolicy';
    case 'deleteStreamPolicy':
    case 'putStreamPolicy':
      return 'streamPolicy';
    case 'indexContributorInsights':
      return 'indexContributorInsights';
    case 'untagStream':
    case 'tagStream':
      return 'streamTags';
  }
}

export const SETTING_MEMBER: Readonly<Record<ReplicaSetting, string>> = {
  pitr: PITR_KEY,
  contributorInsights: CONTRIBUTOR_INSIGHTS_KEY,
  kinesis: KINESIS_KEY,
  tablePolicy: TABLE_POLICY_KEY,
  streamPolicy: `${REPLICA_STREAM_KEY}.ResourcePolicy`,
  indexContributorInsights: INDEX_CONTRIBUTOR_INSIGHTS_PATH,
  streamTags: `${REPLICA_STREAM_KEY}.Tags`,
};

export function samePolicyDocument(left: string, right: string): boolean {
  if (left === right) return true;
  try {
    return JSON.stringify(JSON.parse(left)) === JSON.stringify(JSON.parse(right));
  } catch {
    return false;
  }
}

/**
 * keepOnRemoval exists for drift --revert (omission may mean unread) and rollback (disabling PITR
 * deletes every recovery point). A revert that proved the policy unset sends null for it.
 */
export function planReplicaSettingOps(
  desired: Record<string, unknown> | undefined,
  previous: Record<string, unknown> | undefined,
  options: {
    fresh: boolean;
    streamReplaced?: boolean;
    keepOnRemoval?: ReadonlySet<ReplicaSetting>;
    tableIndexNames?: ReadonlySet<string>;
  },
  onUnusable: (reason: string) => void
): ReplicaSettingOp[] {
  const prev = options.fresh ? undefined : previous;
  const ops: ReplicaSettingOp[] = [];
  const removes = (setting: ReplicaSetting): boolean =>
    options.keepOnRemoval?.has(setting) !== true;

  const pitr = readPitrSpec(desired?.[PITR_KEY]);
  const prevPitr = readPitrSpec(prev?.[PITR_KEY]);
  if (pitr.kind === 'unusable') {
    onUnusable(pitr.reason);
  } else if (pitr.kind === 'absent') {
    if (prevPitr.kind !== 'absent' && removes('pitr')) {
      ops.push({ kind: 'pitr', enabled: false });
    }
  } else {
    const unchanged =
      prevPitr.kind === 'usable' &&
      prevPitr.enabled === pitr.enabled &&
      prevPitr.recoveryPeriodInDays === pitr.recoveryPeriodInDays;
    const noop = options.fresh && !pitr.enabled;
    if (!unchanged && !noop) {
      ops.push(
        pitr.recoveryPeriodInDays === undefined
          ? { kind: 'pitr', enabled: pitr.enabled }
          : { kind: 'pitr', enabled: pitr.enabled, recoveryPeriodInDays: pitr.recoveryPeriodInDays }
      );
    }
  }

  const desiredCi = readContributorInsightsSpec(desired?.[CONTRIBUTOR_INSIGHTS_KEY], CI_PATH);
  const ci = planContributorInsightsOp(
    desiredCi,
    readContributorInsightsSpec(prev?.[CONTRIBUTOR_INSIGHTS_KEY], CI_PATH),
    onUnusable
  );
  if (
    ci !== undefined &&
    !(options.fresh && ci.action === 'DISABLE') &&
    !(desiredCi.kind === 'absent' && !removes('contributorInsights'))
  ) {
    ops.push(
      ci.mode === undefined
        ? { kind: 'contributorInsights', action: ci.action }
        : { kind: 'contributorInsights', action: ci.action, mode: ci.mode }
    );
  }

  const kinesis = readKinesisSpec(desired?.[KINESIS_KEY]);
  const prevKinesis = readKinesisSpec(prev?.[KINESIS_KEY]);
  if (kinesis.kind === 'unusable') {
    onUnusable(kinesis.reason);
  } else if (kinesis.kind === 'absent') {
    if (prevKinesis.kind === 'usable' && removes('kinesis')) {
      ops.push({ kind: 'kinesisDisable', streamArn: prevKinesis.streamArn });
    }
  } else if (prevKinesis.kind === 'usable' && prevKinesis.streamArn === kinesis.streamArn) {
    if (kinesis.precision !== undefined && kinesis.precision !== prevKinesis.precision) {
      ops.push({
        kind: 'kinesisPrecision',
        streamArn: kinesis.streamArn,
        precision: kinesis.precision,
      });
    } else if (
      kinesis.precision === undefined &&
      prevKinesis.precision !== undefined &&
      prevKinesis.precision !== DEFAULT_KINESIS_PRECISION &&
      removes('kinesis')
    ) {
      ops.push({
        kind: 'kinesisPrecision',
        streamArn: kinesis.streamArn,
        precision: DEFAULT_KINESIS_PRECISION,
      });
    }
  } else {
    if (prevKinesis.kind === 'usable') {
      ops.push({ kind: 'kinesisDisable', streamArn: prevKinesis.streamArn });
    }
    ops.push(
      kinesis.precision === undefined
        ? { kind: 'kinesisEnable', streamArn: kinesis.streamArn }
        : { kind: 'kinesisEnable', streamArn: kinesis.streamArn, precision: kinesis.precision }
    );
  }

  const policyOps = (
    want: PolicyRead,
    had: PolicyRead,
    replaced: boolean,
    put: (document: string) => ReplicaSettingOp,
    del: ReplicaSettingOp,
    setting: ReplicaSetting,
    cleared: boolean
  ): void => {
    if (want.kind === 'unusable') {
      onUnusable(want.reason);
      return;
    }
    if (want.kind === 'absent') {
      if (had.kind !== 'absent' && (cleared || removes(setting))) ops.push(del);
      return;
    }
    if (!replaced && had.kind === 'usable' && samePolicyDocument(had.document, want.document)) {
      return;
    }
    ops.push(put(want.document));
  };
  policyOps(
    readTablePolicy(desired),
    readTablePolicy(prev),
    false,
    (document) => ({ kind: 'putTablePolicy', document }),
    { kind: 'deleteTablePolicy' },
    'tablePolicy',
    desired?.[TABLE_POLICY_KEY] === null
  );
  policyOps(
    readStreamPolicy(desired),
    readStreamPolicy(prev),
    options.streamReplaced === true,
    (document) => ({ kind: 'putStreamPolicy', document }),
    { kind: 'deleteStreamPolicy' },
    'streamPolicy',
    desired?.[REPLICA_STREAM_KEY] === null
  );

  if (options.tableIndexNames !== undefined) {
    ops.push(
      ...planReplicaIndexInsightsOps(
        desired,
        previous,
        { fresh: options.fresh, tableIndexNames: options.tableIndexNames, removes },
        onUnusable
      )
    );
  }

  const wantTags = readStreamTags(desired);
  if (wantTags.kind === 'unusable') {
    onUnusable(wantTags.reason);
  } else {
    const hadTags =
      options.streamReplaced === true ? { kind: 'tags' as const, tags: [] } : readStreamTags(prev);
    const plan = planTagDiff(hadTags.kind === 'tags' ? hadTags.tags : [], wantTags.tags);
    if (options.streamReplaced === true || options.fresh) noteFreshTags(wantTags.tags);
    const stream = desired?.[REPLICA_STREAM_KEY];
    // A revert spells a block recorded without tags or policy as null.
    const listed = stream === null || (isPlainObject(stream) && Array.isArray(stream['Tags']));
    if (plan.remove.length > 0 && (listed || removes('streamTags'))) {
      ops.push({ kind: 'untagStream', keys: plan.remove });
    }
    if (plan.set.size > 0) {
      ops.push({
        kind: 'tagStream',
        tags: [...plan.set].map(([Key, Value]) => ({ Key, Value })),
      });
    }
  }
  return ops;
}

export function planReplicaIndexInsightsOps(
  desired: Record<string, unknown> | undefined,
  previous: Record<string, unknown> | undefined,
  options: {
    fresh: boolean;
    tableIndexNames: ReadonlySet<string>;
    removes: (setting: ReplicaSetting) => boolean;
  },
  onUnusable: (reason: string) => void
): ReplicaSettingOp[] {
  const prev = options.fresh ? undefined : previous;
  const ops: ReplicaSettingOp[] = [];
  const desiredIndexes = indexEntriesByName(desired?.[REPLICA_INDEXES_KEY]);
  const prevIndexes = indexEntriesByName(prev?.[REPLICA_INDEXES_KEY]);
  for (const indexName of new Set([...desiredIndexes.keys(), ...prevIndexes.keys()])) {
    if (!options.tableIndexNames.has(indexName)) continue;
    const want = readContributorInsightsSpec(
      desiredIndexes.get(indexName)?.[CONTRIBUTOR_INSIGHTS_KEY],
      INDEX_CI_PATH
    );
    const op = planContributorInsightsOp(
      want,
      readContributorInsightsSpec(
        prevIndexes.get(indexName)?.[CONTRIBUTOR_INSIGHTS_KEY],
        INDEX_CI_PATH
      ),
      onUnusable
    );
    if (op === undefined) continue;
    if (options.fresh && op.action === 'DISABLE') continue;
    if (want.kind === 'absent' && !options.removes('indexContributorInsights')) continue;
    ops.push({ kind: 'indexContributorInsights', indexName, ...op });
  }
  return ops;
}

export interface LiveReplicaSettings {
  pitr?: { enabled: boolean; recoveryPeriodInDays?: number };
  contributorInsightsEnabled?: boolean;
  kinesisStreamArns?: ReadonlySet<string>;
  hasTablePolicy?: boolean;
  hasStreamPolicy?: boolean;
  indexContributorInsightsEnabled?: ReadonlyMap<string, boolean>;
  streamTags?: ReadonlyMap<string, string>;
}

/**
 * PITR is only ever turned ON here: disabling or shortening it deletes recovery points for good.
 * Policies are checked for presence only (AWS re-serializes).
 */
export function planReplicaSettingCorrections(
  desired: Record<string, unknown> | undefined,
  live: LiveReplicaSettings,
  only: ReadonlySet<ReplicaSetting>
): ReplicaSettingOp[] {
  const ops: ReplicaSettingOp[] = [];
  const pitr = readPitrSpec(desired?.[PITR_KEY]);
  if (only.has('pitr') && pitr.kind === 'usable' && live.pitr !== undefined) {
    if (pitr.enabled && !live.pitr.enabled) {
      ops.push(
        pitr.recoveryPeriodInDays === undefined
          ? { kind: 'pitr', enabled: pitr.enabled }
          : { kind: 'pitr', enabled: pitr.enabled, recoveryPeriodInDays: pitr.recoveryPeriodInDays }
      );
    }
  }
  const ci = readContributorInsightsSpec(desired?.[CONTRIBUTOR_INSIGHTS_KEY], CI_PATH);
  if (
    only.has('contributorInsights') &&
    ci.kind === 'usable' &&
    live.contributorInsightsEnabled !== undefined &&
    live.contributorInsightsEnabled !== ci.enabled
  ) {
    ops.push(
      !ci.enabled
        ? { kind: 'contributorInsights', action: 'DISABLE' }
        : ci.mode === undefined
          ? { kind: 'contributorInsights', action: 'ENABLE' }
          : { kind: 'contributorInsights', action: 'ENABLE', mode: ci.mode }
    );
  }
  const kinesis = readKinesisSpec(desired?.[KINESIS_KEY]);
  if (
    only.has('kinesis') &&
    kinesis.kind === 'usable' &&
    live.kinesisStreamArns !== undefined &&
    !live.kinesisStreamArns.has(kinesis.streamArn)
  ) {
    ops.push(
      kinesis.precision === undefined
        ? { kind: 'kinesisEnable', streamArn: kinesis.streamArn }
        : { kind: 'kinesisEnable', streamArn: kinesis.streamArn, precision: kinesis.precision }
    );
  }
  const tablePolicy = readTablePolicy(desired);
  if (only.has('tablePolicy') && tablePolicy.kind === 'usable' && live.hasTablePolicy === false) {
    ops.push({ kind: 'putTablePolicy', document: tablePolicy.document });
  }
  const streamPolicy = readStreamPolicy(desired);
  if (
    only.has('streamPolicy') &&
    streamPolicy.kind === 'usable' &&
    live.hasStreamPolicy === false
  ) {
    ops.push({ kind: 'putStreamPolicy', document: streamPolicy.document });
  }
  if (only.has('indexContributorInsights') && live.indexContributorInsightsEnabled !== undefined) {
    for (const [indexName, entry] of declaredIndexInsights(desired)) {
      const enabled = live.indexContributorInsightsEnabled.get(indexName);
      if (enabled === undefined || enabled === entry.enabled) continue;
      ops.push(
        !entry.enabled
          ? { kind: 'indexContributorInsights', indexName, action: 'DISABLE' }
          : entry.mode === undefined
            ? { kind: 'indexContributorInsights', indexName, action: 'ENABLE' }
            : { kind: 'indexContributorInsights', indexName, action: 'ENABLE', mode: entry.mode }
      );
    }
  }
  const streamTags = readStreamTags(desired);
  if (only.has('streamTags') && streamTags.kind === 'tags' && live.streamTags !== undefined) {
    const liveTags = live.streamTags;
    const missing = streamTags.tags.filter((t) => liveTags.get(t.Key) !== t.Value);
    if (missing.length > 0) ops.push({ kind: 'tagStream', tags: missing });
  }
  return ops;
}

export function declaredIndexInsights(
  desired: Record<string, unknown> | undefined
): Map<string, { enabled: boolean; mode?: string }> {
  const out = new Map<string, { enabled: boolean; mode?: string }>();
  for (const [indexName, entry] of indexEntriesByName(desired?.[REPLICA_INDEXES_KEY])) {
    const read = readContributorInsightsSpec(entry[CONTRIBUTOR_INSIGHTS_KEY], INDEX_CI_PATH);
    if (read.kind === 'usable') out.set(indexName, read);
  }
  return out;
}

export function declaredReplicaSettings(
  desired: Record<string, unknown> | undefined
): Set<ReplicaSetting> {
  const declared = new Set<ReplicaSetting>();
  if (readPitrSpec(desired?.[PITR_KEY]).kind === 'usable') declared.add('pitr');
  if (readContributorInsightsSpec(desired?.[CONTRIBUTOR_INSIGHTS_KEY], CI_PATH).kind === 'usable') {
    declared.add('contributorInsights');
  }
  if (readKinesisSpec(desired?.[KINESIS_KEY]).kind === 'usable') declared.add('kinesis');
  if (readTablePolicy(desired).kind === 'usable') declared.add('tablePolicy');
  if (readStreamPolicy(desired).kind === 'usable') declared.add('streamPolicy');
  if (declaredIndexInsights(desired).size > 0) declared.add('indexContributorInsights');
  const tags = readStreamTags(desired);
  if (tags.kind === 'tags' && tags.tags.length > 0) declared.add('streamTags');
  return declared;
}

function enabledForReadStatus(status: string | undefined): boolean | undefined {
  if (status === 'ENABLED' || status === 'ENABLING') return true;
  if (status === 'DISABLED' || status === 'DISABLING') return false;
  return undefined;
}

/**
 * ENABLING/DISABLING read as their target: an ENABLING read as false makes drift --revert disable
 * PITR, deleting every recovery point.
 */
export function reverseMapReplicaPitr(
  status: string | undefined,
  recoveryPeriodInDays: number | undefined,
  declaredBlock: unknown
): Record<string, unknown> | undefined {
  const enabled = enabledForReadStatus(status);
  if (enabled === undefined) return undefined;
  const block: Record<string, unknown> = { PointInTimeRecoveryEnabled: enabled };
  if (!enabled) return block;
  const declared = readPitrSpec(declaredBlock);
  const period =
    recoveryPeriodInDays ??
    (status === 'ENABLING'
      ? ((declared.kind === 'usable' ? declared.recoveryPeriodInDays : undefined) ??
        DEFAULT_RECOVERY_PERIOD_DAYS)
      : undefined);
  if (period !== undefined) block['RecoveryPeriodInDays'] = period;
  return block;
}

/**
 * Emit Mode only if declared: AWS reports a default mode, and drift compares a Replicas entry
 * whole.
 */
export function reverseMapReplicaContributorInsights(
  status: string | undefined,
  mode: string | undefined,
  declaredBlock: unknown
): Record<string, unknown> | undefined {
  const enabled = enabledForReadStatus(status);
  if (enabled === undefined) return undefined;
  const block: Record<string, unknown> = { Enabled: enabled };
  const declared = readContributorInsightsSpec(declaredBlock, CI_PATH);
  if (enabled && declared.kind === 'usable' && declared.mode !== undefined) {
    const liveMode = mode ?? (status === 'ENABLING' ? declared.mode : undefined);
    if (liveMode !== undefined) block['Mode'] = liveMode;
  }
  return block;
}

const READBACK_5381_MEMBERS = [
  'SSESpecification',
  'TableClass',
  'DeletionProtectionEnabled',
  TABLE_POLICY_KEY,
  REPLICA_STREAM_KEY,
] as const;

const READBACK_5381_NESTED: ReadonlyArray<readonly [string, string, string]> = [
  [PITR_KEY, 'RecoveryPeriodInDays', 'PointInTimeRecoveryEnabled'],
  [CONTRIBUTOR_INSIGHTS_KEY, 'Mode', 'Enabled'],
];

export function isPre5381ReplicaBaseline(baseline: Record<string, unknown>): boolean {
  if ('TableClass' in baseline || 'DeletionProtectionEnabled' in baseline) return true;
  const replicas = baseline['Replicas'];
  return Array.isArray(replicas) && replicas.some((r) => isPlainObject(r) && 'KMSMasterKeyId' in r);
}

export function canonicalizePre5381ReplicaBaseline(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  localRegion: string,
  localFromReadback = false
): Record<string, unknown> {
  if (!isPre5381ReplicaBaseline(baseline)) return baseline;
  const result: Record<string, unknown> = { ...baseline };
  const topLevel: Record<string, unknown> = {};
  for (const key of ['TableClass', 'DeletionProtectionEnabled']) {
    if (key in result) {
      topLevel[key] = result[key];
      delete result[key];
    }
  }
  const replicas = result['Replicas'];
  if (!Array.isArray(replicas)) return result;
  const awsReplicas = Array.isArray(aws['Replicas']) ? (aws['Replicas'] as unknown[]) : [];
  result['Replicas'] = replicas.map((element) => {
    if (!isPlainObject(element)) return element;
    const region = element['Region'];
    const entry: Record<string, unknown> = { ...element };
    if (region === localRegion && localRegion !== '') {
      for (const [key, value] of Object.entries(topLevel)) {
        if (localFromReadback || !(key in entry)) entry[key] = value;
      }
    }
    if ('KMSMasterKeyId' in entry) {
      const key = entry['KMSMasterKeyId'];
      delete entry['KMSMasterKeyId'];
      if (!('SSESpecification' in entry)) entry['SSESpecification'] = { KMSMasterKeyId: key };
    }
    const live = awsReplicas.find(
      (r): r is Record<string, unknown> => isPlainObject(r) && r['Region'] === region
    );
    if (live !== undefined) {
      for (const member of READBACK_5381_MEMBERS) {
        if (!(member in entry) && member in live) entry[member] = structuredClone(live[member]);
      }
      for (const [block, member, flag] of READBACK_5381_NESTED) {
        const mine = entry[block];
        const theirs = live[block];
        if (
          isPlainObject(mine) &&
          isPlainObject(theirs) &&
          !(member in mine) &&
          member in theirs &&
          mine[flag] === theirs[flag]
        ) {
          entry[block] = { ...mine, [member]: theirs[member] };
        }
      }
    }
    return entry;
  });
  return result;
}

const UNREAD_REPLICA_MEMBERS = [
  'TableClass',
  'DeletionProtectionEnabled',
  'SSESpecification',
  'GlobalTableSettingsReplicationMode',
];

/**
 * drift --revert replaces Replicas whole, so members unread into the record must come from live,
 * or update() would reset or disable them.
 */
export function keepUnreadReplicaMembers(
  desired: Record<string, unknown>,
  previous: Record<string, unknown>
): Record<string, unknown> {
  const replicas = desired['Replicas'];
  const prevReplicas = previous['Replicas'];
  if (!Array.isArray(replicas) || !Array.isArray(prevReplicas)) return desired;
  const sse = desired['SSESpecification'];
  const sseOn = isPlainObject(sse) && coerceCfnBoolean(sse['SSEEnabled']) !== false;
  let changed = false;
  const completed = replicas.map((element: unknown) => {
    if (!isPlainObject(element)) return element;
    const live = prevReplicas.find(
      (r: unknown): r is Record<string, unknown> =>
        isPlainObject(r) && r['Region'] === element['Region']
    );
    if (live === undefined) return element;
    const entry: Record<string, unknown> = { ...element };
    let touched = false;
    for (const member of UNREAD_REPLICA_MEMBERS) {
      if (member === 'SSESpecification' && !sseOn) continue;
      if (!(member in entry) && member in live) {
        entry[member] = structuredClone(live[member]);
        touched = true;
      }
    }
    const pitr = entry[PITR_KEY];
    const wantPitr = readPitrSpec(pitr);
    const livePitr = readPitrSpec(live[PITR_KEY]);
    if (
      isPlainObject(pitr) &&
      wantPitr.kind === 'usable' &&
      wantPitr.enabled &&
      wantPitr.recoveryPeriodInDays === undefined &&
      livePitr.kind === 'usable' &&
      livePitr.enabled &&
      livePitr.recoveryPeriodInDays !== undefined
    ) {
      entry[PITR_KEY] = { ...pitr, RecoveryPeriodInDays: livePitr.recoveryPeriodInDays };
      touched = true;
    }
    if (!touched) return element;
    changed = true;
    return entry;
  });
  return changed ? { ...desired, Replicas: completed } : desired;
}
