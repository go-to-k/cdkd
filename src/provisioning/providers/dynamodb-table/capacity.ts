import type {
  OnDemandThroughput,
  ProvisionedThroughput,
  ProvisionedThroughputDescription,
} from '@aws-sdk/client-dynamodb';
import { coerceCfnInteger } from '../../config-shape.js';
import { toFiniteNumber } from '../../dynamodb-warm-throughput.js';
import type { SecretMasker } from '../../../types/resource.js';
import { isPlainCapacityBlock } from './table-helpers.js';

export const PROVISIONED_CAPACITY_MEMBERS = ['ReadCapacityUnits', 'WriteCapacityUnits'] as const;

export const ON_DEMAND_CEILING_MEMBERS = ['MaxReadRequestUnits', 'MaxWriteRequestUnits'] as const;

/**
 * Must not log. Returns the input by identity when unchanged. `dropped[].raw` may be secret, so
 * mask it before logging.
 */
export function narrowOnDemandCeilings(declared: unknown): {
  block: unknown;
  dropped: ReadonlyArray<{ member: string; raw: unknown }>;
} {
  if (!isPlainCapacityBlock(declared)) return { block: declared, dropped: [] };
  const block = declared;
  let rewritten: Record<string, unknown> | undefined;
  const dropped: Array<{ member: string; raw: unknown }> = [];
  for (const member of ON_DEMAND_CEILING_MEMBERS) {
    if (!(member in block)) continue;
    const coerced = coerceCfnInteger(block[member]);
    // A key present with `undefined` must still take the drop arm, or it is omitted without a
    // warning.
    if (coerced === block[member] && coerced !== undefined) continue;
    rewritten ??= { ...block };
    if (coerced === undefined) {
      dropped.push({ member, raw: block[member] });
      delete rewritten[member];
    } else {
      rewritten[member] = coerced;
    }
  }
  return { block: rewritten ?? block, dropped };
}

/**
 * Refuse only shapes CloudFormation rejects; blank strings and unsafe integers are dropped
 * instead. Never echo the value (may be secret).
 * cfn-verdict: ddb-table-ondemand-ceiling (dated in scripts/cfn-verdicts.ts, #8006)
 */
export function refusedOnDemandCeilingShape(value: unknown): string | undefined {
  if (value === undefined || coerceCfnInteger(value) !== undefined) return undefined;
  if (typeof value === 'string') {
    if (value.trim() === '' || /^[+-]?\d+$/.test(value)) return undefined;
    return 'a string';
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) ? undefined : 'a number that is not an integer';
  }
  if (value === null) return 'null';
  if (typeof value === 'boolean') return 'a boolean';
  if (Array.isArray(value)) return 'an array';
  return 'an object';
}

// cfn-verdict: ddb-table-ondemand-ceiling (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * On update, check only blocks about to be sent: refusing an unchanged one fails a deploy that
 * sends nothing for it.
 */
export function onDemandCeilingRefusal(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown> | undefined,
  logicalId: string
): string | undefined {
  const blockRefusal = (block: unknown, path: string): string | undefined => {
    if (!isPlainCapacityBlock(block)) return undefined;
    for (const member of ON_DEMAND_CEILING_MEMBERS) {
      if (!Object.hasOwn(block, member)) continue;
      const shape = refusedOnDemandCeilingShape(block[member]);
      if (shape === undefined) continue;
      // cfn-verdict: ddb-table-ondemand-ceiling (dated in scripts/cfn-verdicts.ts, #8006)
      return (
        `AWS::DynamoDB::Table ${logicalId}: ${path}.${member} must be an Integer ` +
        `CloudFormation accepts — an optional sign and decimal digits, with no surrounding ` +
        `whitespace, hex, exponent or decimal point; -1 removes an existing maximum ` +
        `(got ${shape}). CloudFormation refuses the same template`
      );
    }
    return undefined;
  };
  const changed = (desired: unknown, recorded: unknown): boolean =>
    JSON.stringify(desired) !== JSON.stringify(recorded);

  if (
    previousProperties === undefined ||
    changed(properties['OnDemandThroughput'], previousProperties['OnDemandThroughput'])
  ) {
    const refusal = blockRefusal(properties['OnDemandThroughput'], 'OnDemandThroughput');
    if (refusal !== undefined) return refusal;
  }

  const desiredIndexes = properties['GlobalSecondaryIndexes'];
  if (!Array.isArray(desiredIndexes)) return undefined;
  // Must key like `prevByName` in `applyGsiUpdates`: truthy names only.
  const previousByName = new Map<unknown, Record<string, unknown>>();
  const previousIndexes = previousProperties?.['GlobalSecondaryIndexes'];
  if (Array.isArray(previousIndexes)) {
    for (const entry of previousIndexes as unknown[]) {
      if (isPlainCapacityBlock(entry) && entry['IndexName']) {
        previousByName.set(entry['IndexName'], entry);
      }
    }
  }
  for (const [position, entry] of (desiredIndexes as unknown[]).entries()) {
    if (!isPlainCapacityBlock(entry)) continue;
    if (previousProperties !== undefined) {
      const previous = previousByName.get(entry['IndexName']);
      if (
        previous !== undefined &&
        !changed(entry['OnDemandThroughput'], previous['OnDemandThroughput'])
      ) {
        continue;
      }
    }
    const refusal = blockRefusal(
      entry['OnDemandThroughput'],
      `GlobalSecondaryIndexes[${position}].OnDemandThroughput`
    );
    if (refusal !== undefined) return refusal;
  }
  return undefined;
}

/**
 * Compare only members being sent (an omitted one keeps its live maximum). Anything unreadable is
 * a mismatch, so the op is sent.
 */
export function liveCeilingAlreadyMatches(
  live: OnDemandThroughput | undefined,
  requested: Record<string, unknown>
): boolean {
  if (live === undefined) return false;
  const liveBag = live as unknown as Record<string, unknown>;
  let compared = 0;
  for (const member of ON_DEMAND_CEILING_MEMBERS) {
    if (!(member in requested)) continue;
    const want = toFiniteNumber(requested[member]);
    const have = toFiniteNumber(liveBag[member]);
    if (want === undefined || have === undefined || want !== have) return false;
    compared += 1;
  }
  // Not vacuously true: an unreadable request must still reach AWS.
  return compared > 0;
}

export function isZeroCapacityPlaceholder(requested: ProvisionedThroughput | undefined): boolean {
  if (requested === undefined || requested === null || typeof requested !== 'object') return false;
  return (
    toFiniteNumber(requested.ReadCapacityUnits) === 0 &&
    toFiniteNumber(requested.WriteCapacityUnits) === 0
  );
}

/** Refuse only pending capacity ops: an unchanged `{0, 0}` sends nothing. */
export function zeroCapacityIndexRefusal(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  logicalId: string,
  maskSecrets: SecretMasker
): string | undefined {
  const asEntries = (value: unknown): Array<Record<string, unknown>> =>
    (Array.isArray(value) ? (value as unknown[]) : []).filter(
      (entry): entry is Record<string, unknown> =>
        entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    );
  // Must key like `prevByName` in `applyGsiUpdates`: truthy names only.
  const previousByName = new Map<unknown, Record<string, unknown>>();
  for (const entry of asEntries(previousProperties['GlobalSecondaryIndexes'])) {
    if (entry['IndexName']) previousByName.set(entry['IndexName'], entry);
  }
  const offending = asEntries(properties['GlobalSecondaryIndexes'])
    .filter((entry) => Boolean(entry['IndexName']))
    .filter((entry) =>
      isZeroCapacityPlaceholder(entry['ProvisionedThroughput'] as ProvisionedThroughput | undefined)
    )
    .filter((entry) => {
      const previous = previousByName.get(entry['IndexName']);
      return (
        previous === undefined ||
        JSON.stringify(previous['ProvisionedThroughput']) !==
          JSON.stringify(entry['ProvisionedThroughput'])
      );
    })
    // Mask the raw name, so one shorter than `MIN_NEEDLE_LENGTH` still matches as a whole value.
    .map((entry) =>
      typeof entry['IndexName'] === 'string' ? maskSecrets(entry['IndexName']) : '<unnamed>'
    );
  if (offending.length === 0) return undefined;
  return (
    `AWS::DynamoDB::Table ${logicalId}: GlobalSecondaryIndexes ${offending.join(', ')} declare ` +
    `ProvisionedThroughput {ReadCapacityUnits: 0, WriteCapacityUnits: 0}, which is AWS's ` +
    `on-demand placeholder rather than a capacity DynamoDB accepts (the minimum is 1). Declare ` +
    `a capacity of at least 1, or remove the per-index ProvisionedThroughput on a ` +
    `PAY_PER_REQUEST table. Nothing was applied to the table`
  );
}

/** `-1` removes an on-demand maximum (table or GSI); the settled read-back is absence, not `-1`. */
export const ON_DEMAND_LIMIT_RESET = -1;

/** DescribeTable right after the UpdateTable can still report `-1`, so the read-back drops it. */
export function withoutOnDemandResetSentinels(
  block: Record<string, unknown>,
  keep?: (member: string) => boolean
): Record<string, unknown> | undefined;
export function withoutOnDemandResetSentinels(
  block: unknown,
  keep?: (member: string) => boolean
): unknown;
export function withoutOnDemandResetSentinels(
  block: unknown,
  keep: (member: string) => boolean = () => false
): unknown {
  if (!isPlainCapacityBlock(block)) return block;
  const kept = Object.entries(block).filter(
    ([member, value]) => value !== ON_DEMAND_LIMIT_RESET || keep(member)
  );
  if (kept.length === Object.keys(block).length) return block;
  return kept.length === 0 ? undefined : Object.fromEntries(kept);
}

/**
 * Keep `-1` where live holds a ceiling: that is real drift, and `drift --revert` sends the `-1` to
 * remove it.
 */
export function healedResetSentinels(recorded: unknown, live: unknown): unknown {
  return withoutOnDemandResetSentinels(
    recorded,
    (member) => isPlainCapacityBlock(live) && live[member] !== undefined
  );
}

/**
 * An omitted member keeps its live maximum. Reset only one sent before, absent (raw) from desired,
 * held live, and staying PAY_PER_REQUEST.
 */
export function onDemandCeilingRemovals(
  declared: unknown,
  previous: unknown,
  live: OnDemandThroughput | undefined,
  ceilingsSendable: boolean
): string[] {
  if (!ceilingsSendable) return [];
  if (live === undefined) return [];
  // Only an ABSENT key means removal; `null` or an unreadable block must not clear a live maximum.
  if (declared !== undefined && !isPlainCapacityBlock(declared)) return [];
  const previousBlock = narrowOnDemandCeilings(previous).block;
  if (!isPlainCapacityBlock(previousBlock)) return [];
  const declaredBlock = isPlainCapacityBlock(declared) ? declared : undefined;
  if (declaredBlock !== undefined) {
    const declaredSurvivors = narrowOnDemandCeilings(declaredBlock).block;
    if (
      !isPlainCapacityBlock(declaredSurvivors) ||
      !ON_DEMAND_CEILING_MEMBERS.some((member) => Object.hasOwn(declaredSurvivors, member))
    ) {
      return [];
    }
  }
  const liveBag = live as unknown as Record<string, unknown>;
  const removals: string[] = [];
  for (const member of ON_DEMAND_CEILING_MEMBERS) {
    if (!Object.hasOwn(previousBlock, member)) continue;
    if (declaredBlock !== undefined && Object.hasOwn(declaredBlock, member)) continue;
    if (toFiniteNumber(liveBag[member]) === undefined) continue;
    removals.push(member);
  }
  return removals;
}

/** Copy, never mutate: `block` can be the caller's `properties` object, which is recorded as state. */
export function withOnDemandCeilingRemovals(block: unknown, removals: readonly string[]): unknown {
  if (removals.length === 0) return block;
  const base = isPlainCapacityBlock(block) ? block : {};
  const merged: Record<string, unknown> = { ...base };
  for (const member of removals) merged[member] = ON_DEMAND_LIMIT_RESET;
  return merged;
}

export const DEFAULT_TABLE_CAPACITY_UNITS = 5;

/**
 * Must mirror the flip's gate: it tests truthiness, so a truthy non-object sends the defaults and
 * succeeds.
 */
export function hasUsableTableCapacity(value: unknown): boolean {
  if (!value) return false;
  if (typeof value !== 'object' || Array.isArray(value)) return true;
  const pt = value as Record<string, unknown>;
  for (const member of PROVISIONED_CAPACITY_MEMBERS) {
    const raw = pt[member];
    if (raw === undefined || raw === null) continue;
    const n = coerceCfnInteger(raw);
    if (n === undefined || n < 1) return false;
  }
  return true;
}

/**
 * Default only an absent member. Omit an unusable one so AWS rejects it; a substituted default
 * would never show as a diff.
 */
export function tableCapacityForSend(
  pt: Record<string, unknown> | undefined,
  member: (typeof PROVISIONED_CAPACITY_MEMBERS)[number],
  onUnusable: (member: string, raw: unknown) => void
): number | undefined {
  const raw = pt?.[member];
  if (raw === undefined || raw === null) return DEFAULT_TABLE_CAPACITY_UNITS;
  const coerced = coerceCfnInteger(raw);
  if (coerced === undefined) {
    onUnusable(member, raw);
    return undefined;
  }
  return coerced;
}

/**
 * Not deepEqual: DescribeTable adds decrease counters and timestamps. Unusable values are a
 * mismatch, so the call is sent.
 */
export function liveCapacityAlreadyMatches(
  live: ProvisionedThroughputDescription | undefined,
  requested: ProvisionedThroughput
): boolean {
  if (live === undefined) return false;
  const liveRead = toFiniteNumber(live.ReadCapacityUnits);
  const liveWrite = toFiniteNumber(live.WriteCapacityUnits);
  const wantRead = toFiniteNumber(requested.ReadCapacityUnits);
  const wantWrite = toFiniteNumber(requested.WriteCapacityUnits);
  if (liveRead === undefined || liveWrite === undefined) return false;
  if (wantRead === undefined || wantWrite === undefined) return false;
  return liveRead === wantRead && liveWrite === wantWrite;
}
