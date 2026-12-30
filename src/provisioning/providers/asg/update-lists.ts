import { noteTagSend } from '../../tag-sends.js';
import type { ASGProvider } from '../asg-provider.js';
import {
  EnableMetricsCollectionCommand,
  DisableMetricsCollectionCommand,
  PutLifecycleHookCommand,
  DeleteLifecycleHookCommand,
  AttachTrafficSourcesCommand,
  DetachTrafficSourcesCommand,
  PutNotificationConfigurationCommand,
  DeleteNotificationConfigurationCommand,
  CreateOrUpdateTagsCommand,
  DeleteTagsCommand,
  AttachLoadBalancersCommand,
  DetachLoadBalancersCommand,
  AttachLoadBalancerTargetGroupsCommand,
  DetachLoadBalancerTargetGroupsCommand,
} from '@aws-sdk/client-auto-scaling';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { SecretMasker } from '../../../types/resource.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { removeMembers } from './absent-removal.js';
import {
  type AttachmentKind,
  type ListKind,
  LIST_KINDS,
  type ListRead,
  isAttachmentKind,
  secretDerivedCause,
  listWhat,
  readLists,
  malformedKinds,
  removableRecorded,
  itemsOf,
  holdsAllKnownMetrics,
  type FoldedMetrics,
  foldMetricsCollection,
} from './shared.js';
import { runSwap, throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * A malformed recorded LB/target group list is read from the live group, ADD-only: never detach
 * based on an unreadable record.
 */
export async function readUpdateLists(
  this: ASGProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  desired: Record<ListKind, unknown>,
  recorded: Record<ListKind, unknown>
): Promise<{
  next: Record<ListKind, unknown[]>;
  prev: Record<ListKind, unknown[]>;
  retained: Record<AttachmentKind, string[]>;
}> {
  const nextRead = readLists(desired, 'desired');
  const prevRead = readLists(recorded, 'recorded');
  const badNext = malformedKinds(nextRead);
  let badPrev = malformedKinds(prevRead);
  const retained: Record<AttachmentKind, string[]> = {
    LoadBalancerNames: [],
    TargetGroupARNs: [],
  };
  const readLive = (k: ListKind): boolean => {
    const read = prevRead[k];
    return isAttachmentKind(k) && read.kind === 'malformed';
  };

  if (badNext.length === 0 && badPrev.length > 0 && badPrev.every(readLive)) {
    const kinds = badPrev.join(' / ');
    let group: Awaited<ReturnType<ASGProvider['describeGroup']>>;
    try {
      group = await this.describeGroup(physicalId);
    } catch (error) {
      // Not marked non-retryable: a throttled read is worth retrying, classified through cause.
      throw new ProvisioningError(
        `the recorded ${kinds} of AutoScalingGroup ${logicalId} is not a list cdkd can read, ` +
          `and the live group could not be read from Auto Scaling instead — nothing was ` +
          `attached or detached`,
        resourceType,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      );
    }
    for (const kind of badPrev as AttachmentKind[]) {
      const live = (group?.[kind] ?? []).filter((v): v is string => typeof v === 'string');
      const wanted = itemsOf(nextRead[kind]);
      prevRead[kind] = { kind: 'list', items: live.filter((v) => wanted.includes(v)) };
      retained[kind] = live.filter((v) => !wanted.includes(v));
      if (retained[kind].length > 0) {
        this.logger.warn(
          safeMsg`The recorded ${kind} of AutoScalingGroup ${logicalId} is not a list cdkd can read, so cdkd read it from Auto Scaling; the group holds ${kind} entries the desired list does not name, and cdkd left them attached. Detach them yourself if they are no longer wanted.`
        );
      }
    }
    badPrev = [];
  }

  if (badNext.length > 0 || badPrev.length > 0) {
    const which = [...badNext.map((k) => `desired ${k}`), ...badPrev.map((k) => `recorded ${k}`)];
    const what = [...new Set([...badNext, ...badPrev].map(listWhat))];
    throw markNonRetryable(
      new ProvisioningError(
        `${which.join(' / ')} of AutoScalingGroup ${logicalId} is not a list of ` +
          `${what.join(' / ')}${secretDerivedCause(badNext, nextRead)} — nothing was attached, ` +
          `detached or removed` +
          (badPrev.length > 0 ? `: ${this.recordedListRepair(badPrev, prevRead)}` : ''),
        resourceType,
        logicalId,
        physicalId
      )
    );
  }

  const next = {} as Record<ListKind, unknown[]>;
  const prev = {} as Record<ListKind, unknown[]>;
  for (const kind of LIST_KINDS) {
    next[kind] = itemsOf(nextRead[kind]);
    prev[kind] = removableRecorded(kind, itemsOf(prevRead[kind]));
  }
  return { next, prev, retained };
}

/**
 * Never tell the user to write a secret-derived value into state.json; setting the recorded list
 * to [] is always safe.
 */
export function recordedListRepair(
  this: ASGProvider,
  kinds: ListKind[],
  read: Record<ListKind, ListRead>
): string {
  const live = kinds.filter(isAttachmentKind);
  const entry = kinds.filter((k) => !isAttachmentKind(k));
  const secret = entry.filter((k) => {
    const r = read[k];
    return r.kind === 'malformed' && r.secretDerived;
  });
  const plain = entry.filter((k) => !secret.includes(k));
  const parts: string[] = [];
  if (plain.length > 0) {
    parts.push(
      `repair the recorded ${plain.join(' / ')} in state.json to a list of ` +
        `${[...new Set(plain.map(listWhat))].join(' / ')} and re-run`
    );
  }
  if (secret.length > 0) {
    parts.push(
      `the recorded ${secret.join(' / ')} is secret-derived (cdkd keeps the dynamic reference ` +
        `or its mask in state), so do not write the value into state.json; set it to [] in ` +
        `state.json and re-run, which removes nothing`
    );
  }
  if (live.length > 0) {
    parts.push(
      `the recorded ${live.join(' / ')} needs no repair: cdkd reads it from Auto Scaling ` +
        `instead once every desired list and every other recorded list is well-formed`
    );
  }
  return parts.join('; ');
}

export async function applyTagsDiff(
  this: ASGProvider,
  physicalId: string,
  next: unknown[],
  prev: unknown[]
): Promise<void> {
  if (JSON.stringify(next) === JSON.stringify(prev)) return;
  type CfnTag = { Key?: string; Value?: string; PropagateAtLaunch?: boolean };
  const nextEntries = next as CfnTag[];
  const prevEntries = prev as CfnTag[];
  const nextByKey = new Map<string, CfnTag>();
  for (const t of nextEntries) {
    if (t.Key) nextByKey.set(t.Key, t);
  }
  const prevByKey = new Map<string, CfnTag>();
  for (const t of prevEntries) {
    if (t.Key) prevByKey.set(t.Key, t);
  }
  const toDelete: CfnTag[] = [];
  for (const [key, tag] of prevByKey) {
    if (!nextByKey.has(key)) toDelete.push(tag);
  }
  if (toDelete.length > 0) {
    await this.getClient().send(
      new DeleteTagsCommand({
        // Omit Value and PropagateAtLaunch: AWS treats them as match filters, so a drifted tag
        // would silently survive.
        Tags: toDelete.map((t) => ({
          ResourceId: physicalId,
          ResourceType: 'auto-scaling-group',
          Key: t.Key as string,
        })),
      })
    );
  }
  const toUpsert: CfnTag[] = [];
  for (const [key, tag] of nextByKey) {
    const before = prevByKey.get(key);
    const held = coerceCfnBoolean(before?.PropagateAtLaunch);
    const flag = coerceCfnBoolean(tag.PropagateAtLaunch) ?? held;
    if (before && before.Value === tag.Value && held === flag) continue;
    // AWS refuses a tag without it. A create sends `false` too.
    toUpsert.push({ ...tag, PropagateAtLaunch: flag ?? false });
  }
  const valuesOf = (tags: Iterable<CfnTag>): Map<string, string> =>
    new Map([...tags].map((t) => [t.Key as string, String(t.Value ?? '')]));
  noteTagSend({
    declared: valuesOf(nextByKey.values()),
    set: valuesOf(toUpsert),
    removed: new Set(toDelete.map((t) => t.Key as string)),
  });
  if (toUpsert.length > 0) {
    await this.getClient().send(
      new CreateOrUpdateTagsCommand({
        Tags: toUpsert.map((t) => ({
          ResourceId: physicalId,
          ResourceType: 'auto-scaling-group',
          Key: t.Key as string,
          ...(t.Value !== undefined && { Value: t.Value }),
          PropagateAtLaunch: t.PropagateAtLaunch,
        })),
      })
    );
  }
}

interface ListSwap<T> {
  toDetach: T[];
  toAttach: T[];
  detach: (batch: T[]) => Promise<unknown>;
  attach: (members: T[]) => Promise<unknown>;
}

/**
 * Detach first and restore on failure; members moving to TrafficSources attach in the same swap so
 * a stop cannot strand them.
 */
async function runListSwap<T>(
  provider: ASGProvider,
  what: string,
  swap: ListSwap<T> | undefined,
  attachMovedIn?: () => Promise<unknown>,
  maskSecrets: SecretMasker = (text) => text
): Promise<void> {
  if (swap === undefined) return;
  const taken: T[] = [];
  await runSwap({
    what,
    first: (accepted) =>
      removeMembers(swap.toDetach, async (batch) => {
        await swap.detach(batch);
        taken.push(...batch);
        accepted();
      }),
    second: async () => {
      if (swap.toAttach.length > 0) {
        throwIfDeadlineExpired();
        await swap.attach(swap.toAttach);
      }
      if (attachMovedIn !== undefined) {
        throwIfDeadlineExpired();
        await attachMovedIn();
      }
    },
    recover: async () => {
      if (taken.length === 0) return;
      try {
        await swap.attach(taken);
      } catch {
        provider.logger.warn(
          maskSecrets(
            safeMsg`${what} did not complete and putting back what it detached failed too; re-run the deploy to attach them again`
          )
        );
      }
    },
  });
}

function loadBalancerNamesSwap(
  this: ASGProvider,
  physicalId: string,
  nextNames: string[],
  prevNames: string[]
): ListSwap<string> | undefined {
  if (JSON.stringify(nextNames) === JSON.stringify(prevNames)) return undefined;
  const nextSet = new Set(nextNames);
  const prevSet = new Set(prevNames);
  return {
    toAttach: nextNames.filter((n) => !prevSet.has(n)),
    toDetach: prevNames.filter((n) => !nextSet.has(n)),
    detach: (batch) =>
      this.getClient().send(
        new DetachLoadBalancersCommand({
          AutoScalingGroupName: physicalId,
          LoadBalancerNames: batch,
        })
      ),
    attach: (members) =>
      this.getClient().send(
        new AttachLoadBalancersCommand({
          AutoScalingGroupName: physicalId,
          LoadBalancerNames: members,
        })
      ),
  };
}

function targetGroupArnsSwap(
  this: ASGProvider,
  physicalId: string,
  nextArns: string[],
  prevArns: string[]
): ListSwap<string> | undefined {
  if (JSON.stringify(nextArns) === JSON.stringify(prevArns)) return undefined;
  const nextSet = new Set(nextArns);
  const prevSet = new Set(prevArns);
  const toAttach = nextArns.filter((a) => !prevSet.has(a));
  const toDetach = prevArns.filter((a) => !nextSet.has(a));
  if (toAttach.length === 0 && toDetach.length === 0) return undefined;
  return {
    toAttach,
    toDetach,
    detach: (batch) =>
      this.getClient().send(
        new DetachLoadBalancerTargetGroupsCommand({
          AutoScalingGroupName: physicalId,
          TargetGroupARNs: batch,
        })
      ),
    attach: (members) =>
      this.getClient().send(
        new AttachLoadBalancerTargetGroupsCommand({
          AutoScalingGroupName: physicalId,
          TargetGroupARNs: members,
        })
      ),
  };
}

export type TrafficSourceEntry = { Identifier?: string; Type?: string };

function trafficSourceIdentifiers(entries: TrafficSourceEntry[]) {
  return entries.map((e) => ({
    Identifier: e.Identifier as string,
    ...(e.Type !== undefined && { Type: e.Type }),
  }));
}

export function trafficSourcesMovedIn(
  movedFrom: readonly string[],
  next: unknown[],
  prev: unknown[]
): TrafficSourceEntry[] {
  const left = new Set(movedFrom);
  const before = new Set((prev as TrafficSourceEntry[]).map((e) => e.Identifier));
  return (next as TrafficSourceEntry[]).filter(
    (e) => e.Identifier !== undefined && left.has(e.Identifier) && !before.has(e.Identifier)
  );
}

function attachMovedIn(
  this: ASGProvider,
  physicalId: string,
  movedIn: TrafficSourceEntry[]
): (() => Promise<unknown>) | undefined {
  if (movedIn.length === 0) return undefined;
  return () =>
    this.getClient().send(
      new AttachTrafficSourcesCommand({
        AutoScalingGroupName: physicalId,
        TrafficSources: trafficSourceIdentifiers(movedIn),
      })
    );
}

function trafficSourcesSwap(
  this: ASGProvider,
  physicalId: string,
  next: unknown[],
  prev: unknown[]
): ListSwap<TrafficSourceEntry> | undefined {
  if (JSON.stringify(next) === JSON.stringify(prev)) return undefined;
  const nextEntries = next as TrafficSourceEntry[];
  const prevEntries = prev as TrafficSourceEntry[];
  const nextIds = new Set(nextEntries.map((e) => e.Identifier).filter((i): i is string => !!i));
  const prevIds = new Set(prevEntries.map((e) => e.Identifier).filter((i): i is string => !!i));
  return {
    toDetach: prevEntries.filter((e) => e.Identifier && !nextIds.has(e.Identifier)),
    toAttach: nextEntries.filter((e) => e.Identifier && !prevIds.has(e.Identifier)),
    detach: (batch) =>
      this.getClient().send(
        new DetachTrafficSourcesCommand({
          AutoScalingGroupName: physicalId,
          TrafficSources: trafficSourceIdentifiers(batch),
        })
      ),
    attach: (members) =>
      this.getClient().send(
        new AttachTrafficSourcesCommand({
          AutoScalingGroupName: physicalId,
          TrafficSources: trafficSourceIdentifiers(members),
        })
      ),
  };
}

export async function applyLoadBalancerNamesDiff(
  this: ASGProvider,
  physicalId: string,
  nextNames: string[],
  prevNames: string[],
  movedIn: TrafficSourceEntry[] = [],
  maskSecrets?: SecretMasker
): Promise<void> {
  await runListSwap(
    this,
    `AutoScalingGroup ${physicalId} load balancer change`,
    loadBalancerNamesSwap.call(this, physicalId, nextNames, prevNames),
    attachMovedIn.call(this, physicalId, movedIn),
    maskSecrets
  );
}

export async function applyTargetGroupArnsDiff(
  this: ASGProvider,
  physicalId: string,
  nextArns: string[],
  prevArns: string[],
  maskSecrets?: SecretMasker,
  retainedArns: string[] = [],
  movedIn: TrafficSourceEntry[] = [],
  eitherArns: string[] = []
): Promise<void> {
  const swap = targetGroupArnsSwap.call(this, physicalId, nextArns, prevArns);
  await runListSwap(
    this,
    `AutoScalingGroup ${physicalId} target group change`,
    swap,
    attachMovedIn.call(this, physicalId, movedIn),
    maskSecrets
  );
  // Target group attach is async: poll until Describe lists it, or a following drift read sees
  // stale state.
  if (swap !== undefined) {
    const movedTargetGroups = elbv2TrafficSourceIds(movedIn);
    await this.waitForTargetGroupArnsConvergence(
      physicalId,
      new Set([...nextArns, ...retainedArns, ...movedTargetGroups]),
      maskSecrets,
      new Set(eitherArns)
    );
  }
}

/**
 * MetricsCollection is a set per granularity with several entries each: fold before diffing, or
 * only the last entry counts.
 */
export async function applyMetricsCollectionDiff(
  this: ASGProvider,
  physicalId: string,
  next: unknown[],
  prev: unknown[]
): Promise<void> {
  const nextFold = foldMetricsCollection(next);
  const prevFold = foldMetricsCollection(prev);
  if (JSON.stringify(nextFold) === JSON.stringify(prevFold)) return;
  const toMap = (fold: FoldedMetrics[]): Map<string, string[] | undefined> =>
    new Map(fold.map((e) => [e.Granularity, e.Metrics]));
  const prevBy = toMap(prevFold);
  const nextBy = toMap(nextFold);
  const disable = async (metrics: string[] | undefined): Promise<void> => {
    await this.getClient().send(
      new DisableMetricsCollectionCommand({
        AutoScalingGroupName: physicalId,
        ...(metrics !== undefined ? { Metrics: metrics } : {}),
      })
    );
  };
  const enable = async (granularity: string, metrics: string[] | undefined): Promise<void> => {
    // Never enable as ALL after a Disable went out: ALL would re-enable what it just removed.
    const asAll = metrics === undefined || (disables.length === 0 && holdsAllKnownMetrics(metrics));
    await this.getClient().send(
      new EnableMetricsCollectionCommand({
        AutoScalingGroupName: physicalId,
        Granularity: granularity,
        ...(asAll ? {} : { Metrics: metrics }),
      })
    );
  };
  // DisableMetricsCollection takes no Granularity: send all Disables first and, if any was sent,
  // re-enable every desired granularity, not only the changed ones.
  const disables: Array<string[] | undefined> = [];
  const changed = new Set<string>();
  for (const [granularity, metrics] of prevBy) {
    if (!nextBy.has(granularity)) disables.push(metrics);
  }
  for (const [granularity, metrics] of nextBy) {
    const had = prevBy.has(granularity);
    const before = prevBy.get(granularity);
    if (had && JSON.stringify(before ?? null) === JSON.stringify(metrics ?? null)) continue;
    changed.add(granularity);
    if (metrics !== undefined && had) {
      if (before === undefined) {
        disables.push(undefined);
      } else {
        const removed = before.filter((m) => !metrics.includes(m));
        if (removed.length > 0) disables.push(removed);
      }
    }
  }
  if (disables.length === 0) {
    for (const [granularity, metrics] of nextBy) {
      throwIfDeadlineExpired();
      if (changed.has(granularity)) await enable(granularity, metrics);
    }
    return;
  }
  await runSwap({
    what: `AutoScalingGroup ${physicalId} metrics collection change`,
    first: async (accepted) => {
      for (const metrics of disables) {
        await disable(metrics);
        accepted();
      }
    },
    second: async () => {
      for (const [granularity, metrics] of nextBy) await enable(granularity, metrics);
    },
  });
}

export async function applyLifecycleHooksDiff(
  this: ASGProvider,
  physicalId: string,
  next: unknown[],
  prev: unknown[]
): Promise<void> {
  if (JSON.stringify(next) === JSON.stringify(prev)) return;
  const nextEntries = next as Array<{
    LifecycleHookName?: string;
    LifecycleTransition?: string;
    RoleARN?: string;
    NotificationTargetARN?: string;
    NotificationMetadata?: string;
    HeartbeatTimeout?: number;
    DefaultResult?: string;
  }>;
  const prevEntries = prev as Array<{
    LifecycleHookName?: string;
  }>;
  const nextNames = new Set(
    nextEntries.map((e) => e.LifecycleHookName).filter((n): n is string => !!n)
  );
  for (const e of prevEntries) {
    if (e.LifecycleHookName && !nextNames.has(e.LifecycleHookName)) {
      throwIfDeadlineExpired();
      await removeMembers([e.LifecycleHookName], ([name]) =>
        this.getClient().send(
          new DeleteLifecycleHookCommand({
            AutoScalingGroupName: physicalId,
            LifecycleHookName: name,
          })
        )
      );
    }
  }
  const prevByName = new Map<string, unknown>();
  for (const e of prevEntries) {
    if (e.LifecycleHookName) prevByName.set(e.LifecycleHookName, e);
  }
  for (const e of nextEntries) {
    throwIfDeadlineExpired();
    if (!e.LifecycleHookName) continue;
    const prevHook = prevByName.get(e.LifecycleHookName);
    if (JSON.stringify(prevHook) === JSON.stringify(e)) continue;
    await this.getClient().send(
      new PutLifecycleHookCommand({
        AutoScalingGroupName: physicalId,
        LifecycleHookName: e.LifecycleHookName,
        ...(e.LifecycleTransition !== undefined && {
          LifecycleTransition: e.LifecycleTransition,
        }),
        ...(e.RoleARN !== undefined && { RoleARN: e.RoleARN }),
        ...(e.NotificationTargetARN !== undefined && {
          NotificationTargetARN: e.NotificationTargetARN,
        }),
        ...(e.NotificationMetadata !== undefined && {
          NotificationMetadata: e.NotificationMetadata,
        }),
        ...(e.HeartbeatTimeout !== undefined && { HeartbeatTimeout: e.HeartbeatTimeout }),
        ...(e.DefaultResult !== undefined && { DefaultResult: e.DefaultResult }),
      })
    );
  }
}

export async function applyTrafficSourcesDiff(
  this: ASGProvider,
  physicalId: string,
  next: unknown[],
  prev: unknown[],
  maskSecrets?: SecretMasker
): Promise<void> {
  await runListSwap(
    this,
    `AutoScalingGroup ${physicalId} traffic source change`,
    trafficSourcesSwap.call(this, physicalId, next, prev),
    undefined,
    maskSecrets
  );
}

/** AWS also lists ELBv2 traffic sources under TargetGroupARNs. */
export function elbv2TrafficSourceIds(entries: readonly unknown[]): string[] {
  return (entries as TrafficSourceEntry[])
    .filter(
      (e) =>
        typeof e.Identifier === 'string' &&
        (e.Type === 'elbv2' || (e.Type === undefined && e.Identifier.includes(':targetgroup/')))
    )
    .map((e) => e.Identifier as string);
}

export async function applyNotificationConfigurationsDiff(
  this: ASGProvider,
  physicalId: string,
  next: unknown[],
  prev: unknown[]
): Promise<void> {
  if (JSON.stringify(next) === JSON.stringify(prev)) return;
  const nextEntries = next as Array<{
    TopicARN?: string;
    NotificationTypes?: string[];
  }>;
  const prevEntries = prev as Array<{
    TopicARN?: string;
    NotificationTypes?: string[];
  }>;
  const nextByTopic = new Map<string, string[] | undefined>();
  for (const e of nextEntries) {
    if (e.TopicARN) nextByTopic.set(e.TopicARN, e.NotificationTypes);
  }
  const prevByTopic = new Map<string, string[] | undefined>();
  for (const e of prevEntries) {
    if (e.TopicARN) prevByTopic.set(e.TopicARN, e.NotificationTypes);
  }
  for (const topic of prevByTopic.keys()) {
    if (!nextByTopic.has(topic)) {
      throwIfDeadlineExpired();
      await removeMembers([topic], ([arn]) =>
        this.getClient().send(
          new DeleteNotificationConfigurationCommand({
            AutoScalingGroupName: physicalId,
            TopicARN: arn,
          })
        )
      );
    }
  }
  for (const [topic, types] of nextByTopic) {
    throwIfDeadlineExpired();
    const before = prevByTopic.get(topic);
    if (JSON.stringify(before ?? null) === JSON.stringify(types ?? null)) continue;
    await this.getClient().send(
      new PutNotificationConfigurationCommand({
        AutoScalingGroupName: physicalId,
        TopicARN: topic,
        NotificationTypes: types ?? [],
      })
    );
  }
}
