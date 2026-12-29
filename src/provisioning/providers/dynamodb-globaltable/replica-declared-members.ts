import { type DynamoDBClient, ListTagsOfResourceCommand, type Tag } from '@aws-sdk/client-dynamodb';
import { rethrowIfDeadlineStopped } from '../../../deployment/resource-deadline.js';
import { carriesDynamicReference } from '../../../deployment/intrinsic-resolver/context/log-twins.js';
import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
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
import { noteUnreadKeys, unreadCause } from '../../unread-keys.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { asRecord } from './capacity.js';
import { replicaIndexInsightSides } from './replica-index-insights.js';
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

/** Only where declared: AWS sets the mode of a table with several replicas by itself. */
export function attachDeclaredReplicationMode(
  entry: Bag,
  liveMode: string | undefined,
  properties: Bag | undefined
): void {
  const sides = replicaIndexInsightSides.getStore() ?? [properties?.['Replicas']];
  const declares = sides.some(
    (Replicas) =>
      (localReplicaEntry({ Replicas }, entry['Region'] as string)?.[REPLICATION_MODE_KEY] ??
        undefined) !== undefined
  );
  // DynamoDB reports no mode for a disabled one.
  if (declares) entry[REPLICATION_MODE_KEY] = liveMode ?? 'DISABLED';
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
  const declared = declaredStreamTags(localReplicaEntry(read.properties ?? {}, region));
  if (declared === undefined || streamArn === undefined) return;
  const attach = (tags: unknown): void => {
    entry[STREAM] = { ...asRecord(entry[STREAM]), Tags: tags };
  };
  // The convergence after a failed update keeps the recorded tags, whatever AWS holds.
  if (replicaIndexInsightSides.getStore() !== undefined) {
    attach(declared);
    return;
  }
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
    if (context?.afterOwnWrite === true) {
      attach(declared);
      return;
    }
    const baseline = context?.driftBaseline;
    const recorded =
      baseline === undefined ? declared : streamTagsOf(localReplicaEntry(baseline, region));
    if (recorded !== undefined) attach(structuredClone(recorded));
    noteUnreadKeys(context, [`Replicas (stream Tags, ${region})`]);
    this.logger.warn(
      safeMsg`The stream tags of the ${region} replica of ${tableName} were not read (${unreadCause(err, 'dynamodb:ListTagsOfResource')}), so they are not compared.`
    );
  }
}

/** What `declared` makes of the live tags, a value the record keeps as a secret taken as it is. */
function declaredBesideLive(declared: ReadTag[], live: unknown): ReadTag[] {
  const secret = (text: string): boolean => carriesDynamicReference(text) || holdsMaskLeaf(text);
  const held = (Array.isArray(live) ? live : []) as ReadTag[];
  if (declared.some(({ Key }) => secret(Key))) return structuredClone(held);
  return declared.map(({ Key, Value }) => ({
    Key,
    Value: secret(Value) ? (held.find((tag) => tag.Key === Key)?.Value ?? Value) : Value,
  }));
}

/**
 * A baseline of a cdkd that did not read these members lacks them. It takes the declared value, so a
 * change made outside is still reported.
 */
export function completeDeclaredReplicaMembers(
  baseline: Bag,
  recorded: Readonly<Bag>,
  aws: Readonly<Bag>,
  properties: Bag | undefined
): Bag {
  const replicas = baseline['Replicas'];
  if (properties === undefined || !Array.isArray(replicas)) return baseline;
  let changed = false;
  const completed = replicas.map((replica: unknown) => {
    const region = asRecord(replica)?.['Region'];
    if (typeof region !== 'string') return replica;
    const [declared, before, live] = [properties, recorded, aws].map((bag) =>
      localReplicaEntry(bag, region)
    );
    let next = asRecord(replica)!;
    const mode = declared?.[REPLICATION_MODE_KEY];
    if (
      mode !== undefined &&
      mode !== null &&
      before?.[REPLICATION_MODE_KEY] === undefined &&
      live?.[REPLICATION_MODE_KEY] !== undefined
    ) {
      next = { ...next, [REPLICATION_MODE_KEY]: mode };
    }
    const tags = declaredStreamTags(declared);
    if (
      tags !== undefined &&
      streamTagsOf(before) === undefined &&
      streamTagsOf(live) !== undefined
    ) {
      const Tags = declaredBesideLive(tags, streamTagsOf(live));
      next = { ...next, [STREAM]: { ...asRecord(next[STREAM]), Tags } };
    }
    if (next !== replica) changed = true;
    return next;
  });
  return changed ? { ...baseline, Replicas: completed } : baseline;
}
