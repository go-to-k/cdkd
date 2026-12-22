import { coerceCfnInteger } from '../../config-shape.js';
import {
  WARM_THROUGHPUT_MEMBERS,
  type WarmThroughputCoercion,
} from '../../dynamodb-warm-throughput.js';
import { maskDeep, type MaskerFn } from '../../masked-retry-logger.js';
import { asRecord } from './capacity.js';
import { isUnresolvedIntrinsicBlock } from './gsi.js';

/**
 * -1 clears a GSI on-demand ceiling. It then reads back ABSENT, but can still read as -1 right
 * after the update, so treat both as no ceiling.
 */
export const ON_DEMAND_LIMIT_RESET = -1;

// Forwarded values and their paired predicates use coerceCfnInteger (CFn Integer grammar, no
// trim); toFiniteNumber is for the live side only.

const CFN_INTEGER_SPELLING_NOTE =
  ` CloudFormation types this member as an Integer and accepts only an optional sign ` +
  `and decimal digits (no surrounding whitespace, hex, exponent or decimal point), so a ` +
  `spelling it would reject is treated the same way.`;

export function warmThroughputDiagnostic(
  raw: unknown,
  coercion: WarmThroughputCoercion,
  indexName: string | undefined
): ThroughputDiagnostic | undefined {
  if (raw === undefined || raw === null) return undefined;
  const scope = { kind: 'unresolved-member' as const, member: 'WarmThroughput' };
  const dropped = coercion.droppedMembers.join(' / ');
  if (coercion.spec) {
    if (coercion.droppedMembers.length === 0) return undefined;
    const kept = WARM_THROUGHPUT_MEMBERS.filter((m) => coercion.spec?.[m] !== undefined).join(
      ' / '
    );
    return {
      ...scope,
      ...(indexName !== undefined && { indexName }),
      message:
        `WarmThroughput.${dropped} did not resolve to a number and was DROPPED; ` +
        `${kept} is still sent. AWS types these as numbers, so a quoted "12000" is ` +
        `fine but an unresolved intrinsic or an object is not. The dropped member ` +
        `keeps its current AWS value until the template supplies a usable one.` +
        CFN_INTEGER_SPELLING_NOTE,
    };
  }
  return {
    ...scope,
    ...(indexName !== undefined && { indexName }),
    message:
      `WarmThroughput is declared but no member resolved to a number` +
      `${dropped ? ` (${dropped})` : ''}, so the whole block is REFUSED and not sent. ` +
      `Forwarding it would fail as an opaque AWS validation error naming neither cdkd ` +
      `nor the property. Set WarmThroughput.ReadUnitsPerSecond / WriteUnitsPerSecond to ` +
      `numbers, or remove the block. Nothing else about the index is affected.` +
      CFN_INTEGER_SPELLING_NOTE,
  };
}

export interface ThroughputDiagnostic {
  readonly kind: 'unresolved-member' | 'billing-mode-mismatch';
  readonly indexName?: string;
  readonly member: string;
  readonly message: string;
}

/**
 * Warn and fall back, never throw: also runs on recorded state and after CreateTable. Emit no
 * empty block: AWS reads it as "inherit source".
 */
export function mergeExplicitThroughputBlock<T>(
  explicit: Record<string, unknown> | undefined,
  derived: Partial<Record<keyof T & string, number>> | undefined,
  members: ReadonlyArray<keyof T & string>,
  diagnostics: ThroughputDiagnostic[] | undefined,
  context: { indexName?: string; blockName: string },
  // Mask before JSON.stringify: its escaping hides secrets from a message-level mask.
  maskSecrets: MaskerFn = (text) => text
): T | undefined {
  const out: Record<string, number> = {};
  for (const member of members) {
    if (explicit && explicit[member] !== undefined) {
      const coerced = coerceCfnInteger(explicit[member]);
      if (coerced !== undefined) {
        out[member] = coerced;
        continue;
      }
      const standIn = derived?.[member];
      diagnostics?.push({
        kind: 'unresolved-member',
        ...(context.indexName !== undefined && { indexName: context.indexName }),
        member,
        message:
          `${context.blockName}.${member} is present but did not resolve to a number ` +
          `(${JSON.stringify(maskDeep(explicit[member], maskSecrets))?.slice(0, 80)}), so ` +
          (typeof standIn === 'number'
            ? `it was ignored and ${standIn} was sent instead. `
            : `it was ignored. `) +
          `This is usually an unresolved intrinsic; resolve it to a literal.` +
          CFN_INTEGER_SPELLING_NOTE,
      });
    }
    const derivedValue = derived?.[member];
    if (typeof derivedValue === 'number') out[member] = derivedValue;
  }
  return Object.keys(out).length > 0 ? (out as T) : undefined;
}

export function reportUnresolvedRawMember(
  rawValue: unknown,
  diagnostics: ThroughputDiagnostic[] | undefined,
  context: { indexName?: string; blockName: string; member: string },
  maskSecrets: MaskerFn = (text) => text
): void {
  if (!diagnostics) return;
  if (rawValue === undefined) return;
  if (coerceCfnInteger(rawValue) !== undefined) return;
  diagnostics.push({
    kind: 'unresolved-member',
    ...(context.indexName !== undefined && { indexName: context.indexName }),
    member: context.member,
    message:
      `${context.blockName}.${context.member} is declared but did not resolve to a ` +
      `number (${JSON.stringify(maskDeep(rawValue, maskSecrets))?.slice(0, 80)}), so no ` +
      `throughput value was ` +
      `sent for it and the live AWS setting was left unchanged. This is usually an ` +
      `unresolved intrinsic; resolve it to a literal to apply the limit, or remove the ` +
      `property entirely to clear it.` +
      CFN_INTEGER_SPELLING_NOTE,
  });
}

function blameUnresolvedProvisionedMember(
  rawSettings: unknown,
  side: 'Read' | 'Write',
  source: CapacitySource
): { relPath: string; value: unknown } | undefined {
  if (rawSettings === undefined) return undefined;
  const settings = asRecord(rawSettings);
  if (!settings || isUnresolvedIntrinsicBlock(settings)) return { relPath: '', value: rawSettings };
  const literal = settings[`${side}CapacityUnits`];
  if (literal !== undefined) return { relPath: `${side}CapacityUnits`, value: literal };
  const autoKey = `${side}CapacityAutoScalingSettings`;
  const rawAutoScaling = settings[autoKey];
  if (rawAutoScaling === undefined) return { relPath: '', value: rawSettings };
  const autoScaling = asRecord(rawAutoScaling);
  if (!autoScaling || isUnresolvedIntrinsicBlock(autoScaling)) {
    return { relPath: autoKey, value: rawAutoScaling };
  }
  const order =
    source === 'seed' ? ['SeedCapacity', 'MinCapacity'] : ['MinCapacity', 'SeedCapacity'];
  for (const member of order) {
    const value = autoScaling[member];
    if (value !== undefined) return { relPath: `${autoKey}.${member}`, value };
  }
  return { relPath: autoKey, value: rawAutoScaling };
}

export function reportUnresolvedProvisionedCapacity(
  rawSettings: unknown,
  side: 'Read' | 'Write',
  source: CapacitySource,
  outcome: { readonly appliedUnits: number } | { readonly suppressed: string },
  diagnostics: ThroughputDiagnostic[] | undefined,
  context: { indexName?: string; blockName: string },
  maskSecrets: MaskerFn = (text) => text
): void {
  if (!diagnostics) return;
  const blame = blameUnresolvedProvisionedMember(rawSettings, side, source);
  if (!blame) return;
  const path = blame.relPath ? `${context.blockName}.${blame.relPath}` : context.blockName;
  const consequence =
    'appliedUnits' in outcome
      ? `so cdkd sent ${outcome.appliedUnits} capacity units instead ` +
        `(its default — AWS requires a concrete provisioned capacity here, ` +
        `so there was nothing to suppress)`
      : outcome.suppressed;
  diagnostics.push({
    kind: 'unresolved-member',
    ...(context.indexName !== undefined && { indexName: context.indexName }),
    member: blame.relPath
      ? blame.relPath.slice(blame.relPath.lastIndexOf('.') + 1)
      : context.blockName.slice(context.blockName.lastIndexOf('.') + 1),
    message:
      `${path} is declared but did not resolve to a number ` +
      `(${JSON.stringify(maskDeep(blame.value, maskSecrets))?.slice(0, 80)}), ${consequence}. ` +
      `This is usually an ` +
      `unresolved intrinsic; resolve it to a literal to apply the capacity you declared.` +
      CFN_INTEGER_SPELLING_NOTE,
  });
}

/**
 * Schema has only auto-scaling for write capacity; a literal WriteCapacityUnits (hand-written or
 * old state) is still honored first.
 */
export function deriveWriteCapacityUnits(
  settings: Record<string, unknown> | undefined,
  source: CapacitySource = 'min'
): number | undefined {
  if (!settings) return undefined;
  const literal = coerceCfnInteger(settings['WriteCapacityUnits']);
  if (literal !== undefined) return literal;
  const autoScaling = asRecord(settings['WriteCapacityAutoScalingSettings']);
  if (!autoScaling) return undefined;
  return pickAutoScalingCapacity(autoScaling, source);
}

export function deriveReadCapacityUnits(
  settings: Record<string, unknown> | undefined,
  source: CapacitySource = 'min'
): number | undefined {
  if (!settings) return undefined;
  const literal = coerceCfnInteger(settings['ReadCapacityUnits']);
  if (literal !== undefined) return literal;
  const autoScaling = asRecord(settings['ReadCapacityAutoScalingSettings']);
  if (!autoScaling) return undefined;
  return pickAutoScalingCapacity(autoScaling, source);
}

/**
 * SeedCapacity is only for the PAY_PER_REQUEST -> PROVISIONED flip; CloudFormation creates and
 * otherwise updates at MinCapacity.
 */
export type CapacitySource = 'min' | 'seed';

function pickAutoScalingCapacity(
  autoScaling: Record<string, unknown>,
  source: CapacitySource
): number | undefined {
  const min = coerceCfnInteger(autoScaling['MinCapacity']);
  if (source === 'min') return min ?? coerceCfnInteger(autoScaling['SeedCapacity']);
  return coerceCfnInteger(autoScaling['SeedCapacity']) ?? min;
}

export function globalSecondaryIndexesShapeDetail(
  rawIndexes: unknown,
  maskSecrets: MaskerFn = (text) => text
): string | undefined {
  if (rawIndexes === undefined || Array.isArray(rawIndexes)) return undefined;
  return (
    `AWS::DynamoDB::GlobalTable GlobalSecondaryIndexes must be an array, got ` +
    `${typeof rawIndexes} (${JSON.stringify(maskDeep(rawIndexes, maskSecrets))?.slice(0, 200)}).`
  );
}
