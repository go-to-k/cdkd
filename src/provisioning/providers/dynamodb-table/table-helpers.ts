import { isDeepStrictEqual } from 'node:util';
import type { CreateTableCommandInput, SSEDescription } from '@aws-sdk/client-dynamodb';
import {
  coerceCfnBoolean,
  coerceCfnInteger,
  configBooleanRefusal,
  configIntegerRefusal,
} from '../../config-shape.js';
import { INDEX_SETTLE_POLL_INTERVAL_MS } from '../../dynamodb-index-busy-delete.js';
import { TABLE_GONE_WAIT_ATTEMPTS } from '../dynamodb-globaltable-provider.js';
import { DYNAMODB_DELETE_POLL_COST_MS } from '../dynamodb-delete-budget.js';
import { maskDeep } from '../../masked-retry-logger.js';
import type { SecretMasker } from '../../../types/resource.js';

export function isTableName(id: string): boolean {
  return /^[A-Za-z0-9_.-]{3,255}$/.test(id);
}

/**
 * The SDK silently ignores CFn's SSEEnabled (it wants Enabled), leaving the table on default
 * encryption.
 */
export function mapSSESpecification(
  raw: unknown
): CreateTableCommandInput['SSESpecification'] | undefined {
  if (raw === null || typeof raw !== 'object') {
    return undefined;
  }
  const cfn = raw as { SSEEnabled?: unknown; SSEType?: unknown; KMSMasterKeyId?: unknown };
  const out: NonNullable<CreateTableCommandInput['SSESpecification']> = {};
  if (cfn.SSEEnabled !== undefined) {
    out.Enabled = coerceCfnBoolean(cfn.SSEEnabled) === true;
  }
  if (typeof cfn.SSEType === 'string') {
    out.SSEType = cfn.SSEType as NonNullable<
      CreateTableCommandInput['SSESpecification']
    >['SSEType'];
  }
  if (typeof cfn.KMSMasterKeyId === 'string') {
    out.KMSMasterKeyId = cfn.KMSMasterKeyId;
  }
  return out;
}

// cfn-verdict: ddb-table-sse-specification-shape (dated in scripts/cfn-verdicts.ts, #8006)
export function sseSpecificationRefusal(value: unknown, logicalId: string): string | undefined {
  const path = `AWS::DynamoDB::Table ${logicalId} SSESpecification`;
  if (value === null) return `${path} must be an object (got null)`;
  return configBooleanRefusal(value, 'SSEEnabled', path);
}

/** For comparison only: an omitted SSEType beside an enabled key means KMS. */
function sseAsCompared(
  sse: NonNullable<CreateTableCommandInput['SSESpecification']>
): NonNullable<CreateTableCommandInput['SSESpecification']> {
  return sse.Enabled === true && sse.KMSMasterKeyId !== undefined && sse.SSEType === undefined
    ? { ...sse, SSEType: 'KMS' }
    : sse;
}

/**
 * Caller must refuse a non-boolean SSEEnabled first: it would read as false and reset the table's
 * key.
 */
export function sseSpecificationToSend(
  desired: unknown,
  previous: unknown,
  liveSse: SSEDescription | undefined,
  described: boolean
): CreateTableCommandInput['SSESpecification'] | undefined {
  const status = liveSse?.Status;
  const liveOn = status === 'ENABLED' || status === 'ENABLING' || status === 'UPDATING';
  const liveOff =
    described && (liveSse === undefined || status === 'DISABLED' || status === 'DISABLING');
  if (desired !== undefined) {
    const mapped = mapSSESpecification(desired);
    if (mapped === undefined || Object.keys(mapped).length === 0) return undefined;
    if (mapped.Enabled === false && liveOff) return undefined;
    const previousMapped = mapSSESpecification(previous);
    if (
      previousMapped !== undefined &&
      isDeepStrictEqual(sseAsCompared(mapped), sseAsCompared(previousMapped))
    ) {
      return undefined;
    }
    const liveKeyArn = liveSse?.KMSMasterKeyArn;
    if (
      mapped.Enabled === true &&
      status === 'ENABLED' &&
      mapped.KMSMasterKeyId !== undefined &&
      liveKeyArn?.includes(':key/') === true &&
      (mapped.KMSMasterKeyId === liveKeyArn ||
        mapped.KMSMasterKeyId === liveKeyArn.slice(liveKeyArn.lastIndexOf(':key/') + 5)) &&
      (mapped.SSEType === undefined || mapped.SSEType === liveSse?.SSEType)
    ) {
      return undefined;
    }
    return mapped;
  }
  if (liveOff) return undefined;
  const previousOn =
    previous !== null && typeof previous === 'object'
      ? coerceCfnBoolean((previous as Record<string, unknown>)['SSEEnabled']) === true
      : false;
  return liveOn || previousOn ? { Enabled: false } : undefined;
}

/**
 * No default capacity: an invented value is never corrected later and lands in state as if
 * declared.
 * cfn-verdict: ddb-table-integer-grammar-helpers (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function readCapacityNumber(block: unknown, member: string): number | undefined {
  if (!isPlainCapacityBlock(block)) return undefined;
  return coerceCfnInteger(block[member]);
}

export function pointInTimeRecoveryRefusal(spec: unknown): string | undefined {
  return configIntegerRefusal(
    spec,
    'RecoveryPeriodInDays',
    'AWS::DynamoDB::Table PointInTimeRecoverySpecification',
    1,
    35
  );
}

export function isPlainCapacityBlock(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Must match the BillingMode flip's per-index test: both members usable. */
export function hasUsableDeclaredCapacity(entry: Record<string, unknown> | undefined): boolean {
  const declared = entry?.['ProvisionedThroughput'];
  return (
    readCapacityNumber(declared, 'ReadCapacityUnits') !== undefined &&
    readCapacityNumber(declared, 'WriteCapacityUnits') !== undefined
  );
}

export const TABLE_ACTIVE_WAIT_ATTEMPTS = 60;

/** A BillingMode flip can take over 60s to settle. */
export const BILLING_FLIP_ACTIVE_WAIT_ATTEMPTS = 600;

/** A precision update keeps a Kinesis destination UPDATING for several minutes. */
export const KINESIS_DESTINATION_SETTLE_POLLS = 300;

export const KINESIS_DESTINATION_PRE_UPDATE_POLLS = 150;

export const KINESIS_DESTINATION_SETTLE_POLL_MS = 2000;

/** A read right after the precision update can lag, still showing ACTIVE at the old precision. */
export const KINESIS_PRECISION_STALE_READ_GRACE_POLLS = 5;

/** A destination can still read ACTIVE just after DisableKinesisStreamingDestination. */
export const KINESIS_DISABLE_SETTLE_POLLS = 120;

export const KINESIS_DISABLE_SETTLE_POLL_MS = 500;

export const KINESIS_DISABLE_PENDING_STATUSES: ReadonlySet<string> = new Set([
  'ACTIVE',
  'ENABLING',
  'UPDATING',
  'DISABLING',
]);

export const deleteTableRetryDelays: { sleep?: (ms: number) => Promise<void> } = {};

/** Mask leaves before JSON.stringify: escaped or very short secrets slip past a message-level mask. */
export function maskLeafValue(value: unknown, maskSecrets: SecretMasker): unknown {
  return maskDeep(value, maskSecrets);
}

export const tableNameReleaseWait = {
  maxPolls: TABLE_GONE_WAIT_ATTEMPTS,
  intervalMs: INDEX_SETTLE_POLL_INTERVAL_MS,
};

export const tableDeleteGoneWait = {
  maxWaitMs: TABLE_GONE_WAIT_ATTEMPTS * DYNAMODB_DELETE_POLL_COST_MS,
  pollIntervalMs: INDEX_SETTLE_POLL_INTERVAL_MS,
};
