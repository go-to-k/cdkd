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
  /** For an attribute that names none of `keys`; unset where the resource holds no secret. */
  readonly rest: SecretMove | undefined;
  /** Unset where AWS held every value already, so nothing was sent. */
  readonly sent: boolean;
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
  sent: boolean
): void {
  engine.secretsRun.sentVerdicts.set(logicalId, {
    keys,
    rest: sent && keys.size === 0 ? undefined : worstMove(keys.values()),
    sent,
  });
}

/** Of one attribute of one producer; `undefined` where this run did not handle it. */
export function secretMoveOf(
  engine: Pick<DeployEngine, 'secretsRun'>,
  producer: string,
  attribute: string | undefined
): SecretMove | undefined {
  const verdict = engine.secretsRun.sentVerdicts.get(producer);
  return verdict?.keys.get(attribute ?? '') ?? verdict?.rest;
}

/** The worst of what `source` reads; `undefined` where it reads nothing this run handled. */
export function secretMoveReadBy(
  engine: VerdictEngine,
  source: unknown,
  conditions: Record<string, boolean> | undefined
): SecretMove | undefined {
  const moves: SecretMove[] = [];
  let unhandled = false;
  eachAttributeRead(takenFnIfArms(source, conditions ?? {}), (producer, name) => {
    // A handler that ran may return anything.
    const type = engine.replacementRun.plan?.get(producer)?.resourceType;
    const move =
      type !== undefined && isCustomResourceType(type)
        ? 'moved'
        : secretMoveOf(engine, producer, name);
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
