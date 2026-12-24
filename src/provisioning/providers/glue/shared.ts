import { noteUnreadKeys, unreadCause } from '../../unread-keys.js';
import type { ReadCurrentStateContext } from '../../../types/resource.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  GlueClient,
  GetTagsCommand,
  TagResourceCommand,
  UntagResourceCommand,
  type EncryptionConfiguration,
  type S3Encryption,
  type CloudWatchEncryption,
  type JobBookmarksEncryption,
} from '@aws-sdk/client-glue';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { getLogger } from '../../../utils/logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import {
  planTagDiff,
  refuseMalformedDesiredTags,
  tagMapAsList,
  tagPlanWarning,
} from '../../tag-list.js';
import { ambientRegion } from '../../../utils/stack-aws-scope.js';
import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';

export const CRAWLER_STOP_MAX_ATTEMPTS = 30;

export const CRAWLER_STOP_POLL_INTERVAL_MS = 2000;

export const TRIGGER_DEACTIVATE_MAX_ATTEMPTS = 30;

export const TRIGGER_DEACTIVATE_POLL_INTERVAL_MS = 1000;

export function sleep(ms: number): Promise<void> {
  return deadlineSleep(ms);
}

const ICEBERG_TABLE_INPUT_KEYS = ['IcebergTableInput', 'CreateIcebergTableInput'] as const;

export function findIcebergTableInputKey(properties: Record<string, unknown>): string | undefined {
  const openTableFormatInput = properties['OpenTableFormatInput'];
  if (
    typeof openTableFormatInput !== 'object' ||
    openTableFormatInput === null ||
    Array.isArray(openTableFormatInput)
  ) {
    return undefined;
  }
  const iceberg = (openTableFormatInput as Record<string, unknown>)['IcebergInput'];
  if (typeof iceberg !== 'object' || iceberg === null || Array.isArray(iceberg)) {
    return undefined;
  }
  return ICEBERG_TABLE_INPUT_KEYS.find((key) => key in iceberg);
}

/**
 * No IcebergTableInput shape deploys: template creates refuse it; state replays only warn, as
 * state cannot be fixed from the template.
 */
export function enforceIcebergTableInputAbsent(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  options: { warn: (message: string) => void; replayingState: boolean }
): void {
  const key = findIcebergTableInputKey(properties);
  if (key === undefined) {
    return;
  }
  if (options.replayingState) {
    options.warn(icebergTableInputRefusalMessage(logicalId, key, 'create-replay'));
    return;
  }
  throw new ProvisioningError(
    icebergTableInputRefusalMessage(logicalId, key, 'create'),
    resourceType,
    logicalId
  );
}

export function icebergTableInputRefusalMessage(
  logicalId: string,
  key: string,
  mode: 'create' | 'create-replay' | 'update'
): string {
  const lead =
    mode === 'create'
      ? `cannot be deployed by AWS in any shape, so cdkd refuses it before calling Glue.`
      : mode === 'create-replay'
        ? `cannot be deployed by AWS in any shape, so cdkd normally refuses it before calling ` +
          `Glue — but this create is REPLAYING a historical cdkd STATE record (a ` +
          `rollback reverse-replacement re-creating the OLD table), not your template, and ` +
          `refusing would leave that table unrestorable with no template-side remedy, only a ` +
          `hand-edit of state.json. cdkd therefore warns and proceeds. The ` +
          `re-created table is DEGRADED exactly as the original was: under the CFn spelling ` +
          `IcebergTableInput the AWS SDK serializer drops the unknown member, so ` +
          `the table comes back without its Iceberg metadata; under the SDK spelling ` +
          `CreateIcebergTableInput the value IS sent and Glue rejects the call, failing this ` +
          `one rollback operation. Either way, fix it forward with ${proseQuoted(cdkdRemedy('cdkd deploy'))} using the ` +
          `working shape below.`
        : `cannot be deployed by AWS in any shape and is IGNORED on update — cdkd does not wire ` +
          `Glue's update-only UpdateOpenTableFormatInput shape, so it forwards nothing here and ` +
          `only warns. A CREATE of this table would be refused outright.`;
  return (
    safeMsg`AWS::Glue::Table ${logicalId}: OpenTableFormatInput.IcebergInput.${key} ` +
    `${lead}\n` +
    `  Measured against AWS: glue:CreateTable — the API cdkd ` +
    `calls — rejects every Iceberg table spec ("Location information cannot be null while ` +
    `creating an iceberg table" without a TableInput.StorageDescriptor, "Table metadata ` +
    `information present at multiple parts of input request" with one), and CloudFormation ` +
    `rolls the same template back with "Table metadata is expected only via TableInput or ` +
    `via IcebergTableInputProperties inside OpenTableFormatInput" — a property name that ` +
    `exists in neither the CFn registry schema (IcebergInput.IcebergTableInput) nor ` +
    `@aws-sdk/client-glue (IcebergInput.CreateIcebergTableInput).\n` +
    `  Working shape — put the table metadata in TableInput and leave IcebergInput carrying ` +
    `only the create-time directive:\n` +
    `    TableInput: { Name, TableType: 'EXTERNAL_TABLE', StorageDescriptor: { Location: ` +
    `'s3://your-bucket/prefix/', Columns: [...] } }\n` +
    `    OpenTableFormatInput: { IcebergInput: { MetadataOperation: 'CREATE' } }   ` +
    `// Version: '2' is also accepted\n` +
    `  Glue then writes the Iceberg metadata itself — the created table comes back with ` +
    `Parameters.table_type = ICEBERG and a populated Parameters.metadata_location.`
  );
}

export function buildEncryptionConfiguration(
  input: Record<string, unknown>
): EncryptionConfiguration {
  const result: EncryptionConfiguration = {};

  // CFn spells it `S3Encryptions` (plural); the SDK field is `S3Encryption`.
  if (Array.isArray(input['S3Encryptions'])) {
    result.S3Encryption = input['S3Encryptions'].map((entry) => {
      const e = entry as Record<string, unknown>;
      const item: S3Encryption = {};
      if (typeof e['S3EncryptionMode'] === 'string') {
        item.S3EncryptionMode = e['S3EncryptionMode'] as S3Encryption['S3EncryptionMode'];
      }
      if (typeof e['KmsKeyArn'] === 'string') {
        item.KmsKeyArn = e['KmsKeyArn'];
      }
      return item;
    });
  }

  if (input['CloudWatchEncryption'] !== undefined) {
    const cw = input['CloudWatchEncryption'] as Record<string, unknown>;
    const item: CloudWatchEncryption = {};
    if (typeof cw['CloudWatchEncryptionMode'] === 'string') {
      item.CloudWatchEncryptionMode = cw[
        'CloudWatchEncryptionMode'
      ] as CloudWatchEncryption['CloudWatchEncryptionMode'];
    }
    if (typeof cw['KmsKeyArn'] === 'string') {
      item.KmsKeyArn = cw['KmsKeyArn'];
    }
    result.CloudWatchEncryption = item;
  }

  if (input['JobBookmarksEncryption'] !== undefined) {
    const jb = input['JobBookmarksEncryption'] as Record<string, unknown>;
    const item: JobBookmarksEncryption = {};
    if (typeof jb['JobBookmarksEncryptionMode'] === 'string') {
      item.JobBookmarksEncryptionMode = jb[
        'JobBookmarksEncryptionMode'
      ] as JobBookmarksEncryption['JobBookmarksEncryptionMode'];
    }
    if (typeof jb['KmsKeyArn'] === 'string') {
      item.KmsKeyArn = jb['KmsKeyArn'];
    }
    result.JobBookmarksEncryption = item;
  }

  return result;
}

export function mapEncryptionConfigurationToCfn(
  cfg: EncryptionConfiguration | undefined
): Record<string, unknown> {
  const c = cfg ?? {};
  return {
    S3Encryptions: (c.S3Encryption ?? []).map((entry) => {
      const out: Record<string, unknown> = {};
      if (entry.S3EncryptionMode !== undefined) out['S3EncryptionMode'] = entry.S3EncryptionMode;
      if (entry.KmsKeyArn !== undefined) out['KmsKeyArn'] = entry.KmsKeyArn;
      return out;
    }),
    CloudWatchEncryption: c.CloudWatchEncryption
      ? cleanCfnObject({
          CloudWatchEncryptionMode: c.CloudWatchEncryption.CloudWatchEncryptionMode,
          KmsKeyArn: c.CloudWatchEncryption.KmsKeyArn,
        })
      : {},
    JobBookmarksEncryption: c.JobBookmarksEncryption
      ? cleanCfnObject({
          JobBookmarksEncryptionMode: c.JobBookmarksEncryption.JobBookmarksEncryptionMode,
          KmsKeyArn: c.JobBookmarksEncryption.KmsKeyArn,
        })
      : {},
  };
}

function cleanCfnObject(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export async function buildGlueResourceArn(
  client: GlueClient,
  stsClient: STSClient,
  resource: 'job' | 'crawler' | 'connection' | 'trigger',
  name: string,
  accountId: string | undefined
): Promise<string> {
  const region = (await client.config.region()) || ambientRegion() || 'us-east-1';
  const account = accountId ?? (await resolveAccountId(stsClient));
  const { partition } = derivePartitionAndUrlSuffix(region);
  return `arn:${partition}:glue:${region}:${account}:${resource}/${name}`;
}

export async function resolveAccountId(stsClient: STSClient): Promise<string> {
  const identity = await stsClient.send(new GetCallerIdentityCommand({}));
  if (!identity.Account) {
    throw new Error('Failed to resolve AWS account id from STS');
  }
  return identity.Account;
}

/** Name neither the resource nor AWS's text: both can carry a secret-derived name. */
export function glueTagsNotRead(
  err: unknown,
  resource: string,
  logger: Pick<ReturnType<typeof getLogger>, 'warn'>,
  context: ReadCurrentStateContext | undefined
): { Tags?: Array<{ Key: string; Value: string }> } {
  logger.warn(
    `A Glue ${resource}: Tags not read (${unreadCause(err, 'glue:GetTags')}), so they are not compared.`
  );
  noteUnreadKeys(context, ['Tags']);
  return {};
}

export async function fetchGlueTags(
  client: GlueClient,
  stsClient: STSClient,
  resource: 'job' | 'crawler' | 'connection' | 'trigger',
  name: string,
  accountId: string | undefined,
  logger: ReturnType<typeof getLogger>,
  context?: ReadCurrentStateContext
): Promise<{ Tags?: Array<{ Key: string; Value: string }> }> {
  try {
    const arn = await buildGlueResourceArn(client, stsClient, resource, name, accountId);
    const resp = await client.send(new GetTagsCommand({ ResourceArn: arn }));
    return { Tags: normalizeAwsTagsToCfn(resp.Tags) };
  } catch (err) {
    return glueTagsNotRead(err, resource, logger, context);
  }
}

/** Must stay in step with the per-member writes in buildDatabaseInput. */
export const TARGET_DATABASE_MEMBERS = ['CatalogId', 'DatabaseName', 'Region'] as const;

export const FEDERATED_DATABASE_MEMBERS = ['ConnectionName', 'Identifier'] as const;

export const isSendableLeaf = (value: unknown): boolean =>
  typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));

export const emptyBlockMessage = (block: string): string =>
  `AWS::Glue::Database DatabaseInput.${block} declares no member cdkd can send ` +
  `(an unresolved intrinsic, an empty block), or mixes sendable members with ` +
  `unreadable ones; sending it would put an empty or NARROWED ${block} on the ` +
  `wire. Where this is only WARNED — a rollback revert, drift --revert, or a ` +
  `state replay — the ` +
  `previously applied block is retained if cdkd can still read one, and ` +
  `otherwise the key is omitted, which UpdateDatabase applies as a removal ` +
  `because it replaces DatabaseInput wholesale`;

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

export function withoutFinalPeriod(text: string): string {
  return text.endsWith('.') ? text.slice(0, -1) : text;
}

/** `detail` must already be masked: AWS quotes the request back. */
export function preUpdateReadFailureMessage(
  kind: 'Table' | 'Database',
  iamAction: string,
  logicalId: string,
  detail: string
): string {
  return (
    `Failed to read the current Glue ${kind} ${logicalId} before update: ${withoutFinalPeriod(detail)}. ` +
    `cdkd reads the live ${kind.toLowerCase()} so AWS-managed Parameters (Apache Iceberg's ` +
    `table_type / metadata_location, a crawler's classification, Lake Formation markers) ` +
    `survive an update that Glue applies as a full replace. Grant ${iamAction} to the ` +
    `deploy identity — proceeding without the read would silently erase them.`
  );
}

export function coerceNumber(value: unknown): unknown {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return value;
}

/** CFn Tags is a map, but drift --revert hands back a {Key,Value} list: accept both. */
const GLUE_TAGS_WHAT =
  'a map of tag keys to scalar values or a list of tags with a non-empty string Key and a scalar Value';

export function desiredGlueTags(
  raw: unknown,
  resourceType: string,
  logicalId: string,
  physicalId?: string
): Record<string, string> | undefined {
  const tags = refuseMalformedDesiredTags(
    tagMapAsList(raw),
    resourceType,
    logicalId,
    physicalId,
    'Tags',
    GLUE_TAGS_WHAT
  );
  return tags.length > 0 ? Object.fromEntries(tags.map((t) => [t.Key, t.Value])) : undefined;
}

export async function applyGlueTagDiff(
  client: GlueClient,
  resourceArn: () => Promise<string>,
  recorded: unknown,
  desired: unknown,
  resourceType: string,
  logicalId: string,
  warn: (message: string) => void,
  unsettled: { forceUpsert: boolean; beforeWrite: () => void } = {
    forceUpsert: false,
    beforeWrite: () => undefined,
  }
): Promise<void> {
  const plan = planTagDiff(tagMapAsList(recorded), tagMapAsList(desired));
  const warning = tagPlanWarning(plan, resourceType, logicalId);
  if (warning !== undefined) warn(warning);
  const toSet = unsettled.forceUpsert ? planTagDiff([], tagMapAsList(desired)).set : plan.set;
  if (toSet.size === 0 && plan.remove.length === 0) return;
  unsettled.beforeWrite();
  const arn = await resourceArn();
  if (toSet.size > 0) {
    await client.send(
      new TagResourceCommand({ ResourceArn: arn, TagsToAdd: Object.fromEntries(toSet) })
    );
  }
  if (plan.remove.length > 0) {
    await client.send(new UntagResourceCommand({ ResourceArn: arn, TagsToRemove: plan.remove }));
  }
}

export function pickDefined(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'object' && !Array.isArray(v)) {
      const inner = pickDefined(v as Record<string, unknown>);
      out[k] = inner;
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * UpdateJob/UpdateTrigger unset omitted members and refuse '' or 0 placeholders. Strip read-back
 * bags only, never a template's.
 */
export function withoutReadbackPlaceholders(
  properties: Record<string, unknown>,
  placeholders: Readonly<Record<string, unknown>>,
  desiredFromAwsReadback: boolean | undefined
): Record<string, unknown> {
  if (desiredFromAwsReadback !== true) return properties;
  let out: Record<string, unknown> | undefined;
  for (const [key, placeholder] of Object.entries(placeholders)) {
    if (!Object.hasOwn(properties, key)) continue;
    if (JSON.stringify(properties[key]) !== JSON.stringify(placeholder)) continue;
    out ??= { ...properties };
    delete out[key];
  }
  return out ?? properties;
}
