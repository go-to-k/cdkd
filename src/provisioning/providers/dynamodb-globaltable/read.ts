import { noteUnreadElement, unreadCause } from '../../unread-keys.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import {
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  type GlobalSecondaryIndexDescription,
  ListTagsOfResourceCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import { WARM_THROUGHPUT_MEMBERS, coerceWarmThroughput } from '../../dynamodb-warm-throughput.js';
import { desiredIndexEntriesByName, reverseMapSecondaryIndex } from '../dynamodb-table/indexes.js';
import { readbackWarmThroughput } from '../dynamodb-table/warm-throughput.js';
import { readbackVectorIndexes } from '../../dynamodb-vector-indexes.js';
import {
  RESOURCE_NOT_FOUND,
  type ResourceNotFound,
  type ResourceIdentityVerdict,
  type ReadCurrentStateContext,
} from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { readUnlessReported } from '../../reported-mode.js';
import { injectiveKey } from '../../../state/record-keys.js';
import {
  declaredReplicaIndexNames,
  declaredReplicaIndexScope,
  readReplicaIndexReadCapacity,
  replicaIndexReportable,
} from './replica-index-capacity.js';
import {
  isTableName,
  projectNamed,
  strictReadScope,
  strictFor,
  replicaStrictness,
  type UnnamedLiveEntry,
} from './projection.js';
import {
  DISASSOCIATION_PROTECTION_KEY,
  localReplicaEntry,
  TABLE_READ_ON_DEMAND_KEY,
  TABLE_READ_PROVISIONED_KEY,
} from './replica-shape.js';
import type { DynamoDBGlobalTableProvider } from '../dynamodb-globaltable-provider.js';
import { writtenReplicaTags } from './read-support.js';
import {
  attachDeclaredReplicaIndexInsights,
  replicaIndexInsightSides,
} from './replica-index-insights.js';
import {
  attachDeclaredReplicationMode,
  attachDeclaredStreamTags,
} from './replica-declared-members.js';
import { attachDeclaredReplicaReadLimits } from './replica-read-limits.js';
import { ON_DEMAND_LIMIT_RESET } from './throughput.js';

/**
 * Equal names must stay 'same' without a read: deleting by that name deletes the record's table.
 * TableId differs per replica region.
 */
export async function isSameResource(
  this: DynamoDBGlobalTableProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (resourceType !== 'AWS::DynamoDB::GlobalTable') return 'unknown';
  if (!isTableName(journaledPhysicalId) || !isTableName(record.physicalId)) return 'unknown';
  if (journaledPhysicalId === record.physicalId) return 'same';
  const clientRegion = await this.dynamoDBClient.config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  const recordTableId = await this.readTableIdIfExists(record.physicalId);
  if (recordTableId === undefined) return 'unknown';
  const journaledTableId = await this.readTableIdIfExists(journaledPhysicalId);
  if (journaledTableId === undefined) return 'different';
  return journaledTableId === recordTableId ? 'same' : 'different';
}

export async function resourceIdentity(
  this: DynamoDBGlobalTableProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::DynamoDB::GlobalTable' || !isTableName(physicalId)) {
    return undefined;
  }
  const clientRegion = await this.dynamoDBClient.config.region();
  if (clientRegion !== context.expectedRegion) return undefined;
  const live = await this.readTableIdIfExists(physicalId);
  return live === undefined ? RESOURCE_NOT_FOUND : live;
}

/** "Could not read" must never read as "gone". */
export async function readTableIdIfExists(
  this: DynamoDBGlobalTableProvider,
  tableName: string
): Promise<string | undefined> {
  let response;
  try {
    response = await this.dynamoDBClient.send(new DescribeTableCommand({ TableName: tableName }));
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return undefined;
    throw error;
  }
  if (response.Table?.TableName !== tableName) {
    throw new Error('DescribeTable answered for another table than the one asked for');
  }
  const tableId = response.Table.TableId;
  if (typeof tableId !== 'string' || tableId === '') {
    throw new Error('DescribeTable returned no TableId');
  }
  return tableId;
}

export async function getAttribute(
  this: DynamoDBGlobalTableProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  // injectiveKey, not a separator: both halves are unchecked, and a collision would serve another
  // table's attribute.
  const cacheKey = injectiveKey(physicalId, attributeName);
  if (this.attributeCache.has(cacheKey)) {
    return this.attributeCache.get(cacheKey);
  }
  try {
    const resp = await this.dynamoDBClient.send(
      new DescribeTableCommand({ TableName: physicalId })
    );
    let value: unknown;
    switch (attributeName) {
      case 'Arn':
        value = resp.Table?.TableArn;
        break;
      case 'StreamArn':
        value = resp.Table?.LatestStreamArn;
        break;
      case 'TableId':
        value = resp.Table?.TableId;
        break;
      default:
        value = undefined;
    }
    this.attributeCache.set(cacheKey, value);
    return value;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return undefined;
    throw err;
  }
}

export async function readUnsettled(
  this: DynamoDBGlobalTableProvider,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  names: ReadonlySet<string>,
  recordedProperties?: Record<string, unknown>,
  desiredProperties?: Record<string, unknown>,
  attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const replicaSides = [desiredProperties?.['Replicas'], recordedProperties?.['Replicas']];
  const live = await declaredReplicaIndexScope.run(declaredReplicaIndexNames(replicaSides), () =>
    replicaIndexInsightSides.run(names.has('Replicas') ? replicaSides : [], () =>
      strictReadScope.run(names, () =>
        this.readCurrentState(physicalId, logicalId, resourceType, recordedProperties)
      )
    )
  );
  if (typeof live !== 'object' || live === null) return live;
  const out: Record<string, unknown> = { ...live };
  if (out['BillingMode'] === 'PAY_PER_REQUEST') delete out['WriteProvisionedThroughputSettings'];
  const unnamed: UnnamedLiveEntry[] = [];
  for (const name of names) {
    if (!Object.hasOwn(out, name)) continue;
    out[name] = projectNamed(
      out[name],
      recordedProperties?.[name],
      desiredProperties?.[name],
      name,
      unnamed,
      attemptedItems
    );
  }
  for (const entry of unnamed.filter((e) => e.ambiguous === true)) {
    this.logger.warn(
      safeMsg`${logicalId} (${resourceType}): ${entry.path} on AWS has entries cdkd cannot key by an identity, so convergence keeps the recorded ${entry.path} rather than risk removing an entry neither the record nor the template declares. Check it with ${proseQuoted(cdkdRemedy('cdkd drift'))}.`
    );
  }
  for (const entry of unnamed.filter((e) => e.ambiguous !== true)) {
    this.logger.warn(
      safeMsg`${logicalId} (${resourceType}): ${entry.path} on AWS holds ${entry.identity} ${entry.value}, which neither the record nor the template declares, so cdkd leaves it in place. If the failed update added it and it should not be there, remove it by hand (for a replica: aws dynamodb update-table --replica-updates Delete; for an index: --global-secondary-index-updates Delete; for a vector index: --vector-index-updates Delete).`
    );
  }
  return out;
}

function replicaServed(status: string | undefined): boolean {
  return status === undefined || status === 'ACTIVE' || status === 'UPDATING';
}

export async function readCurrentState(
  this: DynamoDBGlobalTableProvider,
  physicalId: string,
  logicalId: string,
  _resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const afterOwnWrite = context?.afterOwnWrite === true;
  try {
    const resp = await this.dynamoDBClient.send(
      new DescribeTableCommand({ TableName: physicalId })
    );
    const table = resp.Table;
    if (!table) return undefined;

    const result: Record<string, unknown> = {};

    if (table.TableName !== undefined) result['TableName'] = table.TableName;
    if (table.KeySchema) result['KeySchema'] = table.KeySchema;
    if (table.AttributeDefinitions) {
      result['AttributeDefinitions'] = table.AttributeDefinitions;
    }
    const billingMode = table.BillingModeSummary?.BillingMode;
    // DynamoDB reports no BillingModeSummary for a table created PROVISIONED, so an absent mode
    // means PROVISIONED.
    const provisioned = readUnlessReported(billingMode, 'PAY_PER_REQUEST');
    result['BillingMode'] = billingMode || 'PROVISIONED';

    if (table.LocalSecondaryIndexes && table.LocalSecondaryIndexes.length > 0) {
      result['LocalSecondaryIndexes'] = table.LocalSecondaryIndexes.map((lsi) =>
        reverseMapSecondaryIndex(lsi, undefined, true)
      );
    }

    if (table.StreamSpecification?.StreamEnabled && table.StreamSpecification.StreamViewType) {
      result['StreamSpecification'] = {
        StreamEnabled: true,
        StreamViewType: table.StreamSpecification.StreamViewType,
      };
    }

    if (table.SSEDescription?.Status === 'ENABLED') {
      const sse: Record<string, unknown> = { SSEEnabled: true };
      if (table.SSEDescription.SSEType !== undefined) {
        sse['SSEType'] = table.SSEDescription.SSEType;
      }
      result['SSESpecification'] = sse;
    }

    const currentRegion = (await this.dynamoDBClient.config.region()) ?? '';
    const tableNameForSubs = table.TableName ?? physicalId;
    // DescribeTable's Replicas omits the deploy region (and is absent on single-region tables), so
    // synthesize the local entry.
    const sdkReplicas =
      table.Replicas && table.Replicas.length > 0
        ? currentRegion && !table.Replicas.some((r) => r.RegionName === currentRegion)
          ? [...table.Replicas, { RegionName: currentRegion }]
          : table.Replicas
        : [{ RegionName: currentRegion }];
    const replicas = await Promise.all(
      sdkReplicas.map(async (r) =>
        strictReadScope.run(replicaStrictness(r.ReplicaStatus), async () => {
          const entry: Record<string, unknown> = { Region: r.RegionName };
          if (!r.RegionName) return entry;

          const region = r.RegionName;
          const notRead = (): void => {
            // A replica the baseline lacks is reported as added, whatever else was not read.
            const baseline = context?.driftBaseline;
            if (baseline === undefined || localReplicaEntry(baseline, region) !== undefined)
              noteUnreadElement(context, 'Replicas', 'Region', region);
          };
          const isLocal = r.RegionName === currentRegion;
          const served = replicaServed(r.ReplicaStatus);
          const kmsKey = isLocal
            ? table.SSEDescription?.Status === 'ENABLED'
              ? table.SSEDescription.KMSMasterKeyArn
              : undefined
            : r.KMSMasterKeyId;
          if (kmsKey !== undefined && kmsKey !== '') {
            entry['SSESpecification'] = { KMSMasterKeyId: kmsKey };
          }
          entry['TableClass'] =
            (isLocal ? undefined : r.ReplicaTableClassSummary?.TableClass) ??
            table.TableClassSummary?.TableClass ??
            'STANDARD';
          const declaredReplica = properties
            ? localReplicaEntry(properties, r.RegionName)
            : undefined;
          const client = isLocal ? this.dynamoDBClient : this.getRegionalClient(r.RegionName);
          const regionLabel = r.RegionName;
          const replicaArn = isLocal
            ? table.TableArn
            : table.TableArn
              ? this.replicaArnForRegion(table.TableArn, r.RegionName)
              : undefined;

          const subs = await this.readReplicaSubSpecs(
            client,
            tableNameForSubs,
            regionLabel,
            declaredReplica,
            served,
            notRead
          );
          Object.assign(entry, subs);

          let protection: boolean | undefined;
          let disassociationProtection: boolean | undefined;
          let streamArn: string | undefined;
          let regionalRead: number | undefined;
          let regionalIndexes: GlobalSecondaryIndexDescription[] | undefined;
          if (isLocal) {
            regionalRead = table.ProvisionedThroughput?.ReadCapacityUnits;
            protection = table.DeletionProtectionEnabled;
            disassociationProtection = table.DisassociationProtectionEnabled;
            streamArn = table.LatestStreamArn;
          } else {
            try {
              const regional = await client.send(
                new DescribeTableCommand({ TableName: tableNameForSubs })
              );
              regionalRead = regional.Table?.ProvisionedThroughput?.ReadCapacityUnits;
              regionalIndexes = regional.Table?.GlobalSecondaryIndexes;
              if (!provisioned) {
                attachDeclaredReplicaReadLimits.call(
                  this,
                  entry,
                  regional.Table,
                  properties,
                  context,
                  { served, notRead }
                );
              }
              protection = regional.Table?.DeletionProtectionEnabled;
              disassociationProtection = regional.Table?.DisassociationProtectionEnabled;
              streamArn = regional.Table?.LatestStreamArn;
            } catch (err) {
              if ((served || strictFor('Replicas')) && !(err instanceof ResourceNotFoundException))
                throw err;
              if (err instanceof ResourceNotFoundException) {
                this.logger.debug(
                  safeMsg`Cross-region replica ${regionLabel} returned RNF on DescribeTable; omitting its protection and stream policy`
                );
              } else {
                notRead();
                this.logger.warn(
                  safeMsg`The ${regionLabel} replica of ${tableNameForSubs} was not read (${unreadCause(err, 'dynamodb:DescribeTable')}), so it is not compared.`
                );
              }
            }
          }
          if (typeof protection === 'boolean') entry['DeletionProtectionEnabled'] = protection;
          if (
            typeof disassociationProtection === 'boolean' &&
            declaredReplica?.[DISASSOCIATION_PROTECTION_KEY] !== undefined
          ) {
            entry[DISASSOCIATION_PROTECTION_KEY] = disassociationProtection;
          }
          await this.readReplicaPolicies(
            client,
            tableNameForSubs,
            regionLabel,
            replicaArn,
            streamArn,
            declaredReplica,
            afterOwnWrite,
            entry,
            served,
            context,
            notRead
          );
          attachDeclaredReplicationMode.call(
            this,
            entry,
            table.GlobalTableSettingsReplicationMode,
            properties,
            context
          );
          await attachDeclaredStreamTags.call(this, entry, {
            client,
            tableName: tableNameForSubs,
            logicalId,
            streamArn,
            properties,
            context,
          });

          if (replicaArn) {
            const listTags = async (): Promise<Array<{ Key: string; Value: string }>> =>
              normalizeAwsTagsToCfn(
                (await client.send(new ListTagsOfResourceCommand({ ResourceArn: replicaArn }))).Tags
              );
            const tagsDeclared = writtenReplicaTags(afterOwnWrite, replicaArn, declaredReplica);
            try {
              entry['Tags'] =
                tagsDeclared === undefined
                  ? await listTags()
                  : await this.settleReplicaTags(listTags, tagsDeclared, logicalId);
            } catch (tagErr) {
              if (
                (served || strictFor('Replicas')) &&
                !(tagErr instanceof ResourceNotFoundException)
              )
                throw tagErr;
              if (tagErr instanceof ResourceNotFoundException) {
                if (isLocal) throw tagErr;
                this.logger.debug(
                  `Cross-region replica ${regionLabel} returned RNF on ListTagsOfResource; omitting Tags`
                );
                entry['Tags'] = [];
              } else {
                notRead();
                this.logger.warn(
                  `Could not fetch tags for DynamoDB GlobalTable ${tableNameForSubs} in ${regionLabel}: ${describeAwsFailure(tagErr).detail}`
                );
                entry['Tags'] = [];
              }
            }
          } else {
            entry['Tags'] = [];
          }

          if (provisioned) {
            const replicaAutoScalingClient = isLocal
              ? undefined
              : this.getRegionalAutoScalingClient(regionLabel);
            const readAutoScaling = await this.readAutoScalingSettings(
              tableNameForSubs,
              'dynamodb:table:ReadCapacityUnits',
              replicaAutoScalingClient,
              undefined,
              served,
              notRead
            );
            if (readAutoScaling) {
              entry['ReadProvisionedThroughputSettings'] = {
                ReadCapacityAutoScalingSettings: readAutoScaling,
              };
            } else if (regionalRead !== undefined) {
              entry['ReadProvisionedThroughputSettings'] = { ReadCapacityUnits: regionalRead };
            }
            if (!isLocal) {
              const indexReads = await readReplicaIndexReadCapacity.call(
                this,
                tableNameForSubs,
                r.RegionName,
                regionalIndexes,
                replicaAutoScalingClient,
                served,
                notRead
              );
              if (indexReads) entry['GlobalSecondaryIndexes'] = indexReads;
            }
          }
          return entry;
        })
      )
    );
    result['Replicas'] = replicas;

    const localReplica = replicas.find((r) => r['Region'] === currentRegion);
    if (table.GlobalSecondaryIndexes && table.GlobalSecondaryIndexes.length > 0) {
      const cfnIndexes: Array<Record<string, unknown>> = [];
      const replicaIndexEntries: Array<Record<string, unknown>> = [];
      for (const gsi of table.GlobalSecondaryIndexes) {
        if (!gsi.IndexName) continue;
        const entry: Record<string, unknown> = { IndexName: gsi.IndexName };
        if (gsi.KeySchema) entry['KeySchema'] = gsi.KeySchema;
        if (gsi.Projection) entry['Projection'] = gsi.Projection;
        if (gsi.WarmThroughput) {
          const declaredWarm = desiredIndexEntriesByName(
            properties?.['GlobalSecondaryIndexes']
          ).get(gsi.IndexName)?.['WarmThroughput'];
          const warm = readbackWarmThroughput(gsi.WarmThroughput, undefined, declaredWarm);
          if (warm !== undefined) entry['WarmThroughput'] = warm;
        }

        const replicaEntry: Record<string, unknown> = { IndexName: gsi.IndexName };
        if (provisioned) {
          const writeAutoScaling = await this.readAutoScalingSettings(
            tableNameForSubs,
            'dynamodb:index:WriteCapacityUnits',
            undefined,
            gsi.IndexName
          );
          if (writeAutoScaling) {
            entry['WriteProvisionedThroughputSettings'] = {
              WriteCapacityAutoScalingSettings: writeAutoScaling,
            };
          } else if (gsi.ProvisionedThroughput?.WriteCapacityUnits !== undefined) {
            entry['WriteProvisionedThroughputSettings'] = {
              WriteCapacityUnits: gsi.ProvisionedThroughput.WriteCapacityUnits,
            };
          }
        }
        if (provisioned) {
          const readAutoScaling = await this.readAutoScalingSettings(
            tableNameForSubs,
            'dynamodb:index:ReadCapacityUnits',
            undefined,
            gsi.IndexName
          );
          if (readAutoScaling) {
            replicaEntry['ReadProvisionedThroughputSettings'] = {
              ReadCapacityAutoScalingSettings: readAutoScaling,
            };
          } else if (gsi.ProvisionedThroughput?.ReadCapacityUnits !== undefined) {
            replicaEntry['ReadProvisionedThroughputSettings'] = {
              ReadCapacityUnits: gsi.ProvisionedThroughput.ReadCapacityUnits,
            };
          }
        }
        if (readUnlessReported(billingMode, 'PROVISIONED')) {
          if (
            gsi.OnDemandThroughput?.MaxWriteRequestUnits !== undefined &&
            gsi.OnDemandThroughput.MaxWriteRequestUnits !== ON_DEMAND_LIMIT_RESET
          ) {
            entry['WriteOnDemandThroughputSettings'] = {
              MaxWriteRequestUnits: gsi.OnDemandThroughput.MaxWriteRequestUnits,
            };
          }
          if (
            gsi.OnDemandThroughput?.MaxReadRequestUnits !== undefined &&
            gsi.OnDemandThroughput.MaxReadRequestUnits !== ON_DEMAND_LIMIT_RESET
          ) {
            replicaEntry['ReadOnDemandThroughputSettings'] = {
              MaxReadRequestUnits: gsi.OnDemandThroughput.MaxReadRequestUnits,
            };
          }
        }
        cfnIndexes.push(entry);
        if (
          Object.keys(replicaEntry).length > 1 &&
          replicaIndexReportable(currentRegion, gsi.IndexName)
        )
          replicaIndexEntries.push(replicaEntry);
      }
      result['GlobalSecondaryIndexes'] = cfnIndexes;
      if (localReplica && replicaIndexEntries.length > 0) {
        localReplica['GlobalSecondaryIndexes'] = replicaIndexEntries;
      }
      await attachDeclaredReplicaIndexInsights.call(this, {
        tableName: tableNameForSubs,
        currentRegion,
        replicas,
        indexNames: new Set(cfnIndexes.map((index) => index['IndexName'])),
        properties,
        context,
      });
    }

    // -1 is the reset sentinel; read right after the update that sent it, it means no ceiling.
    if (
      table.OnDemandThroughput?.MaxWriteRequestUnits !== undefined &&
      table.OnDemandThroughput.MaxWriteRequestUnits !== ON_DEMAND_LIMIT_RESET
    ) {
      result['WriteOnDemandThroughputSettings'] = {
        MaxWriteRequestUnits: table.OnDemandThroughput.MaxWriteRequestUnits,
      };
    } else {
      result['WriteOnDemandThroughputSettings'] = {};
    }
    if (
      localReplica &&
      table.OnDemandThroughput?.MaxReadRequestUnits !== undefined &&
      table.OnDemandThroughput.MaxReadRequestUnits !== ON_DEMAND_LIMIT_RESET
    ) {
      localReplica['ReadOnDemandThroughputSettings'] = {
        MaxReadRequestUnits: table.OnDemandThroughput.MaxReadRequestUnits,
      };
    }

    if (provisioned) {
      const autoScaling = await this.readAutoScalingSettings(
        tableNameForSubs,
        'dynamodb:table:WriteCapacityUnits'
      );
      if (autoScaling) {
        result['WriteProvisionedThroughputSettings'] = {
          WriteCapacityAutoScalingSettings: autoScaling,
        };
      } else {
        const writeCapacity = table.ProvisionedThroughput?.WriteCapacityUnits;
        if (writeCapacity !== undefined) {
          result['WriteProvisionedThroughputSettings'] = {
            WriteCapacityUnits: writeCapacity,
          };
        } else {
          result['WriteProvisionedThroughputSettings'] = {};
        }
      }
    } else {
      result['WriteProvisionedThroughputSettings'] = {};
    }

    const liveVectorIndexes = readbackVectorIndexes(table.VectorIndexes);
    if (liveVectorIndexes !== undefined) result['VectorIndexes'] = liveVectorIndexes;
    // AWS reports a warm throughput for EVERY table, so read back only declared members.
    const declaredWarm = coerceWarmThroughput(properties?.['WarmThroughput']).spec;
    if (declaredWarm && table.WarmThroughput) {
      const warm: Record<string, unknown> = {};
      for (const member of WARM_THROUGHPUT_MEMBERS) {
        const value = table.WarmThroughput[member];
        const declared = declaredWarm[member];
        if (declared === undefined || value === undefined) continue;
        // While UPDATING, AWS still reports the old warm value, and it only rises, so keep the
        // higher declared one.
        warm[member] =
          table.WarmThroughput.Status === 'UPDATING' ? Math.max(value, declared) : value;
      }
      if (Object.keys(warm).length > 0) result['WarmThroughput'] = warm;
    }
    if (
      properties?.[TABLE_READ_ON_DEMAND_KEY] !== undefined &&
      table.OnDemandThroughput?.MaxReadRequestUnits !== undefined &&
      table.OnDemandThroughput.MaxReadRequestUnits !== ON_DEMAND_LIMIT_RESET
    ) {
      result[TABLE_READ_ON_DEMAND_KEY] = {
        MaxReadRequestUnits: table.OnDemandThroughput.MaxReadRequestUnits,
      };
    }
    if (
      properties?.[TABLE_READ_PROVISIONED_KEY] !== undefined &&
      provisioned &&
      table.ProvisionedThroughput?.ReadCapacityUnits !== undefined
    ) {
      result[TABLE_READ_PROVISIONED_KEY] = {
        ReadCapacityUnits: table.ProvisionedThroughput.ReadCapacityUnits,
      };
    }

    try {
      const ttlResp = await this.dynamoDBClient.send(
        new DescribeTimeToLiveCommand({ TableName: tableNameForSubs })
      );
      const ttlDesc = ttlResp.TimeToLiveDescription;
      const ttlStatus = ttlDesc?.TimeToLiveStatus;
      if (ttlStatus === 'ENABLED' && ttlDesc?.AttributeName) {
        result['TimeToLiveSpecification'] = {
          AttributeName: ttlDesc.AttributeName,
          Enabled: true,
        };
      } else if (ttlStatus === 'DISABLED') {
        // Disabled TTL is omitted: CFn rejects TimeToLiveSpecification without an
        // AttributeName.
      }
    } catch (ttlErr) {
      if (strictFor('TimeToLiveSpecification') || !(ttlErr instanceof ResourceNotFoundException))
        throw ttlErr;
      this.logger.debug(
        `Could not read TimeToLive for ${tableNameForSubs}: ${describeAwsFailure(ttlErr).detail}`
      );
    }

    return result;
  } catch (err) {
    if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
    throw err;
  }
}
