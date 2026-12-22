import type { DeliveryStreamDescription, MSKSourceConfiguration } from '@aws-sdk/client-firehose';
import { maskDeep, type MaskerFn } from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { isPlainRecord } from './shared.js';

export type Defined<T> = {
  [K in keyof T]-?: T[K] extends undefined ? never : Exclude<T[K], undefined>;
};

export function pickDefinedDeep<T>(input: T | undefined): Partial<Defined<T>> | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object') return input as unknown as Partial<Defined<T>>;
  if (Array.isArray(input)) {
    return input.map((v) => pickDefinedDeep(v)) as unknown as Partial<Defined<T>>;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (v === undefined) continue;
    const cleaned = pickDefinedDeep(v as unknown);
    if (cleaned === undefined) continue;
    if (
      cleaned !== null &&
      typeof cleaned === 'object' &&
      !Array.isArray(cleaned) &&
      Object.keys(cleaned as Record<string, unknown>).length === 0
    ) {
      continue;
    }
    out[k] = cleaned;
  }
  return out as Partial<Defined<T>>;
}

export function mapS3DescriptionToCfn(desc: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (desc['BucketARN'] !== undefined) out['BucketARN'] = desc['BucketARN'];
  if (desc['RoleARN'] !== undefined) out['RoleARN'] = desc['RoleARN'];
  if (desc['Prefix'] !== undefined) out['Prefix'] = desc['Prefix'];
  if (desc['ErrorOutputPrefix'] !== undefined) {
    out['ErrorOutputPrefix'] = desc['ErrorOutputPrefix'];
  }
  if (desc['CompressionFormat'] !== undefined) {
    out['CompressionFormat'] = desc['CompressionFormat'];
  }
  if (desc['BufferingHints']) {
    const hints = pickDefinedDeep(desc['BufferingHints']);
    if (hints && typeof hints === 'object' && Object.keys(hints).length > 0) {
      out['BufferingHints'] = hints;
    }
  }
  // Always emit these sub-blocks, `{}` if unset, so a console-side enable shows as drift.
  out['EncryptionConfiguration'] = pickDefinedDeep(desc['EncryptionConfiguration']) ?? {};
  out['CloudWatchLoggingOptions'] = pickDefinedDeep(desc['CloudWatchLoggingOptions']) ?? {};
  return out;
}

export function mapExtendedS3DescriptionToCfn(
  desc: Record<string, unknown>
): Record<string, unknown> {
  const out = mapS3DescriptionToCfn(desc);
  if (desc['S3BackupMode'] !== undefined) out['S3BackupMode'] = desc['S3BackupMode'];
  out['ProcessingConfiguration'] = pickDefinedDeep(desc['ProcessingConfiguration']) ?? {};
  out['DataFormatConversionConfiguration'] =
    pickDefinedDeep(desc['DataFormatConversionConfiguration']) ?? {};
  out['DynamicPartitioningConfiguration'] =
    pickDefinedDeep(desc['DynamicPartitioningConfiguration']) ?? {};
  if (desc['FileExtension'] !== undefined) out['FileExtension'] = desc['FileExtension'];
  if (desc['CustomTimeZone'] !== undefined) out['CustomTimeZone'] = desc['CustomTimeZone'];
  if (desc['S3BackupDescription']) {
    out['S3BackupConfiguration'] = mapS3DescriptionToCfn(
      desc['S3BackupDescription'] as Record<string, unknown>
    );
  } else {
    out['S3BackupConfiguration'] = {};
  }
  return out;
}

/**
 * AWS reports these fills on a disabled block and cannot delete it, so such a block equals the
 * `{}` placeholder.
 */
const DISABLED_BLOCK_FILLS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  ProcessingConfiguration: { Processors: [] },
  DataFormatConversionConfiguration: {},
  DynamicPartitioningConfiguration: { RetryOptions: { DurationInSeconds: 300 } },
};

export function canonicalizeDisabledExtendedS3Blocks(
  properties: Record<string, unknown>
): Record<string, unknown> {
  const dest = properties['ExtendedS3DestinationConfiguration'];
  if (!isPlainRecord(dest)) return properties;
  let out: Record<string, unknown> | undefined;
  for (const [key, fills] of Object.entries(DISABLED_BLOCK_FILLS)) {
    const block = dest[key];
    if (!isPlainRecord(block) || block['Enabled'] !== false) continue;
    const onlyFills = Object.entries(block).every(
      ([member, value]) =>
        member === 'Enabled' ||
        (Object.hasOwn(fills, member) && JSON.stringify(value) === JSON.stringify(fills[member]))
    );
    if (!onlyFills) continue;
    out ??= { ...dest };
    out[key] = {};
  }
  return out ? { ...properties, ExtendedS3DestinationConfiguration: out } : properties;
}

export const PASS_THROUGH_DESTINATION_KEYS = [
  'ElasticsearchDestinationConfiguration',
  'AmazonopensearchserviceDestinationConfiguration',
  'AmazonOpenSearchServerlessDestinationConfiguration',
  'SplunkDestinationConfiguration',
] as const;

export function mapNonS3DestinationToCfn(desc: Record<string, unknown>): Record<string, unknown> {
  const cleaned = pickDefinedDeep(desc) as Record<string, unknown> | undefined;
  if (!cleaned) return {};
  if (cleaned['VpcConfigurationDescription']) {
    const vpc = { ...(cleaned['VpcConfigurationDescription'] as Record<string, unknown>) };
    delete vpc['VpcId'];
    delete cleaned['VpcConfigurationDescription'];
    if (Object.keys(vpc).length > 0) cleaned['VpcConfiguration'] = vpc;
  }
  return moveS3DescriptionToCfn(cleaned);
}

function moveS3DescriptionToCfn(dest: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(dest, 'S3DestinationDescription')) return dest;
  const { S3DestinationDescription: s3, ...rest } = dest;
  return isPlainRecord(s3) ? { ...rest, S3Configuration: mapS3DescriptionToCfn(s3) } : rest;
}

export function moveLegacyS3DescriptionInBaseline(
  baseline: Record<string, unknown>
): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const key of PASS_THROUGH_DESTINATION_KEYS) {
    const dest = baseline[key];
    if (!isPlainRecord(dest)) continue;
    const moved = moveS3DescriptionToCfn(dest);
    if (moved === dest) continue;
    out ??= { ...baseline };
    out[key] = moved;
  }
  return out ?? baseline;
}

export function mapRedshiftDescriptionToCfn(
  desc: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of [
    'RoleARN',
    'ClusterJDBCURL',
    'CopyCommand',
    'Username',
    'RetryOptions',
    'ProcessingConfiguration',
    'S3BackupMode',
    'CloudWatchLoggingOptions',
    'SecretsManagerConfiguration',
  ]) {
    const v = pickDefinedDeep(desc[k]);
    if (v !== undefined) out[k] = v;
  }
  if (desc['S3DestinationDescription']) {
    out['S3Configuration'] = mapS3DescriptionToCfn(
      desc['S3DestinationDescription'] as Record<string, unknown>
    );
  }
  if (desc['S3BackupDescription']) {
    out['S3BackupConfiguration'] = mapS3DescriptionToCfn(
      desc['S3BackupDescription'] as Record<string, unknown>
    );
  }
  return out;
}

/**
 * CloudFormation reads ReadFromTimestamp as epoch MILLISECONDS and refuses ISO 8601; integer
 * numbers are coerced to string.
 */
export const EPOCH_MILLIS = /^[+-]?\d+$/;

export function epochMillisTimestamp(value: unknown): Date | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== 'string' || !EPOCH_MILLIS.test(value)) return undefined;
  const date = new Date(Number(value));
  return Number.isNaN(date.getTime()) ? undefined : date;
}

// cfn-verdict: firehose-msk-read-from-timestamp (dated in scripts/cfn-verdicts.ts, #8006)
export function mapMskSourceConfiguration(
  config: Record<string, unknown>,
  mask: MaskerFn,
  resourceType: string,
  logicalId: string
): MSKSourceConfiguration {
  const auth = config['AuthenticationConfiguration'] as Record<string, unknown> | undefined;
  const result: MSKSourceConfiguration = {
    MSKClusterARN: config['MSKClusterARN'] as string,
    TopicName: config['TopicName'] as string,
    AuthenticationConfiguration: auth && {
      RoleARN: auth['RoleARN'] as string,
      Connectivity: auth['Connectivity'] as 'PUBLIC' | 'PRIVATE',
    },
  };
  const raw = config['ReadFromTimestamp'];
  if (raw !== undefined) {
    const parsed = epochMillisTimestamp(raw);
    if (parsed === undefined) {
      throw markNonRetryable(
        new ProvisioningError(
          `MSKSourceConfiguration.ReadFromTimestamp of Firehose delivery stream ${logicalId} is ` +
            `not a string of epoch milliseconds: ${JSON.stringify(maskDeep(raw, mask))} — ` +
            `CloudFormation reads it as one and refuses any other spelling, an ISO 8601 date ` +
            `included; write e.g. '1767225600000' for 2026-01-01T00:00:00Z. The delivery ` +
            `stream was not created`,
          resourceType,
          logicalId
        )
      );
    }
    result.ReadFromTimestamp = parsed;
  }
  return result;
}

export function mapMskSourceDescriptionToCfn(
  desc: NonNullable<NonNullable<DeliveryStreamDescription['Source']>['MSKSourceDescription']>,
  recorded: unknown
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (desc.MSKClusterARN !== undefined) out['MSKClusterARN'] = desc.MSKClusterARN;
  if (desc.TopicName !== undefined) out['TopicName'] = desc.TopicName;
  const auth = desc.AuthenticationConfiguration;
  if (auth) {
    out['AuthenticationConfiguration'] = {
      ...(auth.RoleARN !== undefined && { RoleARN: auth.RoleARN }),
      ...(auth.Connectivity !== undefined && { Connectivity: auth.Connectivity }),
    };
  }
  const live = desc.ReadFromTimestamp;
  if (live instanceof Date && !Number.isNaN(live.getTime())) {
    const spelled = isPlainRecord(recorded) ? recorded['ReadFromTimestamp'] : undefined;
    out['ReadFromTimestamp'] =
      epochMillisTimestamp(spelled)?.getTime() === live.getTime()
        ? spelled
        : String(live.getTime());
  }
  return out;
}

export function mapIcebergDescriptionToCfn(desc: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of [
    'DestinationTableConfigurationList',
    'SchemaEvolutionConfiguration',
    'TableCreationConfiguration',
    'BufferingHints',
    'CloudWatchLoggingOptions',
    'ProcessingConfiguration',
    'RetryOptions',
    'RoleARN',
    'AppendOnly',
  ]) {
    const v = pickDefinedDeep(desc[k]);
    if (v !== undefined) out[k] = v;
  }
  if (desc['S3BackupMode'] !== undefined) out['s3BackupMode'] = desc['S3BackupMode'];
  const catalog = desc['CatalogConfiguration'] as Record<string, unknown> | undefined;
  if (catalog) {
    out['CatalogConfiguration'] = {
      ...(catalog['CatalogARN'] !== undefined && { CatalogArn: catalog['CatalogARN'] }),
      ...(catalog['WarehouseLocation'] !== undefined && {
        WarehouseLocation: catalog['WarehouseLocation'],
      }),
    };
  }
  if (desc['S3DestinationDescription']) {
    out['S3Configuration'] = mapS3DescriptionToCfn(
      desc['S3DestinationDescription'] as Record<string, unknown>
    );
  }
  return out;
}

export function mapHttpEndpointDescriptionToCfn(
  desc: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of [
    'BufferingHints',
    'CloudWatchLoggingOptions',
    'RequestConfiguration',
    'ProcessingConfiguration',
    'RoleARN',
    'RetryOptions',
    'SecretsManagerConfiguration',
    'S3BackupMode',
  ]) {
    const v = pickDefinedDeep(desc[k]);
    if (v !== undefined) out[k] = v;
  }
  if (desc['EndpointConfiguration']) {
    const endpoint = pickDefinedDeep(desc['EndpointConfiguration']);
    if (endpoint !== undefined) out['EndpointConfiguration'] = endpoint;
  }
  if (isPlainRecord(desc['S3DestinationDescription'])) {
    out['S3Configuration'] = mapS3DescriptionToCfn(desc['S3DestinationDescription']);
  }
  return out;
}

/**
 * A baseline lacking S3Configuration is legacy: template-declared leaves win so real drift still
 * shows; the rest come from AWS.
 */
export function completeLegacyHttpEndpointBaseline(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> = {}
): Record<string, unknown> {
  const key = 'HttpEndpointDestinationConfiguration';
  const recorded = baseline[key];
  const live = aws[key];
  if (!isPlainRecord(recorded) || !isPlainRecord(live)) return baseline;
  if (Object.hasOwn(recorded, 'S3Configuration') || !Object.hasOwn(live, 'S3Configuration')) {
    return baseline;
  }
  const declared = isPlainRecord(properties[key]) ? properties[key] : {};
  const completed: Record<string, unknown> = {
    ...recorded,
    S3Configuration: overlayDeclared(live['S3Configuration'], declared['S3Configuration']),
  };
  if (!Object.hasOwn(recorded, 'S3BackupMode')) {
    const mode = Object.hasOwn(declared, 'S3BackupMode')
      ? declared['S3BackupMode']
      : live['S3BackupMode'];
    if (mode !== undefined) completed['S3BackupMode'] = mode;
  }
  return { ...baseline, [key]: completed };
}

function overlayDeclared(live: unknown, declared: unknown): unknown {
  if (declared === undefined) return live;
  if (!isPlainRecord(declared) || !isPlainRecord(live)) return declared;
  const out: Record<string, unknown> = { ...live };
  for (const [member, value] of Object.entries(declared)) {
    out[member] = overlayDeclared(live[member], value);
  }
  return out;
}
