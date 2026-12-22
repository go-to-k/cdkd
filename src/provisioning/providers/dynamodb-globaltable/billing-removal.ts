import type { TableDescription } from '@aws-sdk/client-dynamodb';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/**
 * An absent `BillingMode` is PROVISIONED to CloudFormation on create and when a declared one is
 * removed; where neither template declares one, an update keeps the live mode. Removing write
 * settings from a PROVISIONED table fails.
 */

export type BillingMode = 'PROVISIONED' | 'PAY_PER_REQUEST';

export const DEFAULT_BILLING_MODE: BillingMode = 'PROVISIONED';

const TABLE_WRITE_KEY = 'WriteProvisionedThroughputSettings';

function asBillingMode(value: unknown): BillingMode | undefined {
  return value === 'PROVISIONED' || value === 'PAY_PER_REQUEST' ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A table with no `BillingModeSummary` is PROVISIONED. */
export function liveBillingModeOf(table: TableDescription | undefined): BillingMode {
  return asBillingMode(table?.BillingModeSummary?.BillingMode) ?? 'PROVISIONED';
}

export function staysProvisioned(
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>> | undefined,
  live?: BillingMode
): boolean {
  const desired = properties['BillingMode'];
  if (desired !== undefined) return desired === 'PROVISIONED';
  const recorded = previousProperties?.['BillingMode'];
  if (recorded !== undefined) return recorded === 'PROVISIONED';
  return live === 'PROVISIONED';
}

/** `observed` is a recorded pre-deploy reading; undefined when it holds no usable mode. */
export function observedBillingMode(
  observed: Readonly<Record<string, unknown>> | undefined
): BillingMode | undefined {
  const mode = observed?.['BillingMode'];
  return isRedactedRecordedValue(mode) ? undefined : asBillingMode(mode);
}

/**
 * The mode of a re-create from a record that holds no usable one, with no reading to restore.
 * With no mode and no write capacity the table can only be an older cdkd's, which made it on
 * demand: a create refuses that template.
 */
export function unobservedReplayBillingMode(
  properties: Readonly<Record<string, unknown>>
): BillingMode {
  return declaresNoWriteSide(properties) ? 'PAY_PER_REQUEST' : DEFAULT_BILLING_MODE;
}

/**
 * `removedByTemplate`: the recorded mode a template no longer declares; undefined for a bag that is
 * not a template.
 */
export function billingModeForAbsentDesired(
  previousProperties: Readonly<Record<string, unknown>>,
  liveBillingMode: BillingMode,
  removedByTemplate: unknown,
  replay:
    | {
        restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
        warn: (message: string) => void;
        logicalId: string;
      }
    | undefined
): BillingMode {
  if (removedByTemplate === 'PAY_PER_REQUEST') return DEFAULT_BILLING_MODE;
  if (replay === undefined || previousProperties['BillingMode'] === undefined) {
    return liveBillingMode;
  }
  const restored = observedBillingMode(replay.restoredObservedProperties);
  if (restored !== undefined) return restored;
  replay.warn(
    `AWS::DynamoDB::GlobalTable ${replay.logicalId}: the restored template declares no ` +
      `BillingMode and cdkd recorded no usable pre-deploy reading of it, so the live billing ` +
      `mode (${liveBillingMode}) the failed deploy left stays. Declare BillingMode to set it.`
  );
  return liveBillingMode;
}

export function declaresNoWriteSide(properties: Readonly<Record<string, unknown>>): boolean {
  const raw = properties[TABLE_WRITE_KEY];
  if (raw == null) return true;
  const block = asRecord(raw);
  return (
    block !== undefined &&
    block['WriteCapacityAutoScalingSettings'] == null &&
    block['WriteCapacityUnits'] == null
  );
}

export function writeSettingsRemovalRefusal(
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>> | undefined,
  live?: BillingMode
): string | undefined {
  if (!declaresNoWriteSide(properties)) return undefined;
  if (
    asRecord(previousProperties?.[TABLE_WRITE_KEY])?.['WriteCapacityAutoScalingSettings'] == null
  ) {
    return undefined;
  }
  if (!staysProvisioned(properties, previousProperties, live)) return undefined;
  // cfn-verdict: ddb-gt-write-settings-removal (dated in scripts/cfn-verdicts.ts, #8006)
  return (
    `${TABLE_WRITE_KEY} cannot be removed from a table that stays PROVISIONED, as ` +
    `CloudFormation refuses it ("You must specify write AutoScale settings for the global ` +
    `table ... when BillingMode is Provisioned"); keep ` +
    `${TABLE_WRITE_KEY}.WriteCapacityAutoScalingSettings, or set BillingMode to PAY_PER_REQUEST`
  );
}

/**
 * Deregistering live write auto-scaling freezes the table at whatever capacity the scaler last
 * set.
 */
export function keepLiveWriteAutoScaling(
  replaying: boolean,
  restoredObservedProperties: Readonly<Record<string, unknown>> | undefined,
  warn: (message: string) => void,
  logicalId: string
): boolean {
  if (replaying) {
    const observed = restoredObservedProperties?.[TABLE_WRITE_KEY];
    const write = isRedactedRecordedValue(observed) ? undefined : asRecord(observed);
    if (
      write !== undefined &&
      write['WriteCapacityAutoScalingSettings'] === undefined &&
      typeof write['WriteCapacityUnits'] === 'number'
    ) {
      return false;
    }
  }
  warn(
    `AWS::DynamoDB::GlobalTable ${logicalId}: the restored or read-back configuration declares ` +
      `no ${TABLE_WRITE_KEY} for a table that stays PROVISIONED, so the live write ` +
      `auto-scaling is left as it is rather than deregistered. Declare ${TABLE_WRITE_KEY} to set it.`
  );
  return true;
}
