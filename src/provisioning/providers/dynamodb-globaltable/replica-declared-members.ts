import { type DynamoDBClient, ListTagsOfResourceCommand, type Tag } from '@aws-sdk/client-dynamodb';
import { rethrowIfDeadlineStopped } from '../../../deployment/resource-deadline.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { readStreamTags } from '../../dynamodb-replica-settings.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import { warnUnsettledMember } from '../../settle-after-own-write.js';
import {
  type ReadTag,
  declaredTagsReadback,
  settleWrittenTags,
  takeTagWrite,
} from '../../tags-own-write-baseline.js';
import { noteSecretKeys, noteUnreadDeclaredMember, unreadCause } from '../../unread-keys.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { asRecord } from './capacity.js';
import { strictFor } from './projection.js';
import { replicaIndexInsightSides } from './replica-index-insights.js';
import { recordHides } from './replica-secret-members.js';
import { localReplicaEntry, REPLICATION_MODE_KEY } from './replica-shape.js';

type Bag = Record<string, unknown>;

const STREAM = 'ReplicaStreamSpecification';
const TYPE = 'AWS::DynamoDB::GlobalTable';

const streamTagsOf = (replica: unknown): unknown => asRecord(asRecord(replica)?.[STREAM])?.['Tags'];

/** The stream tags `replica` declares, as the read spells them. */
function declaredStreamTags(replica: Bag | undefined): ReadTag[] | undefined {
  if (!Array.isArray(streamTagsOf(replica)) || readStreamTags(replica).kind !== 'tags') {
    return undefined;
  }
  return declaredTagsReadback(streamTagsOf(replica));
}

/**
 * The baseline lacks the member and the record keeps its value as a secret, so nothing says what AWS
 * should hold: it is not read, compared, sent or stored until a deploy records it.
 */
function isUnknown(
  this: DynamoDBGlobalTableProvider,
  what: string,
  [declared, region]: readonly [unknown, string],
  recordedIn: (replica: Bag | undefined) => unknown,
  context: ReadCurrentStateContext | undefined
): boolean {
  const baseline = context?.driftBaseline;
  if (baseline === undefined || context?.afterOwnWrite === true || !recordHides(declared)) {
    return false;
  }
  if (recordedIn(localReplicaEntry(baseline, region)) !== undefined) return false;
  noteSecretKeys(context, [`Replicas (${what}, ${region})`]);
  this.logger.warn(
    safeMsg`The ${what} of the ${region} replica is not compared: its drift baseline is of an older cdkd that did not record it, and the state record keeps a secret there. The next deploy that changes the table records it.`
  );
  return true;
}

/** Only where declared: AWS sets the mode of a table with several replicas by itself. */
export function attachDeclaredReplicationMode(
  this: DynamoDBGlobalTableProvider,
  entry: Bag,
  liveMode: string | undefined,
  properties: Bag | undefined,
  context: ReadCurrentStateContext | undefined
): void {
  const region = entry['Region'] as string;
  const declared = (replicaIndexInsightSides.getStore() ?? [properties?.['Replicas']])
    .map((Replicas) => localReplicaEntry({ Replicas }, region)?.[REPLICATION_MODE_KEY])
    .find((mode) => mode !== undefined && mode !== null);
  if (declared === undefined) return;
  const recordedIn = (replica: Bag | undefined): unknown => replica?.[REPLICATION_MODE_KEY];
  if (isUnknown.call(this, 'replication mode', [declared, region], recordedIn, context)) return;
  // DynamoDB reports no mode for a disabled one.
  entry[REPLICATION_MODE_KEY] = liveMode ?? 'DISABLED';
}

/** Asks only where the template declares stream tags: any other table pays no call. */
export async function attachDeclaredStreamTags(
  this: DynamoDBGlobalTableProvider,
  entry: Bag,
  read: {
    client: DynamoDBClient;
    tableName: string;
    logicalId: string;
    streamArn: string | undefined;
    properties: Bag | undefined;
    context: ReadCurrentStateContext | undefined;
  }
): Promise<void> {
  const { client, tableName, streamArn, context } = read;
  const region = entry['Region'] as string;
  const written =
    context?.afterOwnWrite === true && streamArn !== undefined
      ? takeTagWrite(TYPE, streamArn)
      : undefined;
  const sides = replicaIndexInsightSides.getStore();
  const declared = (sides ?? [read.properties?.['Replicas']])
    .map((Replicas) => declaredStreamTags(localReplicaEntry({ Replicas }, region)))
    .find((tags) => tags !== undefined);
  if (declared === undefined) return;
  if (isUnknown.call(this, 'stream tags', [declared, region], streamTagsOf, context)) return;
  if (streamArn === undefined) return;
  const attach = (tags: unknown): void => {
    entry[STREAM] = { ...asRecord(entry[STREAM]), Tags: tags };
  };
  const list = async (): Promise<ReadTag[]> => {
    const tags: Tag[] = [];
    let NextToken: string | undefined;
    do {
      const page = await client.send(
        new ListTagsOfResourceCommand({ ResourceArn: streamArn, NextToken })
      );
      tags.push(...(page.Tags ?? []));
      NextToken = page.NextToken;
    } while (NextToken !== undefined && NextToken !== '');
    return normalizeAwsTagsToCfn(tags);
  };
  try {
    attach(
      written === undefined
        ? await list()
        : await settleWrittenTags(list, list, written, this.tagsBaselineRereadDelaysMs, () =>
            warnUnsettledMember(this.logger, read.logicalId, TYPE, 'Replicas')
          )
    );
  } catch (err) {
    rethrowIfDeadlineStopped(err);
    if (strictFor('Replicas')) throw err;
    if (context?.afterOwnWrite === true) {
      attach(declared);
      return;
    }
    // Left out: `completeDeclaredReplicaMembers` then leaves it out of the baseline too.
    noteUnreadDeclaredMember(context, 'Replicas', `${STREAM}.Tags`, `Region=${region}`);
    this.logger.warn(
      safeMsg`The stream tags of the ${region} replica of ${tableName} were not read (${unreadCause(err, 'dynamodb:ListTagsOfResource')}), so they are not compared.`
    );
  }
}

function withStreamTags(replica: Bag, tags: unknown): Bag {
  const { Tags: _tags, ...rest } = asRecord(replica[STREAM]) ?? {};
  if (tags !== undefined) return { ...replica, [STREAM]: { ...rest, Tags: tags } };
  const { [STREAM]: _stream, ...others } = replica;
  return Object.keys(rest).length > 0 ? { ...others, [STREAM]: rest } : others;
}

/**
 * A baseline of a cdkd that did not read these members lacks them. A plain declared value takes their
 * place, so a change made outside is still reported. Stream tags AWS did not answer leave the baseline.
 */
export function completeDeclaredReplicaMembers(
  baseline: Bag,
  recorded: Readonly<Bag>,
  aws: Readonly<Bag>,
  properties: Bag | undefined
): Bag {
  const replicas = baseline['Replicas'];
  if (properties === undefined || !Array.isArray(replicas)) return baseline;
  const isStreamOn = aws['StreamSpecification'] !== undefined;
  let changed = false;
  const completed = replicas.map((replica: unknown) => {
    const region = asRecord(replica)?.['Region'];
    if (typeof region !== 'string') return replica;
    const [declared, before, live] = [properties, recorded, aws].map((bag) =>
      localReplicaEntry(bag, region)
    );
    if (live === undefined) return replica;
    let next = asRecord(replica)!;
    const mode = declared?.[REPLICATION_MODE_KEY];
    if (
      mode !== undefined &&
      mode !== null &&
      !recordHides(mode) &&
      before?.[REPLICATION_MODE_KEY] === undefined &&
      live[REPLICATION_MODE_KEY] !== undefined
    ) {
      next = { ...next, [REPLICATION_MODE_KEY]: mode };
    }
    const tags = declaredStreamTags(declared);
    if (isStreamOn && streamTagsOf(live) === undefined) {
      if (streamTagsOf(next) !== undefined) next = withStreamTags(next, undefined);
    } else if (tags !== undefined && !recordHides(tags) && streamTagsOf(before) === undefined) {
      next = withStreamTags(next, tags);
    }
    if (next !== replica) changed = true;
    return next;
  });
  return changed ? { ...baseline, Replicas: completed } : baseline;
}
