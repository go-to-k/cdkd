import {
  UpdateTableCommand,
  type OnDemandThroughput,
  type ReplicaGlobalSecondaryIndex,
  type TableDescription,
  type UpdateReplicationGroupMemberAction,
} from '@aws-sdk/client-dynamodb';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { coerceCfnInteger } from '../../config-shape.js';
import { indexEntriesByName } from '../../dynamodb-contributor-insights.js';
import type { UpdateContext } from '../../../types/resource.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { asRecord } from './capacity.js';
import { markUnsettled } from './projection.js';
import { recordHides } from './replica-secret-members.js';
import { localReplicaEntry } from './replica-shape.js';
import { ON_DEMAND_LIMIT_RESET } from './throughput.js';
import type { UpdatePhasePlanResult } from './update-plan.js';
import type { UpdateInScopeLocals } from './update.js';

const RESET = { MaxReadRequestUnits: ON_DEMAND_LIMIT_RESET };

/** No limit reads as absent, or as the value that asks for none. */
export const sameLimit = (a: number | undefined, b: number | undefined): boolean =>
  (a ?? ON_DEMAND_LIMIT_RESET) === (b ?? ON_DEMAND_LIMIT_RESET);

/** Whether a replica only holds what AWS copied from the deploy Region: it lists no override. */
function followsDeployRegion(
  table: TableDescription | undefined,
  region: string,
  indexName?: string
): boolean {
  const replica = table?.Replicas?.find((one) => one.RegionName === region);
  if (replica === undefined) return false;
  const [own, theirs] =
    indexName === undefined
      ? [table, replica]
      : [
          table?.GlobalSecondaryIndexes?.find((index) => index.IndexName === indexName),
          replica.GlobalSecondaryIndexes?.find((index) => index.IndexName === indexName),
        ];
  return (
    !sameLimit(own?.OnDemandThroughput?.MaxReadRequestUnits, undefined) &&
    theirs?.OnDemandThroughputOverride?.MaxReadRequestUnits === undefined
  );
}

type OwnRegionScope = Pick<
  UpdateInScopeLocals,
  | 'properties'
  | 'previousProperties'
  | 'physicalId'
  | 'logicalId'
  | 'maskSecrets'
  | 'currentRegion'
  | 'context'
> &
  Pick<UpdatePhasePlanResult, 'describeResp'>;

type Limits = Pick<
  UpdateReplicationGroupMemberAction,
  'OnDemandThroughputOverride' | 'GlobalSecondaryIndexes'
>;

/**
 * A read limit sent for the table or an index replaces every Region's own. Sent as the override of
 * the deploy Region's replica, as CloudFormation sends it, it moves that Region alone.
 *
 * A replica that declares no limit but holds a copy of the deploy Region's is cleared first: after
 * this change AWS lists the copy as its own, and a retry could not tell it from a limit set there.
 */
export async function sendOwnRegionLimits(
  this: DynamoDBGlobalTableProvider,
  scope: OwnRegionScope,
  limits: Limits
): Promise<void> {
  const { physicalId, logicalId, maskSecrets, currentRegion } = scope;
  const send = async (RegionName: string, update: Limits): Promise<void> => {
    const opts = RegionName === currentRegion ? {} : { region: RegionName };
    await this.waitForGlobalTableSettled(
      physicalId,
      logicalId,
      maskSecrets,
      'ends-on-interrupt',
      opts
    );
    markUnsettled('Replicas');
    throwIfDeadlineExpired();
    await this.dynamoDBClient.send(
      new UpdateTableCommand({
        TableName: physicalId,
        ReplicaUpdates: [{ Update: { RegionName, ...update } }],
      })
    );
    await this.waitForGlobalTableSettled(
      physicalId,
      logicalId,
      maskSecrets,
      'ends-on-interrupt',
      opts
    );
  };
  const live = scope.describeResp.Table;
  const replicas: unknown = scope.properties['Replicas'];
  for (const entry of Array.isArray(replicas) ? (replicas as unknown[]) : []) {
    const replica = asRecord(entry);
    const region = replica?.['Region'];
    if (replica === undefined || typeof region !== 'string' || region === currentRegion) continue;
    // A limit the template drops now is cleared with the replica's own changes.
    const sides = [replica, localReplicaEntry(scope.previousProperties, region)];
    const copied = (name?: string): boolean =>
      followsDeployRegion(live, region, name) &&
      !revertMayHideLimit(scope.context, region, name) &&
      !sides.some((side) => mayDeclareReadLimit(side, name));
    const indexes = (limits.GlobalSecondaryIndexes ?? []).flatMap(({ IndexName: name }) =>
      name !== undefined && copied(name) ? [indexReset(name)] : []
    );
    if (limits.OnDemandThroughputOverride !== undefined && copied()) {
      await send(region, { OnDemandThroughputOverride: { ...RESET } });
    } else if (indexes.length > 0) {
      await send(region, { GlobalSecondaryIndexes: indexes });
    }
  }
  await send(currentRegion, limits);
}

/** By raw presence: a value cdkd cannot read is still declared. An empty block asks for none. */
export function declaresReadLimit(holder: unknown): boolean {
  const entry = asRecord(holder);
  return ['ReadOnDemandThroughputSettings', 'OnDemandThroughputOverride'].some((key) => {
    const block = entry?.[key];
    const members = asRecord(block);
    return members === undefined
      ? block !== undefined && block !== null
      : Object.values(members).some((value) => value !== undefined);
  });
}

/** An index list or name cdkd cannot read may hold the limit, which must then not be cleared. */
function mayDeclareReadLimit(replica: unknown, indexName?: string): boolean {
  if (indexName === undefined) return declaresReadLimit(replica);
  const list = asRecord(replica)?.['GlobalSecondaryIndexes'];
  if (list === undefined || list === null) return false;
  if (!Array.isArray(list)) return true;
  return list.some((raw: unknown) => {
    const entry = asRecord(raw);
    if (entry === undefined) return raw !== undefined && raw !== null;
    const name = entry['IndexName'];
    return (
      declaresReadLimit(entry) &&
      (name === indexName || typeof name !== 'string' || recordHides(name))
    );
  });
}

/**
 * A drift revert's desired bag leaves out a limit the record holds as a secret, so there only the
 * recorded template can show that a replica declares none.
 */
export function revertMayHideLimit(
  context: UpdateContext | undefined,
  region: string,
  indexName?: string
): boolean {
  if (context?.desiredFromAwsReadback !== true) return false;
  const recorded = localReplicaEntry({ ...context.revertTemplateProperties }, region);
  return recorded === undefined || mayDeclareReadLimit(recorded, indexName);
}

const indexReset = (name: string): ReplicaGlobalSecondaryIndex => ({
  IndexName: name,
  OnDemandThroughputOverride: { ...RESET },
});

const asksForNone = (entry: Record<string, unknown>): boolean =>
  ['ReadOnDemandThroughputSettings', 'OnDemandThroughputOverride'].every((key) => {
    const units = asRecord(entry[key])?.['MaxReadRequestUnits'];
    return entry[key] === undefined || coerceCfnInteger(units) === ON_DEMAND_LIMIT_RESET;
  });

/** The indexes whose limit the replica no longer declares, and that still exist. */
export function droppedIndexLimits(
  previous: Record<string, unknown> | undefined,
  desired: Record<string, unknown>,
  exists: (indexName: string) => boolean
): ReplicaGlobalSecondaryIndex[] {
  return [...indexEntriesByName(previous?.['GlobalSecondaryIndexes'])].flatMap(([name, entry]) =>
    declaresReadLimit(entry) &&
    !asksForNone(entry) &&
    !mayDeclareReadLimit(desired, name) &&
    exists(name)
      ? [indexReset(name)]
      : []
  );
}

/** What the deploy Region limits, which a new replica would take over. */
export interface DeployRegionReadLimits {
  readonly table: boolean;
  readonly indexes: ReadonlySet<string>;
}

interface OnDemandIndex {
  IndexName?: string | undefined;
  OnDemandThroughput?: OnDemandThroughput | undefined;
}

export function readLimitsOf(
  table:
    | {
        OnDemandThroughput?: OnDemandThroughput | undefined;
        GlobalSecondaryIndexes?: OnDemandIndex[] | undefined;
      }
    | undefined
): DeployRegionReadLimits {
  const held = (holder: Pick<OnDemandIndex, 'OnDemandThroughput'> | undefined): boolean =>
    !sameLimit(holder?.OnDemandThroughput?.MaxReadRequestUnits, undefined);
  return {
    table: held(table),
    indexes: new Set(
      (table?.GlobalSecondaryIndexes ?? []).flatMap((index) =>
        index.IndexName !== undefined && held(index) ? [index.IndexName] : []
      )
    ),
  };
}

/** The resets a new replica needs for the limits the template declares for the deploy Region only. */
export function undeclaredLimitResets(
  replica: Record<string, unknown>,
  limits: DeployRegionReadLimits
): { table: typeof RESET | undefined; indexes: ReplicaGlobalSecondaryIndex[] } {
  return {
    table: limits.table && !declaresReadLimit(replica) ? { ...RESET } : undefined,
    indexes: [...limits.indexes]
      .filter((name) => !mayDeclareReadLimit(replica, name))
      .map(indexReset),
  };
}
