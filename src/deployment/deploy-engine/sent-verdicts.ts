import type { DeployEngine } from '../deploy-engine.js';
import type { ResourceState } from '../../types/state.js';
import { secretResendOf } from '../secret-resends.js';
import { eachAttributeRead } from '../nested-output-reads.js';
import { takenFnIfArms } from '../recreate-target-readers.js';
import { isCustomResourceType } from '../secret-redaction/secret-attribute-keys.js';

/** Whether AWS holds another secret than before this run: proven, not proven, or proven not. */
export type SecretMove = 'moved' | 'unknown' | 'same';

/**
 * What this run knows of the secrets of a resource it handled. Its readers, the marks a retry
 * reads, the rollback journal and a parent stack all take their answer from here.
 */
export interface SentVerdict {
  /** Per property, or per output of a nested stack, that holds a secret. */
  readonly keys: ReadonlyMap<string, SecretMove>;
  /**
   * Of `keys`, those written another way: what their secrets did apart from that. A reader built
   * from the same text as before holds the same value unless such a secret moved.
   */
  readonly rewritten: ReadonlyMap<string, SecretMove>;
  /** For an attribute that names none of `keys`; unset where the resource holds no secret. */
  readonly rest: SecretMove | undefined;
  /** Unset where AWS held every value already, so nothing was sent. */
  readonly sent: boolean;
  /** Properties left with what AWS holds, which may be another secret. */
  readonly kept?: ReadonlySet<string> | undefined;
}

const RANK: Readonly<Record<SecretMove, number>> = { same: 0, unknown: 1, moved: 2 };

export function worstMove(moves: Iterable<SecretMove>): SecretMove {
  let worst: SecretMove = 'same';
  for (const move of moves) if (RANK[move] > RANK[worst]) worst = move;
  return worst;
}

type VerdictEngine = Pick<DeployEngine, 'secretsRun' | 'replacementRun'>;

export function noteSentVerdict(
  engine: Pick<DeployEngine, 'secretsRun'>,
  logicalId: string,
  keys: ReadonlyMap<string, SecretMove>,
  sent: boolean,
  rewritten: ReadonlyMap<string, SecretMove> = new Map(),
  kept?: ReadonlySet<string>
): void {
  engine.secretsRun.sentVerdicts.set(logicalId, {
    keys,
    rewritten,
    rest: sent && keys.size === 0 ? undefined : worstMove(keys.values()),
    sent,
    kept,
  });
}

/** What the records of `producer` from before and after its update prove. */
export function provenMoveOf(
  engine: Pick<DeployEngine, 'secretsRun'>,
  producer: string,
  attribute: string | undefined
): SecretMove | undefined {
  return attribute === undefined
    ? undefined
    : engine.secretsRun.attributeMoves.get(producer)?.(attribute);
}

/** Of one attribute of one producer; `undefined` where this run did not handle it. */
export function secretMoveOf(
  engine: Pick<DeployEngine, 'secretsRun'>,
  producer: string,
  attribute: string | undefined
): SecretMove | undefined {
  const verdict = engine.secretsRun.sentVerdicts.get(producer);
  const proven = provenMoveOf(engine, producer, attribute);
  if (proven !== undefined) return proven;
  return verdict?.keys.get(attribute ?? '') ?? verdict?.rest;
}

/** As `secretMoveOf`, for a reader that is built from the same text as before. */
export function secretRotationOf(
  engine: Pick<DeployEngine, 'secretsRun'>,
  producer: string,
  attribute: string | undefined
): SecretMove | undefined {
  return (
    provenMoveOf(engine, producer, attribute) ??
    engine.secretsRun.sentVerdicts.get(producer)?.rewritten.get(attribute ?? '') ??
    secretMoveOf(engine, producer, attribute)
  );
}

/** The worst of what `source` reads; `undefined` where it reads nothing this run handled. */
export function secretMoveReadBy(
  engine: VerdictEngine,
  source: unknown,
  conditions: Record<string, boolean> | undefined,
  moveOf: typeof secretMoveOf = secretMoveOf
): SecretMove | undefined {
  const moves: SecretMove[] = [];
  let unhandled = false;
  eachAttributeRead(takenFnIfArms(source, conditions ?? {}), (producer, name) => {
    // A handler that ran may return anything.
    const planned = engine.replacementRun.plan?.get(producer);
    const ran = planned !== undefined && planned.changeType !== 'NO_CHANGE';
    const move =
      ran && isCustomResourceType(planned.resourceType)
        ? (provenMoveOf(engine, producer, name) ?? 'moved')
        : moveOf(engine, producer, name);
    if (move === undefined) unhandled = true;
    else moves.push(move);
  });
  const worst = worstMove(moves);
  return moves.length === 0 || (unhandled && worst === 'same') ? undefined : worst;
}

const mayMove = (move: SecretMove | undefined): boolean => move !== undefined && move !== 'same';

/** Whether `source` reads a producer that was sent and may have moved. */
export function readsSentMove(
  engine: Pick<DeployEngine, 'secretsRun' | 'templateParser'>,
  source: unknown,
  conditions: Record<string, boolean> | undefined
): boolean {
  const { sentVerdicts } = engine.secretsRun;
  const sent = new Set(
    [...engine.templateParser.extractReferences(source)].filter(
      (id) => sentVerdicts.get(id)?.sent === true
    )
  );
  if (sent.size === 0) return false;
  const seen = new Set<string>();
  let moved = false;
  eachAttributeRead(takenFnIfArms(source, conditions ?? {}), (id, attribute) => {
    if (!sent.has(id)) return;
    seen.add(id);
    moved ||= mayMove(secretMoveOf(engine, id, attribute));
  });
  return moved || [...sent].some((id) => !seen.has(id) && mayMove(sentVerdicts.get(id)!.rest));
}

/** The resources this run left unsent, with what it knows of them. */
export function unsentProducers(
  engine: Pick<DeployEngine, 'secretsRun'>,
  move: (worst: SecretMove | undefined) => boolean
): string[] {
  return [...engine.secretsRun.sentVerdicts].flatMap(([id, verdict]) =>
    !verdict.sent && move(verdict.rest) ? [id] : []
  );
}

/** How each of `keys` of an update moves, from what its record and AWS prove. */
export function secretMovesOf(
  keys: readonly string[],
  record: ResourceState,
  proofs: {
    /** Left with what AWS holds. */
    kept: ReadonlySet<string>;
    /** Those that two equal masks do not prove unchanged. */
    unproven: ReadonlySet<string>;
    provenSame: ReadonlySet<string>;
    versionMoveOf: (key: string, valueProven?: boolean) => SecretMove;
    movedAsWritten: (key: string) => boolean;
    sameTextAsRecorded: (key: string) => boolean;
    provenMoved: (key: string) => boolean;
  }
): Map<string, SecretMove> {
  return new Map(
    keys.map((key): [string, SecretMove] => {
      if (proofs.kept.has(key)) return [key, 'same'];
      const owed = secretResendOf(record, key)?.move;
      const proven = proofs.provenSame.has(key) && owed === undefined;
      if (proven || !proofs.unproven.has(key)) return [key, proofs.versionMoveOf(key, proven)];
      const moved =
        owed === 'moved' ||
        (proofs.movedAsWritten(key) && !(owed === 'unknown' && proofs.sameTextAsRecorded(key))) ||
        proofs.provenMoved(key);
      return [key, moved ? 'moved' : 'unknown'];
    })
  );
}

/** What the secrets of each moved key did apart from the text it is written from. */
export async function rewrittenMovesOf(
  moves: ReadonlyMap<string, SecretMove>,
  record: ResourceState,
  proofs: {
    /** Unset where the text is the one of before. */
    rotationOf: (key: string) => Promise<SecretMove | undefined>;
    provenMoved: (key: string) => boolean;
    readRotationOf: (key: string) => SecretMove;
  }
): Promise<Map<string, SecretMove>> {
  const rewritten = new Map<string, SecretMove>();
  for (const [key, move] of moves) {
    if (move === 'same' || proofs.provenMoved(key)) continue;
    const rotation = await proofs.rotationOf(key);
    if (rotation === undefined) continue;
    const owed = secretResendOf(record, key)?.move ?? 'same';
    rewritten.set(key, worstMove([rotation, owed, proofs.readRotationOf(key)]));
  }
  return rewritten;
}
