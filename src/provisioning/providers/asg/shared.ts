import { ec2InstanceProtectionSite } from '../../ec2-termination-protection.js';
import { pasteableAwsCommand, WITHHELD_AWS_COMMAND } from '../../replacement-protection-advice.js';
import { holdsSecretDerivedEntry } from '../../iam-policy-targets.js';
import type { ProtectionGuardSite } from '../deletion-protection-compensation.js';

// Removals come from list diffs, so a malformed list must never read as empty; refusals never
// include record content.

export type AttachmentKind = 'LoadBalancerNames' | 'TargetGroupARNs';

export type EntryKind =
  | 'Tags'
  | 'MetricsCollection'
  | 'LifecycleHookSpecificationList'
  | 'TrafficSources'
  | 'NotificationConfigurations';

export type ListKind = AttachmentKind | EntryKind;

export const ATTACHMENT_MAX_LENGTH: Record<AttachmentKind, number> = {
  LoadBalancerNames: 255,
  TargetGroupARNs: 511,
};

export const ATTACHMENT_WHAT: Record<AttachmentKind, string> = {
  LoadBalancerNames: 'load balancer names',
  TargetGroupARNs: 'target group ARNs',
};

export const ENTRY_SHAPE: Record<
  EntryKind,
  { identity: string; stringList?: string; what: string }
> = {
  Tags: { identity: 'Key', what: 'tags with a Key' },
  MetricsCollection: {
    identity: 'Granularity',
    stringList: 'Metrics',
    what: 'entries with a Granularity',
  },
  LifecycleHookSpecificationList: {
    identity: 'LifecycleHookName',
    what: 'entries with a LifecycleHookName',
  },
  TrafficSources: { identity: 'Identifier', what: 'entries with an Identifier' },
  NotificationConfigurations: {
    identity: 'TopicARN',
    stringList: 'NotificationTypes',
    what: 'entries with a TopicARN',
  },
};

export const LIST_KINDS: readonly ListKind[] = [
  'Tags',
  'LoadBalancerNames',
  'TargetGroupARNs',
  'MetricsCollection',
  'LifecycleHookSpecificationList',
  'TrafficSources',
  'NotificationConfigurations',
];

export type ListRead =
  | { kind: 'list'; items: unknown[] }
  | { kind: 'malformed'; secretDerived: boolean; onlySecret: boolean };

export function isAttachmentKind(kind: ListKind): kind is AttachmentKind {
  return kind === 'LoadBalancerNames' || kind === 'TargetGroupARNs';
}

/**
 * A recorded secret-derived identity is accepted, or every later update fails; a desired one is
 * malformed.
 */
export type ListSide = 'desired' | 'recorded';

export function isWellFormedEntry(
  kind: ListKind,
  entry: unknown,
  side: ListSide,
  ignoreSecrets = false
): boolean {
  if (isAttachmentKind(kind)) {
    return (
      typeof entry === 'string' &&
      entry.length > 0 &&
      entry.length <= ATTACHMENT_MAX_LENGTH[kind] &&
      !/\s/.test(entry) &&
      (ignoreSecrets || !holdsSecretDerivedEntry(entry))
    );
  }
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
  const { identity, stringList } = ENTRY_SHAPE[kind];
  const record = entry as Record<string, unknown>;
  const id = record[identity];
  if (typeof id !== 'string' || id.length === 0) return false;
  if (side === 'desired' && !ignoreSecrets && holdsSecretDerivedEntry(id)) return false;
  if (stringList !== undefined) {
    const list = record[stringList];
    if (list != null && !(Array.isArray(list) && list.every((v) => typeof v === 'string'))) {
      return false;
    }
    if (
      side === 'desired' &&
      !ignoreSecrets &&
      Array.isArray(list) &&
      list.some((v) => holdsSecretDerivedEntry(v))
    ) {
      return false;
    }
  }
  return true;
}

export function readList(kind: ListKind, value: unknown, side: ListSide): ListRead {
  if (value === undefined || value === null) return { kind: 'list', items: [] };
  if (Array.isArray(value) && value.every((entry) => isWellFormedEntry(kind, entry, side))) {
    return { kind: 'list', items: value };
  }
  return {
    kind: 'malformed',
    secretDerived: holdsSecretDerivedEntry(value),
    onlySecret:
      Array.isArray(value) && value.every((entry) => isWellFormedEntry(kind, entry, side, true)),
  };
}

export function secretDerivedCause(kinds: ListKind[], read: Record<ListKind, ListRead>): string {
  const secret = kinds.filter((k) => {
    const r = read[k];
    return r.kind === 'malformed' && r.onlySecret;
  });
  return secret.length === 0
    ? ''
    : ` (${secret.join(' / ')} holds a dynamic reference or its mask where a name belongs, ` +
        `which names nothing Auto Scaling accepts)`;
}

export function listWhat(kind: ListKind): string {
  return isAttachmentKind(kind) ? ATTACHMENT_WHAT[kind] : ENTRY_SHAPE[kind].what;
}

export function readLists(
  values: Record<ListKind, unknown>,
  side: ListSide
): Record<ListKind, ListRead> {
  const out = {} as Record<ListKind, ListRead>;
  for (const kind of LIST_KINDS) out[kind] = readList(kind, values[kind], side);
  return out;
}

export function malformedKinds(read: Record<ListKind, ListRead>): ListKind[] {
  return LIST_KINDS.filter((k) => read[k].kind === 'malformed');
}

/** Drop secret-derived recorded identities so no Delete / Detach names a literal {{resolve:...}}. */
export function removableRecorded(kind: ListKind, items: unknown[]): unknown[] {
  if (isAttachmentKind(kind)) return items;
  const { identity, stringList } = ENTRY_SHAPE[kind];
  return items
    .filter((e) => !holdsSecretDerivedEntry((e as Record<string, unknown>)[identity]))
    .flatMap((e) => {
      // Drop a whole emptied entry only for MetricsCollection, where an empty member list means
      // ALL.
      if (stringList === undefined) return [e];
      const record = e as Record<string, unknown>;
      const list = record[stringList];
      if (!Array.isArray(list) || !list.some((v) => holdsSecretDerivedEntry(v))) return [e];
      const kept = list.filter((v) => !holdsSecretDerivedEntry(v));
      if (kept.length === 0 && kind === 'MetricsCollection') return [];
      return [{ ...record, [stringList]: kept }];
    });
}

export function itemsOf(read: ListRead): unknown[] {
  return read.kind === 'list' ? read.items : [];
}

export type ZoneMembers = { AvailabilityZones?: string[]; AvailabilityZoneIds?: string[] };

export function declaresSubnets(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : typeof value === 'string' && value !== '';
}

/**
 * AWS refuses AvailabilityZones with AvailabilityZoneIds, yet readback reports both, so a
 * state-borne bag must send at most one.
 */
export function zoneMembers(
  properties: Record<string, unknown>,
  stateBorne: boolean,
  previousProperties?: Record<string, unknown>
): ZoneMembers {
  const names = properties['AvailabilityZones'] as string[] | undefined;
  const ids = properties['AvailabilityZoneIds'] as string[] | undefined;
  if (!stateBorne || names === undefined || ids === undefined) {
    return {
      ...(names !== undefined && { AvailabilityZones: names }),
      ...(ids !== undefined && { AvailabilityZoneIds: ids }),
    };
  }
  if (declaresSubnets(properties['VPCZoneIdentifier'])) return {};
  const changed = (key: string): boolean =>
    previousProperties === undefined ||
    JSON.stringify(properties[key]) !== JSON.stringify(previousProperties[key]);
  if (Array.isArray(ids) && ids.length > 0 && changed('AvailabilityZoneIds')) {
    return { AvailabilityZoneIds: ids };
  }
  if (changed('AvailabilityZones')) return { AvailabilityZones: names };
  return {};
}

export function isFoldableMetricsEntry(entry: unknown): boolean {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const { Granularity, Metrics } = entry as { Granularity?: unknown; Metrics?: unknown };
  return (
    typeof Granularity === 'string' &&
    Granularity.length > 0 &&
    (Metrics == null || (Array.isArray(Metrics) && Metrics.every((m) => typeof m === 'string')))
  );
}

/**
 * Metrics AWS enables when none are named; a lower bound, as AWS can add more. Some are
 * undocumented.
 */
export const ALL_GROUP_METRICS: readonly string[] = [
  'GroupAndWarmPoolDesiredCapacity',
  'GroupAndWarmPoolTotalCapacity',
  'GroupDesiredCapacity',
  'GroupInServiceCapacity',
  'GroupInServiceInstances',
  'GroupMaxSize',
  'GroupMinSize',
  'GroupPendingCapacity',
  'GroupPendingInstances',
  'GroupStandbyCapacity',
  'GroupStandbyInstances',
  'GroupTerminatingCapacity',
  'GroupTerminatingInstances',
  'GroupTerminatingRetainedCapacity',
  'GroupTerminatingRetainedInstances',
  'GroupTotalCapacity',
  'GroupTotalInstances',
  'WarmPoolDesiredCapacity',
  'WarmPoolMinSize',
  'WarmPoolPendingCapacity',
  'WarmPoolPendingRetainedCapacity',
  'WarmPoolTerminatingCapacity',
  'WarmPoolTerminatingRetainedCapacity',
  'WarmPoolTotalCapacity',
  'WarmPoolWarmedCapacity',
];

/**
 * A list naming every known metric is sent as ALL (no Metrics): some names may not be accepted
 * explicitly by the API.
 */
export function holdsAllKnownMetrics(metrics: readonly string[]): boolean {
  return ALL_GROUP_METRICS.every((m) => metrics.includes(m));
}

export type FoldedMetrics = { Granularity: string; Metrics?: string[] };

export function foldMetricsCollection(value: unknown): FoldedMetrics[] {
  if (!Array.isArray(value)) return [];
  const byGranularity = new Map<string, Set<string> | 'ALL'>();
  for (const raw of value) {
    if (raw === null || typeof raw !== 'object') continue;
    const entry = raw as { Granularity?: unknown; Metrics?: unknown };
    if (typeof entry.Granularity !== 'string' || entry.Granularity.length === 0) continue;
    const metrics = Array.isArray(entry.Metrics)
      ? entry.Metrics.filter((m): m is string => typeof m === 'string')
      : [];
    const current = byGranularity.get(entry.Granularity);
    if (metrics.length === 0 || current === 'ALL') {
      byGranularity.set(entry.Granularity, 'ALL');
      continue;
    }
    const set = current ?? new Set<string>();
    for (const m of metrics) set.add(m);
    byGranularity.set(entry.Granularity, set);
  }
  return [...byGranularity.keys()].sort().map((granularity) => {
    const metrics = byGranularity.get(granularity)!;
    return metrics === 'ALL'
      ? { Granularity: granularity }
      : { Granularity: granularity, Metrics: [...metrics].sort() };
  });
}

export function autoScalingGroupProtectionSite(
  groupName: string,
  region: string | undefined,
  removedLevel: () => string | undefined
): ProtectionGuardSite {
  return {
    subject: 'AutoScalingGroup',
    guardName: 'DeletionProtection',
    noun: 'group',
    isNotFound: (error) => {
      if (typeof error !== 'object' || error === null) return false;
      const { name, message } = error as { name?: unknown; message?: unknown };
      return (
        name === 'ValidationError' &&
        typeof message === 'string' &&
        /not found|does not exist/i.test(message)
      );
    },
    notFoundMeaning:
      'Auto Scaling answered that the group was not found. That most commonly means the ' +
      'group is gone, and it can also mean it is not in this region or account.',
    commands: () => {
      const aws = pasteableAwsCommand();
      const regionArg = region ? aws` --region ${region}` : aws``;
      const level = removedLevel();
      const restore =
        level === undefined
          ? WITHHELD_AWS_COMMAND
          : aws`aws autoscaling update-auto-scaling-group --auto-scaling-group-name ${groupName}${regionArg} --deletion-protection ${level}`.render();
      return {
        check:
          aws`aws autoscaling describe-auto-scaling-groups --auto-scaling-group-names ${groupName}${regionArg}`.render(),
        restoreAfterNotFound: restore,
        restoreLive: restore,
      };
    },
  };
}

export class LaunchedInstanceGoneError extends Error {
  override readonly name = 'LaunchedInstanceGone';
  constructor(instanceId: string, state: string) {
    super(`instance ${instanceId} is ${state}`);
  }
}

export const GONE_INSTANCE_STATES: ReadonlySet<string> = new Set(['shutting-down', 'terminated']);

/**
 * A terminated instance can fail writes with errors other than NotFound, so reEnable reads the
 * state back to detect a gone one.
 */
export function autoScalingGroupInstanceProtectionSite(
  instanceId: string,
  region: string | undefined
): ProtectionGuardSite {
  const ec2Site = ec2InstanceProtectionSite(instanceId, region);
  return {
    ...ec2Site,
    subject: 'EC2 Instance launched by AutoScalingGroup',
    isNotFound: (error) =>
      ec2Site.isNotFound(error) ||
      (typeof error === 'object' &&
        error !== null &&
        (error as { name?: unknown }).name === 'LaunchedInstanceGone'),
    notFoundMeaning:
      'EC2 answered that the instance was not found, or reports it shutting-down or terminated ' +
      '(the group may have replaced it). That most commonly means the instance is gone, and a ' +
      'not-found answer can also mean it is not in this region or account.',
  };
}

export const EC2_INSTANCE_TYPE = 'AWS::EC2::Instance';

export function mapEnabledMetricsToCfn(
  enabledMetrics:
    | Array<{ Metric?: string | undefined; Granularity?: string | undefined }>
    | undefined
): Array<{ Granularity: string; Metrics?: string[] }> {
  if (!enabledMetrics || enabledMetrics.length === 0) return [];
  const byGranularity = new Map<string, Set<string>>();
  for (const e of enabledMetrics) {
    const g = e.Granularity;
    if (!g) continue;
    let set = byGranularity.get(g);
    if (!set) {
      set = new Set();
      byGranularity.set(g, set);
    }
    if (e.Metric) set.add(e.Metric);
  }
  const result: Array<{ Granularity: string; Metrics?: string[] }> = [];
  for (const granularity of Array.from(byGranularity.keys()).sort()) {
    const metrics = Array.from(byGranularity.get(granularity) ?? []).sort();
    result.push(
      metrics.length > 0
        ? { Granularity: granularity, Metrics: metrics }
        : { Granularity: granularity }
    );
  }
  return result;
}

export function mapLifecycleHooksToCfn(
  hooks: Array<{
    LifecycleHookName?: string | undefined;
    LifecycleTransition?: string | undefined;
    NotificationTargetARN?: string | undefined;
    RoleARN?: string | undefined;
    NotificationMetadata?: string | undefined;
    HeartbeatTimeout?: number | undefined;
    DefaultResult?: string | undefined;
  }>
): Array<Record<string, unknown>> {
  if (!hooks || hooks.length === 0) return [];
  const result: Array<Record<string, unknown>> = [];
  for (const h of hooks) {
    if (!h.LifecycleHookName) continue;
    const entry: Record<string, unknown> = { LifecycleHookName: h.LifecycleHookName };
    if (h.LifecycleTransition !== undefined) entry['LifecycleTransition'] = h.LifecycleTransition;
    if (h.RoleARN !== undefined) entry['RoleARN'] = h.RoleARN;
    if (h.NotificationTargetARN !== undefined) {
      entry['NotificationTargetARN'] = h.NotificationTargetARN;
    }
    if (h.NotificationMetadata !== undefined) {
      entry['NotificationMetadata'] = h.NotificationMetadata;
    }
    if (h.HeartbeatTimeout !== undefined) entry['HeartbeatTimeout'] = h.HeartbeatTimeout;
    if (h.DefaultResult !== undefined) entry['DefaultResult'] = h.DefaultResult;
    result.push(entry);
  }
  result.sort((a, b) =>
    String(a['LifecycleHookName']).localeCompare(String(b['LifecycleHookName']))
  );
  return result;
}

export function mapTrafficSourcesToCfn(
  trafficSources: Array<{ Identifier?: string | undefined; Type?: string | undefined }>
): Array<Record<string, unknown>> {
  if (!trafficSources || trafficSources.length === 0) return [];
  const result: Array<Record<string, unknown>> = [];
  for (const t of trafficSources) {
    if (!t.Identifier) continue;
    const entry: Record<string, unknown> = { Identifier: t.Identifier };
    if (t.Type !== undefined) entry['Type'] = t.Type;
    result.push(entry);
  }
  result.sort((a, b) => String(a['Identifier']).localeCompare(String(b['Identifier'])));
  return result;
}

export function mapNotificationsToCfn(
  configurations: Array<{ TopicARN?: string | undefined; NotificationType?: string | undefined }>
): Array<Record<string, unknown>> {
  if (!configurations || configurations.length === 0) return [];
  const byTopic = new Map<string, Set<string>>();
  for (const c of configurations) {
    if (!c.TopicARN) continue;
    let set = byTopic.get(c.TopicARN);
    if (!set) {
      set = new Set();
      byTopic.set(c.TopicARN, set);
    }
    if (c.NotificationType) set.add(c.NotificationType);
  }
  const result: Array<Record<string, unknown>> = [];
  for (const topic of Array.from(byTopic.keys()).sort()) {
    const types = Array.from(byTopic.get(topic) ?? []).sort();
    result.push({ TopicARN: topic, NotificationTypes: types });
  }
  return result;
}
