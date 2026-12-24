import {
  type ClusterState,
  type CloudWatchLogConfiguration,
  type MonitoringConfiguration,
} from '@aws-sdk/client-emr';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import type { ProtectionGuardSite } from '../deletion-protection-compensation.js';
import { onlySecretReferencesDiffer } from '../../secret-reference-immutable.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { AmbiguousCreateLatch, RecentIdSet } from '../ambiguous-create.js';
import { safeMsg } from '../../../utils/display-safe.js';

export const DEFAULT_MAX_WAIT_MS = 60 * 60 * 1000;
export const DEFAULT_POLL_INTERVAL_MS = 15_000;

export const CREATE_READY_STATES: ReadonlySet<ClusterState> = new Set<ClusterState>([
  'WAITING',
  'RUNNING',
]);

export const TERMINAL_STATES: ReadonlySet<ClusterState> = new Set<ClusterState>([
  'TERMINATED',
  'TERMINATED_WITH_ERRORS',
]);

export const ENDING_STATES: ReadonlySet<ClusterState> = new Set<ClusterState>([
  'TERMINATING',
  ...TERMINAL_STATES,
]);

export const MUTABLE_TOP_LEVEL_PROPS = new Set<string>([
  'Tags',
  'VisibleToAllUsers',
  'StepConcurrencyLevel',
  'ManagedScalingPolicy',
  'AutoTerminationPolicy',
]);

/**
 * CloudFormation keeps the live `StepConcurrencyLevel` on removal despite its documented default
 * of 1.
 */
export const LEFT_IN_PLACE_ON_REMOVAL = ['StepConcurrencyLevel'] as const;

export const leftInPlaceWarning = (
  logicalId: string,
  names: readonly string[],
  caller: 'deploy' | 'rollback'
): string => {
  const one = names.length === 1;
  const subject = one ? 'property' : 'properties';
  const verb = one ? 'is' : 'are';
  return caller === 'rollback'
    ? safeMsg`${logicalId} (AWS::EMR::Cluster): ${subject} ${names.join(', ')} ${verb} absent from the state being restored; ModifyCluster keeps a setting it is not sent, so the rollback leaves the value the failed deploy applied in place.`
    : safeMsg`${logicalId} (AWS::EMR::Cluster): ${subject} ${names.join(', ')} ${one ? 'was' : 'were'} removed from the template and ${one ? 'keeps its' : 'keep their'} current AWS value, as CloudFormation leaves ${one ? 'it' : 'them'}; ModifyCluster keeps a setting it is not sent. Declare the intended value explicitly to change it.`;
};

/** CloudFormation keeps the live `VisibleToAllUsers` when the template removes it. */
export const keptVisibleToAllUsersWarning = (
  logicalId: string,
  caller: 'deploy' | 'rollback'
): string =>
  caller === 'rollback'
    ? safeMsg`${logicalId} (AWS::EMR::Cluster): property VisibleToAllUsers is absent from the state being restored and cdkd recorded no usable pre-deploy reading of it, so the rollback keeps the value the failed deploy applied. Declare VisibleToAllUsers to set it.`
    : safeMsg`${logicalId} (AWS::EMR::Cluster): property VisibleToAllUsers was removed from the template and keeps its current AWS value, as CloudFormation leaves it; cdkd sends no SetVisibleToAllUsers. Declare the intended value explicitly to change it.`;

/** `recorded: false`: no reading from before the deploy says whether the cluster was auto-terminating. */
export const autoTerminateNotRestoredWarning = (logicalId: string, recorded: boolean): string => {
  const before = recorded
    ? "cdkd's record says this cluster was set to end after its last step before the failed deploy"
    : 'cdkd has no record of whether this cluster was set to end after its last step before the failed deploy; one that an older cdkd created without KeepJobFlowAliveWhenNoSteps was';
  return safeMsg`${logicalId} (AWS::EMR::Cluster): ${before}. That deploy may have turned this off, and the rollback does not turn it back on, because that would end an idle cluster at once. If the cluster is still running, it may stay up and be billed until you terminate it; to turn auto-termination back on, run aws emr modify-cluster-attributes with --cluster-id and --auto-terminate.`;
};

export const keepAliveUnconfirmedWarning = (logicalId: string): string =>
  safeMsg`${logicalId} (AWS::EMR::Cluster): Instances.KeepJobFlowAliveWhenNoSteps: true was sent, but the cluster could not be read afterwards. EMR accepts that call on an ended cluster without an error, so check that the cluster is still running.`;

export const toNumber = (v: unknown): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isNaN(n) ? undefined : n;
};

export const toBoolean = (v: unknown): boolean | undefined => {
  if (v === undefined) return undefined;
  if (typeof v === 'string') return v.toLowerCase() === 'true';
  return Boolean(v);
};

// cfn-verdict: emr-monitoring-unknown-key (dated in scripts/cfn-verdicts.ts, #8006)
export const MONITORING_CONFIGURATION_MEMBERS: ReadonlySet<string> = new Set([
  'CloudWatchLogConfiguration',
]);
export const CLOUDWATCH_LOG_CONFIGURATION_MEMBERS: ReadonlySet<string> = new Set([
  'Enabled',
  'LogGroupName',
  'LogStreamNamePrefix',
  'EncryptionKeyArn',
  'LogTypes',
]);

export const toSdkMonitoringConfiguration = (
  value: unknown,
  onUnknown: (path: string) => void
): MonitoringConfiguration | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) return value as MonitoringConfiguration;
  for (const key of Object.keys(value)) {
    if (!MONITORING_CONFIGURATION_MEMBERS.has(key)) onUnknown(`MonitoringConfiguration.${key}`);
  }
  const cw = value['CloudWatchLogConfiguration'];
  if (cw === undefined || cw === null) return {};
  if (!isPlainObject(cw)) {
    return { CloudWatchLogConfiguration: cw as CloudWatchLogConfiguration };
  }
  for (const key of Object.keys(cw)) {
    if (!CLOUDWATCH_LOG_CONFIGURATION_MEMBERS.has(key)) {
      onUnknown(`MonitoringConfiguration.CloudWatchLogConfiguration.${key}`);
    }
  }
  return {
    CloudWatchLogConfiguration: {
      Enabled: toBoolean(cw['Enabled']),
      LogGroupName: cw['LogGroupName'] as string | undefined,
      LogStreamNamePrefix: cw['LogStreamNamePrefix'] as string | undefined,
      EncryptionKeyArn: cw['EncryptionKeyArn'] as string | undefined,
      LogTypes: cw['LogTypes'] as Record<string, string[]> | undefined,
    },
  };
};

export const jsonEqual = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function withRecordedReferences(
  next: unknown,
  prev: unknown,
  mask: MaskerFn | undefined
): unknown {
  if (typeof prev === 'string' && typeof next === 'string') {
    return next !== prev && onlySecretReferencesDiffer(next, prev, mask) ? prev : next;
  }
  if (Array.isArray(prev) && Array.isArray(next) && prev.length === next.length) {
    return next.map((item, i) => withRecordedReferences(item, prev[i], mask));
  }
  if (isPlainObject(prev) && isPlainObject(next)) {
    return Object.fromEntries(
      Object.entries(next).map(([key, value]) => [
        key,
        withRecordedReferences(value, prev[key], mask),
      ])
    );
  }
  return next;
}

export interface InstancesResize {
  readonly type: 'CORE' | 'TASK';
  readonly path: string;
  readonly prev: Record<string, unknown>;
  readonly next: Record<string, unknown>;
}

export interface InstancesInPlacePlan {
  readonly terminationProtected: boolean;
  readonly unhealthyNodeReplacement: boolean;
  readonly keepAliveDeclared: boolean;
  readonly groups: readonly InstancesResize[];
  readonly fleets: readonly InstancesResize[];
}

export interface InstancesTargets {
  readonly groups: readonly { resize: InstancesResize; id: string }[];
  readonly fleets: readonly { resize: InstancesResize; id: string }[];
}

export const NO_INSTANCES_TARGETS: InstancesTargets = { groups: [], fleets: [] };

export const ENDED_GROUP_STATES: ReadonlySet<string> = new Set([
  'TERMINATING',
  'TERMINATED',
  'SHUTTING_DOWN',
  'ENDED',
]);
export const ENDED_FLEET_STATES: ReadonlySet<string> = new Set(['TERMINATING', 'TERMINATED']);

export const IDENTITY_MASK: MaskerFn = maskerOrIdentity(undefined);

export const EMPTY_INSTANCES_PLAN: InstancesInPlacePlan = {
  terminationProtected: false,
  unhealthyNodeReplacement: false,
  keepAliveDeclared: false,
  groups: [],
  fleets: [],
};

export const GROUP_IN_PLACE_MEMBERS = ['InstanceCount', 'AutoScalingPolicy'] as const;
export const FLEET_IN_PLACE_MEMBERS = ['TargetOnDemandCapacity', 'TargetSpotCapacity'] as const;

/** Call only when no member replaces: groups and fleets then pair by position on both sides. */
export function planInstancesInPlace(
  prev: Record<string, unknown>,
  next: Record<string, unknown>
): InstancesInPlacePlan {
  const moved = (a: unknown, b: unknown, keys: readonly string[]): boolean =>
    keys.some(
      (key) =>
        !jsonEqual(isPlainObject(a) ? a[key] : undefined, isPlainObject(b) ? b[key] : undefined)
    );
  const asBag = (value: unknown): Record<string, unknown> => (isPlainObject(value) ? value : {});
  const entries = (single: string, list: string, keys: readonly string[]): InstancesResize[] => {
    const out: InstancesResize[] = [];
    if (next[single] !== undefined && moved(prev[single], next[single], keys)) {
      out.push({
        type: 'CORE',
        path: single,
        prev: asBag(prev[single]),
        next: asBag(next[single]),
      });
    }
    const prevList = Array.isArray(prev[list]) ? (prev[list] as unknown[]) : [];
    const nextList = Array.isArray(next[list]) ? (next[list] as unknown[]) : [];
    nextList.forEach((entry, i) => {
      if (moved(prevList[i], entry, keys)) {
        out.push({
          type: 'TASK',
          path: list + '[' + String(i) + ']',
          prev: asBag(prevList[i]),
          next: asBag(entry),
        });
      }
    });
    return out;
  };
  return {
    terminationProtected: !jsonEqual(prev['TerminationProtected'], next['TerminationProtected']),
    unhealthyNodeReplacement: !jsonEqual(
      prev['UnhealthyNodeReplacement'],
      next['UnhealthyNodeReplacement']
    ),
    keepAliveDeclared:
      prev['KeepJobFlowAliveWhenNoSteps'] == null &&
      toBoolean(next['KeepJobFlowAliveWhenNoSteps']) === true,
    groups: entries('CoreInstanceGroup', 'TaskInstanceGroups', GROUP_IN_PLACE_MEMBERS),
    fleets: entries('CoreInstanceFleet', 'TaskInstanceFleets', FLEET_IN_PLACE_MEMBERS),
  };
}

export const removesCapacity = (resize: InstancesResize, key: string): boolean =>
  resize.next[key] === undefined && resize.prev[key] !== undefined;

/** Call only when no member replaces, as {@link planInstancesInPlace}. */
export function removedCapacity(
  prev: Record<string, unknown>,
  next: Record<string, unknown>
): { path: string; key: string } | undefined {
  const { groups, fleets } = planInstancesInPlace(prev, next);
  for (const [resizes, keys] of [
    [groups, ['InstanceCount']],
    [fleets, FLEET_IN_PLACE_MEMBERS],
  ] as const) {
    for (const resize of resizes) {
      const key = keys.find((member) => removesCapacity(resize, member));
      if (key !== undefined) return { path: resize.path, key };
    }
  }
  return undefined;
}

export const LIVE_CLUSTER_STATES: ClusterState[] = [
  'STARTING',
  'BOOTSTRAPPING',
  'RUNNING',
  'WAITING',
];

export const CLUSTER_ID_PATTERN = /^j-[0-9A-Z]+$/;

/**
 * RunJobFlow has no idempotency token. Module-scoped because one process can build several
 * providers.
 */
export const runJobFlowLatch = new AmbiguousCreateLatch('emr:RunJobFlow');
export const clustersCreatedByThisProcess = new RecentIdSet();

export function resetEMRClusterCreateRetryStateForTests(): void {
  runJobFlowLatch.resetForTests();
  clustersCreatedByThisProcess.resetForTests();
}

/** EMR has no not-found error; `InvalidRequestException` also covers other invalid requests. */
export function emrClusterProtectionSite(
  physicalId: string,
  region: string | undefined
): ProtectionGuardSite {
  return {
    subject: 'EMR Cluster',
    guardName: 'TerminationProtected',
    noun: 'cluster',
    isNotFound: (error) =>
      typeof error === 'object' &&
      error !== null &&
      (error as { name?: unknown }).name === 'InvalidRequestException',
    notFoundMeaning:
      'EMR answered InvalidRequestException. That can mean the cluster is gone, that it is not ' +
      'in this region or account, or that EMR refused the request for another reason.',
    commands: () => {
      const aws = pasteableAwsCommand();
      const regionArg = region ? aws` --region ${region}` : aws``;
      const restore = aws`aws emr modify-cluster-attributes --cluster-id ${physicalId}${regionArg} --termination-protected`;
      return {
        check: aws`aws emr describe-cluster --cluster-id ${physicalId}${regionArg}`.render(),
        restoreAfterNotFound: restore.render(),
        restoreLive: restore.render(),
      };
    },
  };
}

/** The reading the restored record holds, when a replay restores a template without the member. */
export function observedKeepAlive(
  context:
    | {
        replayingState?: boolean | undefined;
        restoredObservedProperties?: Readonly<Record<string, unknown>> | undefined;
      }
    | undefined
): boolean | undefined {
  const observed = context?.replayingState
    ? context.restoredObservedProperties?.['Instances']
    : undefined;
  const value = isPlainObject(observed) ? observed['KeepJobFlowAliveWhenNoSteps'] : undefined;
  return typeof value === 'boolean' ? value : undefined;
}
