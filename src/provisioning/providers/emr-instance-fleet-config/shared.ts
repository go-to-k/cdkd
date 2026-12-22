import type { InstanceFleetState } from '@aws-sdk/client-emr';
import { safeMsg } from '../../../utils/display-safe.js';
import { AmbiguousCreateLatch, RecentIdSet } from '../ambiguous-create.js';

export const DEFAULT_MAX_WAIT_MS = 60 * 60 * 1000;
export const DEFAULT_POLL_INTERVAL_MS = 15_000;

export const READY_STATES: ReadonlySet<InstanceFleetState> = new Set<InstanceFleetState>([
  'RUNNING',
]);

/**
 * `SUSPENDED` means a resize could not complete and EMR can no longer add or remove instances:
 * fail fast rather than poll to the timeout.
 */
export const FAILED_STATES: ReadonlySet<InstanceFleetState> = new Set<InstanceFleetState>([
  'SUSPENDED',
  'TERMINATED',
]);

export const toNumber = (v: unknown): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isNaN(n) ? undefined : n;
};

export const jsonEqual = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/** CloudFormation keeps both live values when the template removes them. */
export const LEFT_IN_PLACE_ON_REMOVAL = ['ResizeSpecifications', 'InstanceTypeConfigs'] as const;

export const leftInPlaceWarning = (
  logicalId: string,
  names: readonly string[],
  caller: 'deploy' | 'rollback'
): string => {
  const one = names.length === 1;
  const subject = one ? 'property' : 'properties';
  const verb = one ? 'is' : 'are';
  return caller === 'rollback'
    ? safeMsg`${logicalId} (AWS::EMR::InstanceFleetConfig): ${subject} ${names.join(', ')} ${verb} absent from the state being restored; ModifyInstanceFleet keeps a setting it is not sent, so the rollback leaves the value the failed deploy applied in place.`
    : safeMsg`${logicalId} (AWS::EMR::InstanceFleetConfig): ${subject} ${names.join(', ')} ${one ? 'was' : 'were'} removed from the template and ${one ? 'keeps its' : 'keep their'} current AWS value, as CloudFormation leaves ${one ? 'it' : 'them'}; ModifyInstanceFleet keeps a setting it is not sent. Declare the intended value explicitly to change it.`;
};

/**
 * A removed capacity keeps its live value; `ModifyInstanceFleet` needs both, so send the live
 * target.
 */
export const CAPACITIES = ['TargetOnDemandCapacity', 'TargetSpotCapacity'] as const;
export type CapacityKey = (typeof CAPACITIES)[number];

export const isCapacityValue = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0;

export const keptCapacityWarning = (
  logicalId: string,
  names: readonly string[],
  caller: 'deploy' | 'rollback'
): string => {
  const one = names.length === 1;
  const subject = one ? 'property' : 'properties';
  return caller === 'rollback'
    ? safeMsg`${logicalId} (AWS::EMR::InstanceFleetConfig): ${subject} ${names.join(', ')} ${one ? 'is' : 'are'} absent from the state being restored and cdkd recorded no usable pre-deploy reading of ${one ? 'it' : 'them'}, so the rollback keeps the capacity the failed deploy applied. Declare ${one ? 'it' : 'them'} to set the capacity.`
    : safeMsg`${logicalId} (AWS::EMR::InstanceFleetConfig): ${subject} ${names.join(', ')} ${one ? 'was' : 'were'} removed from the template and ${one ? 'keeps its' : 'keep their'} current AWS value, as CloudFormation leaves ${one ? 'it' : 'them'}; cdkd sends the fleet's live target for ${one ? 'it' : 'them'}. Declare the intended capacity explicitly to change it.`;
};

/**
 * AddInstanceFleet has no idempotency token. Module-scoped because one process can build several
 * providers.
 */
export const addInstanceFleetLatch = new AmbiguousCreateLatch('emr:AddInstanceFleet');
export const fleetsCreatedByThisProcess = new RecentIdSet();
