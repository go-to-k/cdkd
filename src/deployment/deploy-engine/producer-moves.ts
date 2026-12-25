import type { DeployEngine } from '../deploy-engine.js';
import { eachAttributeRead } from '../nested-output-reads.js';
import { takenFnIfArms } from '../recreate-target-readers.js';
import { propertyNamedBy } from '../secret-redaction/repeated-property.js';
import {
  isSingleDynamicReferenceToken as isSingleReference,
  redactForState,
} from '../secret-redaction.js';
import { mentionsMask } from '../secret-redaction/recorded-secrecy.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../secret-redaction/nested-stack/parameter-tables.js';
import type { ResourceState } from '../../types/state.js';
import { isCustomResourceType } from '../secret-redaction/secret-attribute-keys.js';

/** What this run learned about the masked properties of a producer it sent. */
export interface MaskedMove {
  /** The masked properties whose value is proven another one than AWS held before. */
  readonly moved: ReadonlySet<string>;
  /** Those cdkd sent and cannot tell. */
  readonly unknown: ReadonlySet<string>;
  /** Those whose MACs prove them as last sent. */
  readonly same: ReadonlySet<string>;
  /** Whether `same` is all the send carried that its record cannot show. */
  readonly onlySame: boolean;
}

/**
 * Whether a masked value `source` reads through other resources moved in this run. `undefined`
 * where it reads none that was sent.
 */
export function maskedMoveReadBy(
  engine: Pick<DeployEngine, 'secretsRun' | 'replacementRun'>,
  source: unknown,
  conditions: Record<string, boolean> | undefined
): 'moved' | 'unknown' | undefined {
  let verdict: 'moved' | 'unknown' | undefined;
  eachAttributeRead(takenFnIfArms(source, conditions ?? {}), (producer, name) => {
    if (gaveTheSame(engine, producer, name)) return;
    const attribute = name ?? '';
    const sent = engine.secretsRun.maskedMoves.get(producer);
    // A handler that ran may return anything.
    const type = engine.replacementRun.plan?.get(producer)?.resourceType;
    if (type !== undefined && isCustomResourceType(type)) verdict = 'moved';
    if (sent === undefined || verdict === 'moved') return;
    const named = sent.moved.has(attribute) || sent.unknown.has(attribute);
    const moved = named ? sent.moved.has(attribute) : sent.unknown.size === 0;
    verdict = moved ? 'moved' : 'unknown';
  });
  return verdict;
}

function gaveTheSame(
  engine: Pick<DeployEngine, 'secretsRun'>,
  producer: string,
  attribute: string | undefined
): boolean {
  const sent = engine.secretsRun.maskedMoves.get(producer);
  return sent !== undefined && (sent.onlySame || sent.same.has(attribute ?? ''));
}

/** Whether every resource `source` reads was sent in this run with proven the values of before. */
export function readsOnlyTheSame(
  engine: Pick<DeployEngine, 'secretsRun'>,
  source: unknown,
  conditions: Record<string, boolean> | undefined
): boolean {
  let reads = 0;
  let same = 0;
  eachAttributeRead(takenFnIfArms(source, conditions ?? {}), (producer, name) => {
    reads++;
    if (gaveTheSame(engine, producer, name)) same++;
  });
  return reads > 0 && reads === same;
}

/** Call before a producer is sent, with the masked properties no fingerprint proves unchanged. */
export function noteMaskedMoves(
  engine: Pick<DeployEngine, 'secretsRun'>,
  logicalId: string,
  unproven: readonly string[],
  moved: (key: string) => boolean,
  same: ReadonlySet<string>,
  onlySame: boolean
): void {
  engine.secretsRun.maskedMoves.set(logicalId, {
    moved: new Set(unproven.filter(moved)),
    unknown: new Set(unproven.filter((key) => !moved(key))),
    same,
    onlySame,
  });
}

/** Whether `source` reads an attribute of `producer` that repeats the property of that name. */
export function readsPropertyOf(
  source: unknown,
  producer: string,
  properties: Readonly<Record<string, unknown>> | undefined
): boolean {
  let reads = false;
  eachAttributeRead(source, (target, attribute) => {
    reads ||= target === producer && propertyNamedBy(properties, attribute ?? '') !== undefined;
  });
  return reads;
}

const TEXT_INTRINSICS: ReadonlySet<string> = new Set(['Fn::Join', 'Fn::Select', 'Fn::Split']);

/** Whether `source` is built from literals, pseudo parameters and parameters that hold a reference. */
export function readsOnlyReferenceParameters(
  source: unknown,
  parameters: Readonly<Record<string, unknown>> | undefined
): boolean {
  if (source === null || typeof source !== 'object') return true;
  if (Array.isArray(source)) {
    return source.every((item) => readsOnlyReferenceParameters(item, parameters));
  }
  return Object.entries(source).every(([key, value]) => {
    if (key === 'Ref' && typeof value === 'string') {
      const held = parameters?.[value];
      return value.startsWith('AWS::') || (typeof held === 'string' && isSingleReference(held));
    }
    return TEXT_INTRINSICS.has(key) && readsOnlyReferenceParameters(value, parameters);
  });
}

/**
 * Whether `source` reads an output of a nested stack whose recorded text, free of masks, is not the
 * text this run gives it.
 */
export function readsMovedNestedOutput(
  engine: Pick<DeployEngine, 'secretsRun' | 'healBaseline'>,
  source: unknown,
  resources: Readonly<Record<string, ResourceState>>,
  conditions: Record<string, boolean> | undefined
): boolean {
  let moved = false;
  eachAttributeRead(takenFnIfArms(source, conditions ?? {}), (child, name) => {
    if (moved || name?.startsWith('Outputs.') !== true) return;
    const secrets = engine.secretsRun.perResourceSecrets.get(child);
    if (secrets === undefined || !Object.hasOwn(engine.healBaseline, child)) return;
    const textOf = (record: ResourceState | undefined): string | undefined => {
      if (record?.resourceType !== NESTED_STACK_RESOURCE_TYPE) return undefined;
      const { attributes } = record;
      if (attributes === undefined || !Object.hasOwn(attributes, name)) return undefined;
      const stored = redactForState(attributes[name], { provenance: 'value-scan', secrets });
      return stored === undefined || mentionsMask(stored) ? undefined : keyOrderFreeJson(stored);
    };
    const before = textOf(engine.healBaseline[child]);
    const now = Object.hasOwn(resources, child) ? textOf(resources[child]) : undefined;
    moved = before !== undefined && now !== undefined && before !== now;
  });
  return moved;
}
