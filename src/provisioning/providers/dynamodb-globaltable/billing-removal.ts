import type { TableDescription } from '@aws-sdk/client-dynamodb';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';

/**
 * go-to-k/cdkd#7538: what an `AWS::DynamoDB::GlobalTable` update does with a
 * `BillingMode` or `WriteProvisionedThroughputSettings` the desired bag no
 * longer declares. Real CloudFormation A/B (us-east-1, 2026-12-02):
 *
 * - `BillingMode` removed from a PROVISIONED table: the table stays
 *   PROVISIONED with its capacity. So a desired bag without a mode keeps the
 *   live one instead of reading as the create-path default (`PAY_PER_REQUEST`).
 *   The same removal from an on-demand table was not measured; keeping the
 *   live mode there sends nothing either.
 * - `WriteProvisionedThroughputSettings` removed while the table stays
 *   PROVISIONED: the update fails (`You must specify write AutoScale settings
 *   for the global table and each of its GSIs when BillingMode is
 *   Provisioned`) and nothing changes.
 *
 * A rollback revert (`replayingState`) restores what AWS held after the
 * restored record's own deploy, read from its `observedProperties`
 * (`UpdateContext.restoredObservedProperties`, where `readCurrentState` always
 * emits `BillingMode` and, on a PROVISIONED table, the write side).
 */

export type BillingMode = 'PROVISIONED' | 'PAY_PER_REQUEST';

const TABLE_WRITE_KEY = 'WriteProvisionedThroughputSettings';

function asBillingMode(value: unknown): BillingMode | undefined {
  return value === 'PROVISIONED' || value === 'PAY_PER_REQUEST' ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The mode `DescribeTable` reports, where no `BillingModeSummary` is a
 * PROVISIONED table (go-to-k/cdkd#7462), as `update()` reads it.
 */
export function liveBillingModeOf(table: TableDescription | undefined): BillingMode {
  return asBillingMode(table?.BillingModeSummary?.BillingMode) ?? 'PROVISIONED';
}

/**
 * Whether the table this update leaves is PROVISIONED: the desired bag
 * declares it, or declares no mode and the mode is kept — the recorded one,
 * or, when the record has none either (a table imported or migrated from a
 * template relying on CloudFormation's PROVISIONED default), `live`. Without
 * `live` (a pre-flight before any read) that last case answers false; the
 * caller asks again once it has read the table.
 */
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

/**
 * The mode a desired bag WITHOUT `BillingMode` leaves the table in.
 *
 * - The template path and `drift --revert`: the live mode (CloudFormation
 *   sends nothing for the removal).
 * - A rollback revert of a failed deploy that declared a mode: the restored
 *   record's observed mode, so a flip the failed deploy made is put back;
 *   without a usable reading, the live mode, with a warning.
 */
export function billingModeForAbsentDesired(
  previousProperties: Readonly<Record<string, unknown>>,
  liveBillingMode: BillingMode,
  replay:
    | {
        restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
        warn: (message: string) => void;
        logicalId: string;
      }
    | undefined
): BillingMode {
  // The failed deploy declared no mode either: it sent nothing to put back.
  if (replay === undefined || previousProperties['BillingMode'] === undefined) {
    return liveBillingMode;
  }
  const observed = replay.restoredObservedProperties?.['BillingMode'];
  const restored = isRedactedRecordedValue(observed) ? undefined : asBillingMode(observed);
  if (restored !== undefined) return restored;
  replay.warn(
    `AWS::DynamoDB::GlobalTable ${replay.logicalId}: the restored template declares no ` +
      `BillingMode and cdkd recorded no usable pre-deploy reading of it, so the live billing ` +
      `mode (${liveBillingMode}) the failed deploy left stays. Declare BillingMode to set it.`
  );
  return liveBillingMode;
}

/**
 * Whether a bag declares no write side: no `WriteProvisionedThroughputSettings`,
 * or one with neither auto-scaling nor a literal `WriteCapacityUnits` (a cdkd
 * extension of the schema). A malformed non-object block is not read as one.
 */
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

/**
 * The template-path refusal for a `WriteProvisionedThroughputSettings`
 * removed from an auto-scaled table that stays PROVISIONED, or `undefined`.
 * A block left with no write side ({@link declaresNoWriteSide}) is the same
 * removal.
 */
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
 * On a state-borne update (a rollback revert, `drift --revert`) whose desired
 * bag removes an auto-scaled write side from a table that stays PROVISIONED:
 * whether to leave the live write auto-scaling registered. The template path
 * never gets here ({@link writeSettingsRemovalRefusal}).
 *
 * A rollback revert whose restored record's observed write side was a literal
 * capacity had no auto-scaling before the failed deploy, which added it, so
 * that one is torn down; every other state-borne removal keeps it, with a
 * warning: deregistering would freeze the table at whatever capacity the
 * scaler last set.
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
