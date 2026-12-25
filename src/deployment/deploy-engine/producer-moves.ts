import type { DeployEngine } from '../deploy-engine.js';
import { eachAttributeRead } from '../nested-output-reads.js';
import { takenFnIfArms } from '../recreate-target-readers.js';
import { isCustomResourceType } from '../secret-redaction/secret-attribute-keys.js';

/** What this run learned about the masked properties of a producer it sent. */
export interface MaskedMove {
  /** The masked properties whose value is proven another one than AWS held before. */
  readonly moved: ReadonlySet<string>;
  /** Those cdkd sent and cannot tell. */
  readonly unknown: ReadonlySet<string>;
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

/** Call before a producer is sent, with the masked properties no fingerprint proves unchanged. */
export function noteMaskedMoves(
  engine: Pick<DeployEngine, 'secretsRun'>,
  logicalId: string,
  unproven: readonly string[],
  moved: (key: string) => boolean
): void {
  engine.secretsRun.maskedMoves.set(logicalId, {
    moved: new Set(unproven.filter(moved)),
    unknown: new Set(unproven.filter((key) => !moved(key))),
  });
}
