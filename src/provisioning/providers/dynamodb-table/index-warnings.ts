import type {
  GlobalSecondaryIndex,
  OnDemandThroughput,
  WarmThroughput,
  ProvisionedThroughput,
  GlobalSecondaryIndexDescription,
} from '@aws-sdk/client-dynamodb';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { isWarmThroughputDecrease } from '../../dynamodb-warm-throughput.js';
import { maskDeep } from '../../masked-retry-logger.js';
import type { SecretMasker } from '../../../types/resource.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import { isZeroCapacityPlaceholder, narrowOnDemandCeilings } from './capacity.js';
import { maskLeafValue } from './table-helpers.js';
import {
  type WarmThroughputUnits,
  isRefusedWarmThroughput,
  warmThroughputAlreadyMatches,
} from './warm-throughput.js';

/**
 * Drop a rejected member, never the block; return the input by identity when nothing needs
 * rewriting.
 * cfn-verdict: ddb-table-throughput-non-integer (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function coerceOnDemandCeilingsForSend(
  this: DynamoDBTableProvider,
  scope: string,
  declared: unknown,
  // maskSecrets has no default on purpose: a defaulted identity would let a resolved secret reach
  // the log.
  maskSecrets: SecretMasker
): OnDemandThroughput {
  const { block, dropped } = narrowOnDemandCeilings(declared);
  for (const { member, raw } of dropped) {
    this.warnUnusableOnDemandCeiling(scope, member, raw, maskSecrets);
  }
  return block as OnDemandThroughput;
}

/**
 * CreateTable silently accepts an empty OnDemandThroughput and sets no ceiling; an update omitting
 * a member keeps the live maximum (-1 removes it).
 */
export function warnUnusableOnDemandCeiling(
  this: DynamoDBTableProvider,
  scope: string,
  member: string,
  raw: unknown,
  maskSecrets: SecretMasker
): void {
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  warn(
    `${scope}: OnDemandThroughput.${member} ${JSON.stringify(
      maskLeafValue(raw, maskSecrets)
    )} is not an Integer CloudFormation accepts ` +
      `(an optional sign and decimal digits only — no surrounding whitespace, hex, exponent ` +
      `or decimal point), so it was NOT sent and NO ceiling was substituted for it. ` +
      `Both OnDemandThroughput members are OPTIONAL to DynamoDB, so — unlike a ` +
      `ProvisionedThroughput member — AWS does not necessarily reject the request, and what ` +
      `happens next depends on the path: a CREATE gets no maximum for this half; an UPDATE ` +
      `KEEPS whatever maximum the table already carries, since only an explicit -1 removes ` +
      `one; and if NEITHER member was usable the block is sent EMPTY, which AWS ACCEPTS ` +
      `and stores as no maximum at all, so the deploy ` +
      `SUCCEEDS with no ceiling applied. cdkd's state keeps the value the template ` +
      `declared and \`cdkd drift\` reports the difference until the template is corrected; ` +
      `CloudFormation is expected to refuse the same template at properties validation. ` +
      `Check for an unresolved intrinsic, or spell the value as a decimal integer ` +
      `(\`-1\` removes an existing maximum).`
  );
}

export function warnUnusableProvisionedCapacity(
  this: DynamoDBTableProvider,
  scope: string,
  member: string,
  raw: unknown,
  maskSecrets: SecretMasker
): void {
  // cfn-verdict: ddb-table-throughput-non-integer (dated in scripts/cfn-verdicts.ts, #8006)
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  warn(
    `${scope}: ProvisionedThroughput.${member} ${JSON.stringify(
      maskLeafValue(raw, maskSecrets)
    )} is not an Integer CloudFormation accepts ` +
      `(an optional sign and decimal digits only — no surrounding whitespace, hex, exponent ` +
      `or decimal point), so it was NOT sent and NO capacity was substituted for it. ` +
      `DynamoDB requires both members wherever a PROVISIONED ProvisionedThroughput block is ` +
      `declared — the table itself, and every GlobalSecondaryIndexes[] entry of a PROVISIONED ` +
      `table — and will reject the request naming this one; CloudFormation refuses the same ` +
      `template at properties validation. ` +
      `Check for an unresolved intrinsic, or spell the value as a decimal integer.`
  );
}

export function warnRefusedWarmThroughput(
  this: DynamoDBTableProvider,
  scope: string,
  value: unknown,
  maskSecrets: SecretMasker
): void {
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  if (!isRefusedWarmThroughput(value)) return;
  warn(
    `${scope}: the declared WarmThroughput ${JSON.stringify(
      maskLeafValue(value, maskSecrets)
    )} carries no usable ` +
      `ReadUnitsPerSecond or WriteUnitsPerSecond, so it was NOT sent — DynamoDB accepts ` +
      `only those two members and rejects a request without either. Check for a misspelled ` +
      `member name or an unresolved intrinsic. Nothing else on this resource was affected.`
  );
}

/**
 * DescribeTable reports {0,0} for on-demand indexes, so non-template bags can carry it; AWS
 * rejects capacity 0.
 */
export function skipZeroCapacityIndexUpdate(
  this: DynamoDBTableProvider,
  indexName: unknown,
  physicalId: string,
  requested: ProvisionedThroughput | undefined,
  maskSecrets: SecretMasker
): boolean {
  if (!isZeroCapacityPlaceholder(requested)) return false;
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  warn(
    `${this.indexScopeAt(indexName, physicalId, maskSecrets)}: the requested ProvisionedThroughput is ` +
      `{ReadCapacityUnits: 0, WriteCapacityUnits: 0}, which is AWS's on-demand placeholder rather ` +
      `than a capacity DynamoDB accepts (the minimum is 1), so no per-index throughput update was ` +
      `sent. This usually means the value came from a state record an older cdkd release wrote — a ` +
      `\`cdkd drift --revert\` of such a record, or a rollback replaying it. Re-run ` +
      `${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} (or ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'), '`')}) to refresh the record.`
  );
  return true;
}

export function warmThroughputOpFor(
  this: DynamoDBTableProvider,
  // indexName can be a number (unquoted YAML) despite casts, and the masker throws on one; use
  // indexScopeAt.
  indexName: unknown,
  physicalId: string,
  desired: GlobalSecondaryIndex,
  previous: GlobalSecondaryIndex | undefined,
  live: GlobalSecondaryIndexDescription | undefined,
  maskSecrets: SecretMasker
): WarmThroughput | undefined {
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  const debug = (message: string): void => this.logger.debug(maskSecrets(message));
  const scope = this.indexScopeAt(indexName, physicalId, maskSecrets);
  const requested = desired.WarmThroughput;
  if (
    previous !== undefined &&
    JSON.stringify(previous.WarmThroughput) === JSON.stringify(requested)
  ) {
    return undefined;
  }
  // Coerce before the skip gates so dropped members are announced even when the send is skipped.
  const sendable = this.coerceWarmThroughputForSend(scope, requested, maskSecrets);
  if (sendable === undefined) {
    this.warnRefusedWarmThroughput(scope, requested, maskSecrets);
    return undefined;
  }
  if (warmThroughputAlreadyMatches(sendable, live?.WarmThroughput)) {
    debug(
      `${scope} already carries the requested warm ` +
        `throughput in AWS; skipping its WarmThroughput Update`
    );
    return undefined;
  }
  if (isWarmThroughputDecrease(sendable, live?.WarmThroughput)) {
    warn(
      `${scope}: the requested WarmThroughput ` +
        `${JSON.stringify(maskDeep(sendable, maskSecrets))} is lower than the ${JSON.stringify(
          maskDeep(
            {
              ReadUnitsPerSecond: live?.WarmThroughput?.ReadUnitsPerSecond,
              WriteUnitsPerSecond: live?.WarmThroughput?.WriteUnitsPerSecond,
            },
            maskSecrets
          )
        )} DynamoDB currently holds for that index. Warm throughput only ever RISES with an ` +
        `index's traffic and cannot be lowered — AWS rejects the UpdateTable with "decreasing ` +
        `WarmThroughput is not supported" — so it was NOT sent and every other change on this ` +
        `table still applied. On a deploy this warning may be the only signal you get: a ` +
        `successful deploy re-captures AWS's current value as the drift baseline. If your ` +
        `template declares this index's WarmThroughput, set it to the value AWS holds (or ` +
        `remove it, which AWS treats as keeping the last-set value); if it does not, the value ` +
        `came from a cdkd state record and ${proseQuoted(cdkdRemedy('cdkd deploy'))} (or ${proseQuoted(cdkdRemedy('cdkd drift', '--accept'))}) refreshes it.`
    );
    return undefined;
  }
  return sendable;
}

export function skipWarmThroughputDecrease(
  this: DynamoDBTableProvider,
  logicalId: string,
  physicalId: string,
  desired: WarmThroughput,
  live: WarmThroughputUnits | undefined,
  maskSecrets: SecretMasker
): boolean {
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  if (!isWarmThroughputDecrease(desired, live)) return false;
  warn(
    `AWS::DynamoDB::Table ${logicalId}: the requested WarmThroughput ` +
      `${JSON.stringify(maskDeep(desired, maskSecrets))} is lower than the ${JSON.stringify(
        maskDeep(
          {
            ReadUnitsPerSecond: live?.ReadUnitsPerSecond,
            WriteUnitsPerSecond: live?.WriteUnitsPerSecond,
          },
          maskSecrets
        )
      )} DynamoDB currently holds for table ${physicalId}. Warm throughput only ever RISES ` +
      `with a table's traffic and cannot be lowered — AWS rejects the UpdateTable with ` +
      `"decreasing WarmThroughput is not supported" — so it was NOT sent and every other ` +
      `change on this resource still applied. On a deploy this warning may be the only signal ` +
      `you get: a successful deploy re-captures AWS's current value as the drift baseline, so ` +
      `the next 'cdkd drift' reports this table clean (a 'cdkd drift --revert' records nothing ` +
      `and keeps reporting it). To make cdkd and AWS agree, set WarmThroughput to the value ` +
      `AWS holds (or remove the property, which AWS treats as keeping the last-set value).`
  );
  return true;
}
