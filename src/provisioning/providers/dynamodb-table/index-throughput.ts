import type {
  GlobalSecondaryIndex,
  OnDemandThroughput,
  WarmThroughput,
  ProvisionedThroughput,
  GlobalSecondaryIndexDescription,
} from '@aws-sdk/client-dynamodb';
import type { SecretMasker } from '../../../types/resource.js';
import type { DynamoDBTableProvider } from '../dynamodb-table-provider.js';
import {
  ON_DEMAND_CEILING_MEMBERS,
  ON_DEMAND_LIMIT_RESET,
  PROVISIONED_CAPACITY_MEMBERS,
  liveCeilingAlreadyMatches,
  narrowOnDemandCeilings,
  onDemandCeilingRemovals,
  withOnDemandCeilingRemovals,
} from './capacity.js';
import { isPlainCapacityBlock, maskLeafValue, readCapacityNumber } from './table-helpers.js';
import { coerceWarmThroughput } from './warm-throughput.js';

export function coerceWarmThroughputForSend(
  this: DynamoDBTableProvider,
  scope: string,
  value: unknown,
  maskSecrets: SecretMasker
): WarmThroughput | undefined {
  // Use one masked sink: warnings here can carry resolved secrets.
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  const coerced = coerceWarmThroughput(value);
  if (coerced === undefined) return undefined;
  if (coerced.dropped.length > 0) {
    // Mask raw leaves before `JSON.stringify` escapes them, or a secret with quotes or newlines
    // slips through.
    warn(
      `${scope}: WarmThroughput member(s) ${coerced.dropped.join(', ')} in ` +
        `${JSON.stringify(maskLeafValue(value, maskSecrets))} are not a number DynamoDB ` +
        `accepts, so they were dropped from the request, which leaves ` +
        `${JSON.stringify(maskLeafValue(coerced.spec, maskSecrets))}. Check for an ` +
        `unresolved intrinsic or a spelling CloudFormation would reject: an Integer here ` +
        `is an optional sign and decimal digits only (no surrounding whitespace, hex, ` +
        `exponent or decimal point).`
    );
  }
  return coerced.spec;
}

/** `IndexName` is an unchecked template value: the masker throws on a number, so type-test it. */
export function indexScope(
  this: DynamoDBTableProvider,
  indexName: unknown,
  logicalId: string,
  maskSecrets: SecretMasker
): string {
  const name = typeof indexName === 'string' ? maskSecrets(indexName) : '<unnamed>';
  return `GSI ${name} on AWS::DynamoDB::Table ${logicalId}`;
}

/**
 * Never delete these (may be another tool's). Withhold the removal command when the table or index
 * name is secret-derived.
 */
export function warnUndeclaredLiveIndexes(
  this: DynamoDBTableProvider,
  physicalId: string,
  liveIndexNames: ReadonlySet<string>,
  lists: readonly unknown[],
  maskSecrets: SecretMasker
): void {
  const named = new Set<string>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list as unknown[]) {
      const name =
        typeof entry === 'object' && entry !== null
          ? (entry as Record<string, unknown>)['IndexName']
          : undefined;
      if (typeof name === 'string') named.add(name);
    }
  }
  for (const name of liveIndexNames) {
    if (named.has(name)) continue;
    const secretDerived = maskSecrets(name) !== name || maskSecrets(physicalId) !== physicalId;
    this.logger.warn(
      maskSecrets(
        `${this.indexScopeAt(name, physicalId, maskSecrets)} is live, but neither cdkd's ` +
          `record nor the template declares it, so cdkd left it in place while converging ` +
          `the unsettled GlobalSecondaryIndexes (CloudFormation never deletes an index it did ` +
          `not record). It may belong to another tool, or an earlier failed cdkd update may ` +
          `have created it; cdkd cannot tell which. If it should not exist, delete it ` +
          (secretDerived
            ? `with an UpdateTable GlobalSecondaryIndexUpdates Delete for the index.`
            : `with: aws dynamodb update-table --table-name ${physicalId} ` +
              `--global-secondary-index-updates '[{"Delete":{"IndexName":"${name}"}}]' ` +
              `(in the table's region)`)
      )
    );
  }
}

/**
 * Only the sent value uses CloudFormation's Integer grammar; the guards stay on `toFiniteNumber`,
 * where over-accepting is safe.
 */
export function indexCapacityForSend(
  this: DynamoDBTableProvider,
  scope: string,
  declared: ProvisionedThroughput | undefined,
  maskSecrets: SecretMasker
): ProvisionedThroughput | undefined {
  if (declared === undefined) return undefined;
  const coerced = this.coerceIndexCapacityBlock(scope, declared, maskSecrets);
  // `undefined` means "nothing to rewrite", not "send nothing".
  return (coerced ?? declared) as unknown as ProvisionedThroughput;
}

/**
 * No billing-mode gate: a warn-and-skip would record the unsent ceiling as applied. update()
 * refuses PROVISIONED before any call (on replay it only warns).
 */
export function indexCeilingForSend(
  this: DynamoDBTableProvider,
  // `unknown`: an unchecked template `IndexName` can be a number.
  name: unknown,
  physicalId: string,
  gsi: GlobalSecondaryIndex,
  before: GlobalSecondaryIndex | undefined,
  live: GlobalSecondaryIndexDescription | undefined,
  onDemandCeilingsSendable: boolean,
  maskSecrets: SecretMasker
): OnDemandThroughput | undefined {
  // Compute before the truthiness gate: a removal can declare no block at all.
  const removals = onDemandCeilingRemovals(
    gsi.OnDemandThroughput,
    before?.OnDemandThroughput,
    live?.OnDemandThroughput,
    onDemandCeilingsSendable
  );
  if (!gsi.OnDemandThroughput) {
    if (removals.length === 0) return undefined;
    const removalScope = this.indexScopeAt(name, physicalId, maskSecrets);
    this.logger.debug(
      maskSecrets(
        `${removalScope}: removing the OnDemandThroughput ${removals.join(' / ')} the ` +
          `template no longer declares (sending ${ON_DEMAND_LIMIT_RESET}, DynamoDB's reset ` +
          `sentinel)`
      )
    );
    return withOnDemandCeilingRemovals({}, removals) as OnDemandThroughput;
  }
  if (before !== undefined) {
    const desired = narrowOnDemandCeilings(gsi.OnDemandThroughput);
    const previous = narrowOnDemandCeilings(before.OnDemandThroughput);
    // Compare raw if either side dropped a member, so the warning still fires; else narrowed, so a
    // lossless re-spelling sends nothing.
    const [desiredSide, previousSide] =
      desired.dropped.length > 0 || previous.dropped.length > 0
        ? [gsi.OnDemandThroughput, before.OnDemandThroughput]
        : [desired.block, previous.block];
    if (JSON.stringify(desiredSide) === JSON.stringify(previousSide)) return undefined;
  }
  const scope = this.indexScopeAt(name, physicalId, maskSecrets);
  const warn = (message: string): void => this.logger.warn(maskSecrets(message));
  const debug = (message: string): void => this.logger.debug(maskSecrets(message));
  const coerced = this.coerceOnDemandCeilingsForSend(scope, gsi.OnDemandThroughput, maskSecrets);
  if (!isPlainCapacityBlock(coerced)) return coerced;
  // Merge before the surviving-member gate, so a reset is still sent beside an unknown member
  // name.
  if (removals.length > 0) {
    debug(
      `${scope}: removing the OnDemandThroughput ${removals.join(' / ')} the template no ` +
        `longer declares (sending ${ON_DEMAND_LIMIT_RESET}, DynamoDB's reset sentinel)`
    );
  }
  const send = withOnDemandCeilingRemovals(coerced, removals) as Record<string, unknown>;
  if (!ON_DEMAND_CEILING_MEMBERS.some((member) => member in send)) {
    // All members dropped: already warned, so debug. Only unknown names: nothing has warned yet,
    // so warn.
    if (narrowOnDemandCeilings(gsi.OnDemandThroughput).dropped.length > 0) {
      debug(
        `${scope}: every declared OnDemandThroughput member was unusable, so no ceiling op ` +
          `was sent`
      );
    } else {
      warn(
        `${scope}: declares an OnDemandThroughput with no member DynamoDB accepts ` +
          `(${ON_DEMAND_CEILING_MEMBERS.join(' / ')}), so no ceiling op was sent. Check the ` +
          `member names.`
      );
    }
    return undefined;
  }
  if (liveCeilingAlreadyMatches(live?.OnDemandThroughput, send)) {
    debug(
      `${scope}: already carries the requested OnDemandThroughput in AWS; skipping its ceiling ` +
        `Update`
    );
    return undefined;
  }
  return send as OnDemandThroughput;
}

/**
 * Rebuild entries, never mutate: the input is the caller's template bag, which is also recorded as
 * state.
 * cfn-verdict: ddb-table-integer-grammar-index-throughput (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function coerceIndexThroughputForCreate(
  this: DynamoDBTableProvider,
  logicalId: string,
  entry: GlobalSecondaryIndex,
  maskSecrets: SecretMasker
): GlobalSecondaryIndex {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return entry;
  const bag = entry as unknown as Record<string, unknown>;
  const declaredWarm = bag['WarmThroughput'];
  const declaredCapacity = bag['ProvisionedThroughput'];
  const declaredOnDemand = bag['OnDemandThroughput'];
  if (
    declaredWarm === undefined &&
    !isPlainCapacityBlock(declaredCapacity) &&
    !isPlainCapacityBlock(declaredOnDemand)
  ) {
    return entry;
  }
  const scope = this.indexScope(entry.IndexName, logicalId, maskSecrets);
  let out: GlobalSecondaryIndex = entry;
  if (declaredWarm !== undefined) {
    const coerced = this.coerceWarmThroughputForSend(scope, declaredWarm, maskSecrets);
    if (coerced === undefined) {
      this.warnRefusedWarmThroughput(scope, declaredWarm, maskSecrets);
      const { WarmThroughput: _dropped, ...rest } = out;
      out = rest;
    } else {
      out = { ...out, WarmThroughput: coerced };
    }
  }
  const capacity = this.coerceIndexCapacityBlock(scope, declaredCapacity, maskSecrets);
  if (capacity !== undefined) {
    out = { ...out, ProvisionedThroughput: capacity as unknown as ProvisionedThroughput };
  }
  if (isPlainCapacityBlock(declaredOnDemand)) {
    const onDemand = this.coerceOnDemandCeilingsForSend(scope, declaredOnDemand, maskSecrets);
    if ((onDemand as unknown) !== declaredOnDemand) {
      out = { ...out, OnDemandThroughput: onDemand };
    }
  }
  return out;
}

/**
 * Drop only the bad member and never default: a default would be recorded as declared. CreateTable
 * then fails, so nothing is recorded.
 * cfn-verdict: ddb-table-integer-grammar-index-throughput (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function coerceIndexCapacityBlock(
  this: DynamoDBTableProvider,
  scope: string,
  declared: unknown,
  maskSecrets: SecretMasker
): Record<string, unknown> | undefined {
  if (!isPlainCapacityBlock(declared)) return undefined;
  const block = declared;
  let rewritten: Record<string, unknown> | undefined;
  for (const member of PROVISIONED_CAPACITY_MEMBERS) {
    if (!(member in block)) continue;
    const coerced = readCapacityNumber(block, member);
    if (coerced === block[member]) continue;
    rewritten ??= { ...block };
    if (coerced === undefined) {
      this.warnUnusableProvisionedCapacity(scope, member, block[member], maskSecrets);
      delete rewritten[member];
    } else {
      rewritten[member] = coerced;
    }
  }
  return rewritten;
}
