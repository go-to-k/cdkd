/**
 * Cloud Control updates drop any write-only property absent from the patch, because read handlers
 * cannot return it.
 */

import {
  everyKeyBut,
  NESTED_MEMBER_MEASURED_APART,
  NESTED_MEMBER_MEASURED_BESIDE,
  NESTED_MEMBER_ROWS,
  rowVoidedByDeclared,
  exceptedSiblings,
  siblingsOf,
  type TravelsWith,
} from './write-only-travel.js';
import {
  isNeverAppliedOnUpdate,
  IMMUTABLE_ON_RESEND_APART,
  IMMUTABLE_ON_RESEND_MEASURED_BESIDE,
  IMMUTABLE_ON_RESEND_ROWS,
} from './write-only-kept-immutable.js';
import { isDeepStrictEqual } from 'node:util';
import {
  describeTypeWithThrottleRetry,
  hasNoRegistrySchema,
  isAwsEmulatorRegistryMiss,
  reportAwsEmulatorRegistryMiss,
} from './describe-type.js';
import { describeTypeRemedy } from './describe-type-remedy.js';
import { parseCreateOnlyPropertyPointers } from './create-only-paths.js';
import {
  UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT,
  WRITE_ONLY_PATHS_SNAPSHOT,
} from './write-only-snapshot.generated.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { getLogger } from '../utils/logger.js';
import { parseJsonNamingNoBody } from '../utils/json-parse-failure.js';
import { displaySafe, safeMsg } from '../utils/display-safe.js';
import { maskCallerIdentity } from './cloud-control/caller-identity.js';
import {
  WRITE_ONLY_KEYS_REFUSED_ON_UPDATE,
  createOnlyByValueKeys,
  isWriteOnlyKeyRefusedOnUpdate,
} from './write-only-refused-on-update.js';

export {
  isWriteOnlyKeyRefusedOnUpdate,
  movedReferencesRefusedOnUpdate,
} from './write-only-refused-on-update.js';

const writeOnlyPropertiesCache = new Map<string, Promise<ReadonlySet<string>>>();

/** Settled successes only: an in-flight lookup that later fails would read as "none". */
const settledWriteOnlyProperties = new Map<string, ReadonlySet<string>>();

const settledUnreadableCreateOnlyPaths = new Map<string, ReadonlyArray<readonly string[]>>();

/** Path segments under `properties`; `*` is an array element. */
const settledWriteOnlyPaths = new Map<string, ReadonlyArray<readonly string[]>>();

export function clearWriteOnlyPropertiesCache(): void {
  writeOnlyPropertiesCache.clear();
  emulatorRegistryMissTypes.clear();
  settledWriteOnlyProperties.clear();
  settledUnreadableCreateOnlyPaths.clear();
  settledWriteOnlyPaths.clear();
}

export class WriteOnlyLookupUnresolvedError extends Error {
  readonly resourceType: string;
  readonly detail: string;

  constructor(resourceType: string, detail: string) {
    super(
      `cdkd could not resolve the write-only properties of ${resourceType}: ` +
        `cloudformation:DescribeType failed (${detail}), and cdkd's committed registry ` +
        `schema snapshot does not carry the type`
    );
    this.name = 'WriteOnlyLookupUnresolvedError';
    this.resourceType = resourceType;
    this.detail = detail;
    // Classes compile ES5-style: `instanceof` needs the prototype restored.
    Object.setPrototypeOf(this, WriteOnlyLookupUnresolvedError.prototype);
  }
}

export function getSnapshotTopLevelWriteOnlyProperties(
  resourceType: string
): ReadonlySet<string> | undefined {
  const paths = WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType);
  return paths === undefined ? undefined : new Set(paths.map((path) => path[0]!));
}

export function getTopLevelWriteOnlyProperties(resourceType: string): Promise<ReadonlySet<string>> {
  if (hasNoRegistrySchema(resourceType)) {
    return Promise.resolve(new Set<string>());
  }
  const cached = writeOnlyPropertiesCache.get(resourceType);
  if (cached) {
    return cached;
  }
  const entry = fetchTopLevelWriteOnlyProperties(resourceType)
    .then((result) => {
      settledWriteOnlyProperties.set(resourceType, result);
      return result;
    })
    .catch((error) => {
      writeOnlyPropertiesCache.delete(resourceType);
      if (isAwsEmulatorRegistryMiss(error)) {
        reportAwsEmulatorRegistryMiss(resourceType, 'updates use a minimal patch');
        return new Set<string>();
      }
      // Mask: a denial quotes the caller's ARN and account, and this message is printed and
      // persisted.
      const message = maskCallerIdentity(displaySafe(describeAwsFailure(error).detail));
      const snapshot = getSnapshotTopLevelWriteOnlyProperties(resourceType);
      if (snapshot === undefined) throw new WriteOnlyLookupUnresolvedError(resourceType, message);
      getLogger()
        .child('WriteOnlyProperties')
        .warn(
          `Failed to resolve write-only properties for ${resourceType} via ` +
            `cloudformation:DescribeType (${message}). Using cdkd's committed registry ` +
            `schema snapshot instead` +
            (snapshot.size > 0 ? ` (${[...snapshot].join(', ')})` : ` (none)`) +
            `. ${describeTypeRemedy(error, 'to read the live schema')}.`
        );
      return snapshot;
    });
  writeOnlyPropertiesCache.set(resourceType, entry);
  return entry;
}

export async function tryGetTopLevelWriteOnlyProperties(
  resourceType: string
): Promise<ReadonlySet<string> | undefined> {
  const live = await tryGetLiveTopLevelWriteOnlyProperties(resourceType);
  if (live !== undefined) return live;
  const snapshot = getSnapshotTopLevelWriteOnlyProperties(resourceType);
  getLogger()
    .child('WriteOnlyProperties')
    .debug(
      safeMsg`DescribeType for ${resourceType} failed; write-only properties ` +
        (snapshot === undefined
          ? 'unknown (the committed snapshot does not carry the type)'
          : 'from the committed registry schema snapshot')
    );
  return snapshot;
}

export async function tryGetLiveTopLevelWriteOnlyProperties(
  resourceType: string
): Promise<ReadonlySet<string> | undefined> {
  if (hasNoRegistrySchema(resourceType)) return new Set<string>();
  const settled = settledWriteOnlyProperties.get(resourceType);
  if (settled) return settled;
  try {
    const result = await fetchTopLevelWriteOnlyProperties(resourceType);
    settledWriteOnlyProperties.set(resourceType, result);
    if (!writeOnlyPropertiesCache.has(resourceType)) {
      writeOnlyPropertiesCache.set(resourceType, Promise.resolve(result));
    }
    return result;
  } catch (error) {
    if (isAwsEmulatorRegistryMiss(error)) emulatorRegistryMissTypes.add(resourceType);
    return undefined;
  }
}

const emulatorRegistryMissTypes = new Set<string>();

export function isWriteOnlyEmulatorRegistryMissType(resourceType: string): boolean {
  return emulatorRegistryMissTypes.has(resourceType);
}

async function fetchTopLevelWriteOnlyProperties(
  resourceType: string
): Promise<ReadonlySet<string>> {
  const logger = getLogger().child('WriteOnlyProperties');
  const response = await describeTypeWithThrottleRetry(resourceType);

  const result = new Set<string>();
  const paths: string[][] = [];
  const unreadableCreateOnlyPaths: string[][] = [];
  // A response without a Schema is a successful, cacheable "none", not a failure.
  if (response.Schema) {
    const parsed = parseRegistrySchema(resourceType, response.Schema) as {
      writeOnlyProperties?: unknown;
      createOnlyProperties?: unknown;
    };
    const writeOnly = parsed.writeOnlyProperties;
    if (Array.isArray(writeOnly)) {
      for (const path of writeOnly) {
        if (typeof path !== 'string') continue;
        const match = /^\/properties\/([^/]+)/.exec(path);
        if (match?.[1]) {
          result.add(unescapeJsonPointerSegment(match[1]));
          paths.push(
            path
              .slice('/properties/'.length)
              .split('/')
              .filter((segment) => segment.length > 0)
              .map(unescapeJsonPointerSegment)
          );
        }
      }
    }
    for (const createOnly of parseCreateOnlyPropertyPointers(parsed.createOnlyProperties)) {
      if (
        paths.some(
          (writeOnly) => pathCovers(writeOnly, createOnly) || pathCovers(createOnly, writeOnly)
        )
      ) {
        unreadableCreateOnlyPaths.push(createOnly);
      }
    }
  }

  settledUnreadableCreateOnlyPaths.set(resourceType, unreadableCreateOnlyPaths);
  settledWriteOnlyPaths.set(resourceType, paths);
  logger.debug(
    `Resolved ${result.size} top-level write-only properties for ${resourceType}` +
      (result.size > 0 ? `: ${[...result].join(', ')}` : '')
  );
  return result;
}

/**
 * Cloud Control refuses a patch that brings a create-only value into the read model, even
 * unchanged, so such keys must not be re-added.
 */
export function getTopLevelKeysHoldingUnreadableCreateOnly(
  resourceType: string,
  properties: Record<string, unknown>
): ReadonlySet<string> {
  const result = new Set<string>();
  const paths =
    settledUnreadableCreateOnlyPaths.get(resourceType) ??
    UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT.get(resourceType) ??
    [];
  for (const path of paths) {
    if (holdsValueAt(properties, path)) result.add(path[0]!);
  }
  return result;
}

/**
 * Keys the handler keeps if omitted but acts on if re-sent, with siblings that re-add them. Change
 * only with handler measurements, else values get lost.
 */
const WRITE_ONLY_KEYS_KEPT_WHEN_OMITTED: ReadonlyMap<
  string,
  ReadonlyMap<string, TravelsWith>
> = new Map<string, ReadonlyMap<string, TravelsWith>>([
  ['AWS::Lambda::Function', new Map([['Code', ['Architectures']]])],
  [
    'AWS::AmazonMQ::Broker',
    new Map([
      ['Users', []],
      ['Configuration', []],
      ['EngineVersion', []],
      [
        'LdapServerMetadata',
        everyKeyBut(
          'Tags',
          'MaintenanceWindowStartTime',
          'SecurityGroups',
          'Configuration',
          'Logs',
          'EngineVersion',
          'HostInstanceType'
        ),
      ],
    ]),
  ],
  ['AWS::AppFabric::AppAuthorization', new Map([['Credential', []]])],
  [
    'AWS::Batch::ComputeEnvironment',
    new Map<string, TravelsWith>([
      ['ReplaceComputeEnvironment', ['ComputeResources']],
      ['UpdatePolicy', ['ComputeResources']],
      ['ComputeResources', everyKeyBut('State')],
    ]),
  ],
  [
    'AWS::BedrockAgentCore::ApiKeyCredentialProvider',
    new Map([['ApiKey', ['ApiKeySecretConfig', 'ApiKeySecretSource']]]),
  ],
  ['AWS::BedrockAgentCore::OAuth2CredentialProvider', new Map([['Oauth2ProviderConfigInput', []]])],
  ['AWS::Bedrock::Flow', new Map([['DefinitionString', ['DefinitionSubstitutions']]])],
  ['AWS::CloudFront::KeyValueStore', new Map([['ImportSource', []]])],
  ['AWS::Connect::User', new Map([['Password', []]])],
  [
    'AWS::DMS::Endpoint',
    new Map<string, TravelsWith>([
      ['Password', []],
      ...[
        'DocDbSettings',
        'GcpMySQLSettings',
        'KafkaSettings',
        'MicrosoftSqlServerSettings',
        'MongoDbSettings',
        'OracleSettings',
        'RedisSettings',
        'RedshiftSettings',
        'S3Settings',
      ].map((key): [string, TravelsWith] => [key, everyKeyBut('Tags')]),
    ]),
  ],
  [
    'AWS::DataSync::LocationAzureBlob',
    new Map([
      [
        'AzureBlobSasConfiguration',
        ['AzureBlobAuthenticationType', 'CmkSecretConfig', 'CustomSecretConfig'],
      ],
    ]),
  ],
  ['AWS::DocDBElastic::Cluster', new Map([['AdminUserPassword', []]])],
  ['AWS::EC2::VPNConnection', new Map([['VpnTunnelOptionsSpecifications', []]])],
  [
    'AWS::ElastiCache::ReplicationGroup',
    new Map([
      ['AuthToken', []],
      ['NumNodeGroups', []],
      ['NodeGroupConfiguration', []],
    ]),
  ],
  [
    'AWS::ElastiCache::User',
    new Map([['Passwords', ['AuthenticationMode', 'NoPasswordRequired']]]),
  ],
  [
    'AWS::ElasticBeanstalk::Environment',
    new Map([['OptionSettings', ['TemplateName', 'PlatformArn']]]),
  ],
  ['AWS::FSx::StorageVirtualMachine', new Map([['SvmAdminPassword', []]])],
  [
    'AWS::KinesisAnalyticsV2::Application',
    new Map([
      [
        'ApplicationConfiguration',
        ['RunConfiguration', 'RuntimeEnvironment', 'ServiceExecutionRole'],
      ],
      [
        'RunConfiguration',
        ['ApplicationConfiguration', 'RuntimeEnvironment', 'ServiceExecutionRole'],
      ],
    ]),
  ],
  [
    'AWS::MemoryDB::User',
    new Map([
      ['AuthenticationMode', ['AccessString']],
      ['AccessString', []],
    ]),
  ],
  ['AWS::Redshift::Cluster', new Map([['MasterUserPassword', ['ManageMasterPassword']]])],
  [
    'AWS::RedshiftServerless::Namespace',
    new Map([['AdminUserPassword', ['AdminUsername', 'ManageAdminPassword']]]),
  ],
  ['AWS::Route53Resolver::FirewallDomainList', new Map([['Domains', ['DomainFileUrl']]])],
  ['AWS::StepFunctions::StateMachineAlias', new Map([['DeploymentPreference', []]])],
  ['AWS::Synthetics::Canary', new Map([['Code', ['RuntimeVersion']]])],
  ...NESTED_MEMBER_ROWS,
  ...IMMUTABLE_ON_RESEND_ROWS,
]);

/**
 * Non-row write-only keys measured re-sent beside a row's omitted keys; any other declared non-row
 * one means omit nothing. Add only when measured.
 */
const WRITE_ONLY_KEYS_MEASURED_BESIDE_OMITTED: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::Lambda::Function', new Set(['PublishToLatestPublished'])],
  ['AWS::DMS::Endpoint', new Set(['ExtraConnectionAttributes'])],
  ['AWS::Synthetics::Canary', new Set(['RunConfig', 'StartCanaryAfterCreation'])],
  [
    'AWS::ElastiCache::ReplicationGroup',
    new Set([
      'CacheParameterGroupName',
      'EngineVersion',
      'NotificationTopicArn',
      'PreferredMaintenanceWindow',
      'SecurityGroupIds',
    ]),
  ],
  ['AWS::ElastiCache::User', new Set(['AccessString'])],
  ...NESTED_MEMBER_MEASURED_BESIDE,
  ...IMMUTABLE_ON_RESEND_MEASURED_BESIDE,
  [
    'AWS::RedshiftServerless::Namespace',
    new Set(['FinalSnapshotName', 'FinalSnapshotRetentionPeriod']),
  ],
]);

/** Row keys measured omitted while another row key changes; unlisted ones are re-added then. */
const ROW_KEYS_MEASURED_APART: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::MemoryDB::User', new Set(['AccessString'])],
  ...NESTED_MEMBER_MEASURED_APART,
  ...IMMUTABLE_ON_RESEND_APART,
]);

export function unmeasuredWriteOnlyKeysBesideOmitted(
  resourceType: string,
  properties: Record<string, unknown>,
  writeOnly: ReadonlySet<string>
): string[] {
  const row = WRITE_ONLY_KEYS_KEPT_WHEN_OMITTED.get(resourceType);
  if (row === undefined) return [];
  const measured = WRITE_ONLY_KEYS_MEASURED_BESIDE_OMITTED.get(resourceType);
  const heldCreateOnly = getTopLevelKeysHoldingUnreadableCreateOnly(resourceType, properties);
  return [...writeOnly].filter(
    (key) =>
      properties[key] !== undefined &&
      !row.has(key) &&
      measured?.has(key) !== true &&
      !heldCreateOnly.has(key)
  );
}

export function writeOnlyKeysKeptWhenOmittedTable(): ReadonlyMap<
  string,
  {
    readonly row: ReadonlySet<string>;
    readonly travelsWithEveryKey: ReadonlySet<string>;
    readonly everyKeyExcept: ReadonlyMap<string, ReadonlySet<string>>;
    readonly needs: ReadonlyMap<string, readonly string[]>;
    readonly measuredBeside: ReadonlySet<string>;
    readonly measuredApart: ReadonlySet<string>;
  }
> {
  return new Map(
    [...WRITE_ONLY_KEYS_KEPT_WHEN_OMITTED].map(([type, row]) => [
      type,
      {
        row: new Set(row.keys()),
        travelsWithEveryKey: new Set(
          [...row].filter(([, travelsWith]) => !Array.isArray(travelsWith)).map(([key]) => key)
        ),
        everyKeyExcept: new Map(
          [...row].flatMap(([key, t]) =>
            Array.isArray(t) ? [] : [[key, new Set(exceptedSiblings(t))]]
          )
        ),
        needs: new Map(
          [...row].flatMap(([key, t]) => (Array.isArray(t) ? [[key, t as string[]]] : []))
        ),
        measuredBeside: WRITE_ONLY_KEYS_MEASURED_BESIDE_OMITTED.get(type) ?? new Set<string>(),
        measuredApart: ROW_KEYS_MEASURED_APART.get(type) ?? new Set<string>(),
      },
    ])
  );
}

/** Fargate Batch compute environments refuse these keys even beside a `ComputeResources` change. */
const KEPT_WHATEVER_SIBLING_CHANGED: ReadonlyMap<
  string,
  (properties: Record<string, unknown>) => boolean
> = new Map([['AWS::Batch::ComputeEnvironment', isFargateComputeEnvironment]]);

function isFargateComputeEnvironment(properties: Record<string, unknown>): boolean {
  const resources = properties['ComputeResources'];
  if (typeof resources !== 'object' || resources === null) return false;
  const type = (resources as Record<string, unknown>)['Type'];
  return type === 'FARGATE' || type === 'FARGATE_SPOT';
}

export function refusedOnUpdateKeysNotKeptWhenOmitted(): string[] {
  return [...WRITE_ONLY_KEYS_REFUSED_ON_UPDATE].flatMap(([type, keys]) =>
    [...keys]
      .filter((key) => WRITE_ONLY_KEYS_KEPT_WHEN_OMITTED.get(type)?.has(key) !== true)
      .map((key) => `${type}:${key}`)
  );
}

export function getWriteOnlyKeysKeptWhenOmitted(
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  writeOnly: ReadonlySet<string> = new Set()
): ReadonlySet<string> {
  return keptWhenOmitted(
    resourceType,
    properties,
    previousProperties,
    (k) => !isDeepStrictEqual(properties[k], previousProperties[k]),
    writeOnly
  );
}

/**
 * Revert updates from the readback, which lacks write-only keys, so they are dropped here; only
 * `changedKeys` count as changed.
 */
export function getWriteOnlyKeysKeptWhenOmittedOnRevert(
  resourceType: string,
  declared: Record<string, unknown>,
  awsProperties: Record<string, unknown>,
  changedKeys: ReadonlySet<string>,
  writeOnly: ReadonlySet<string>
): ReadonlySet<string> {
  const kept = keptWhenOmitted(
    resourceType,
    declared,
    awsProperties,
    (k) => changedKeys.has(k),
    writeOnly
  );
  return new Set([...kept].filter((key) => !changedKeys.has(key)));
}

function keptWhenOmitted(
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  siblingChanged: (key: string) => boolean,
  writeOnly: ReadonlySet<string>
): ReadonlySet<string> {
  const row = WRITE_ONLY_KEYS_KEPT_WHEN_OMITTED.get(resourceType);
  if (row === undefined) return new Set();
  if (rowVoidedByDeclared(resourceType, properties, previousProperties)) return new Set();
  const result = keptByTravelRules(
    resourceType,
    row,
    properties,
    previousProperties,
    siblingChanged,
    writeOnly
  );
  const keptWhateverChanged = KEPT_WHATEVER_SIBLING_CHANGED.get(resourceType);
  if (keptWhateverChanged?.(properties) && keptWhateverChanged(previousProperties)) {
    for (const [key, travelsWith] of row) if (Array.isArray(travelsWith)) result.add(key);
  }
  for (const key of createOnlyByValueKeys(resourceType, properties)) {
    if (!siblingChanged(key)) result.add(key);
  }
  return result;
}

function keptByTravelRules(
  resourceType: string,
  row: ReadonlyMap<string, TravelsWith>,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  siblingChanged: (key: string) => boolean,
  writeOnly: ReadonlySet<string>
): Set<string> {
  if (unmeasuredWriteOnlyKeysBesideOmitted(resourceType, properties, writeOnly).length > 0) {
    return new Set([...row.keys()].filter((key) => isNeverAppliedOnUpdate(resourceType, key)));
  }
  const measuredApart = ROW_KEYS_MEASURED_APART.get(resourceType);
  const otherRowKeyChanged = (key: string): boolean =>
    measuredApart?.has(key) !== true &&
    [...row.keys()].some((other) => other !== key && siblingChanged(other));
  const result = new Set<string>();
  for (const [key, travelsWith] of row) {
    const siblings = siblingsOf(travelsWith, key, [properties, previousProperties]);
    if (!siblings.some(siblingChanged) && !otherRowKeyChanged(key)) {
      result.add(key);
    }
  }
  // Loop to a fixed point: a re-added key can re-add one that travels with it.
  const held = getTopLevelKeysHoldingUnreadableCreateOnly(resourceType, properties);
  let dropped = true;
  while (dropped) {
    dropped = false;
    for (const key of result) {
      const travelsWith = row.get(key)!;
      const siblings = Array.isArray(travelsWith)
        ? [...travelsWith, ...[...row].filter(([, t]) => !Array.isArray(t)).map(([k]) => k)]
        : siblingsOf(travelsWith, key, [properties]);
      const reAddedSibling = siblings.some(
        (k) => writeOnly.has(k) && properties[k] !== undefined && !result.has(k) && !held.has(k)
      );
      if (reAddedSibling) {
        result.delete(key);
        dropped = true;
      }
    }
  }
  return result;
}

/** Refused-on-update keys are never sent, so no write could attest the version AWS holds. */
export function writeOnlyKeysKeptWhenOmittedCandidates(
  resourceType: string,
  properties: Readonly<Record<string, unknown>>
): ReadonlySet<string> {
  const createOnly = createOnlyByValueKeys(resourceType, properties);
  return new Set(
    [...(WRITE_ONLY_KEYS_KEPT_WHEN_OMITTED.get(resourceType)?.keys() ?? [])].filter(
      (key) => !isWriteOnlyKeyRefusedOnUpdate(resourceType, key) && !createOnly.includes(key)
    )
  );
}

export function getSettledWriteOnlyPropertyPaths(
  resourceType: string
): ReadonlyArray<readonly string[]> {
  return (
    settledWriteOnlyPaths.get(resourceType) ?? WRITE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []
  );
}

export function holdsValueAt(node: unknown, path: readonly string[]): boolean {
  if (path.length === 0) return node !== undefined && node !== null;
  const [segment, ...rest] = path;
  if (segment === '*') {
    return Array.isArray(node) && node.some((element) => holdsValueAt(element, rest));
  }
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return false;
  if (!Object.prototype.hasOwnProperty.call(node, segment!)) return false;
  return holdsValueAt((node as Record<string, unknown>)[segment!], rest);
}

function pathCovers(prefix: readonly string[], path: readonly string[]): boolean {
  return prefix.length <= path.length && prefix.every((segment, index) => segment === path[index]);
}

function unescapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function parseRegistrySchema(resourceType: string, schema: string): unknown {
  return parseJsonNamingNoBody(schema, 'the DescribeType schema', (line) =>
    getLogger()
      .child('WriteOnlyProperties')
      .debug(safeMsg`${resourceType}: ${line}`)
  );
}
