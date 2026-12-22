/** Write the marker before either state record and remove it after both. Ids only, never a value. */
import { cdkdRemedy, pasteableCommand, proseQuoted } from '../utils/pasteable-command.js';
import { CdkdError } from '../utils/error-handler.js';
import { markNonRetryable } from '../deployment/retryable-errors.js';
import { safeMsg } from '../utils/display-safe.js';
import { getLogger } from '../utils/logger.js';
import type { S3StateBackend } from './s3-state-backend.js';

export interface RefactorMarkerMove {
  fromStack: string;
  fromRegion: string;
  from: string;
  toStack: string;
  toRegion: string;
  to: string;
  startedAt: number;
}

export function refactorMarkerMovesOf(body: unknown): {
  moves: RefactorMarkerMove[];
  malformed: boolean;
} {
  const raw = (body as { moves?: unknown } | null | undefined)?.moves;
  if (body === null || typeof body !== 'object' || !Array.isArray(raw)) {
    return { moves: [], malformed: true };
  }
  const moves: RefactorMarkerMove[] = [];
  let malformed = false;
  for (const m of raw) {
    if (
      m !== null &&
      typeof m === 'object' &&
      ['fromStack', 'fromRegion', 'from', 'toStack', 'toRegion', 'to'].every(
        (k) => typeof (m as Record<string, unknown>)[k] === 'string'
      )
    ) {
      moves.push(m as RefactorMarkerMove);
    } else {
      malformed = true;
    }
  }
  return { moves, malformed };
}

type MarkerBackend = Pick<S3StateBackend, 'getRefactorMarker' | 'refactorMarkerKey'>;

export type MarkerVerdict =
  | { kind: 'none' }
  | { kind: 'moves'; moves: RefactorMarkerMove[] }
  | { kind: 'malformed'; key: string };

/**
 * AccessDenied means no marker: scoped IAM policies must keep deploying, and a missing key without
 * `s3:ListBucket` is also 403.
 */
export async function readRefactorMarker(backend: Partial<MarkerBackend>): Promise<MarkerVerdict> {
  if (
    typeof backend.getRefactorMarker !== 'function' ||
    typeof backend.refactorMarkerKey !== 'function'
  ) {
    return { kind: 'none' };
  }
  const key = backend.refactorMarkerKey();
  let marker: Awaited<ReturnType<MarkerBackend['getRefactorMarker']>>;
  try {
    marker = await backend.getRefactorMarker();
  } catch (error) {
    const name = (error as { name?: string }).name;
    const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (name === 'AccessDenied' || status === 403) {
      getLogger().debug(
        safeMsg`Refactor marker ${key} is not readable (access denied); treating it as absent, ` +
          'so this run does not check for an unfinished cdkd refactor move.'
      );
      return { kind: 'none' };
    }
    throw error;
  }
  if (marker === null) return { kind: 'none' };
  const { moves, malformed } = refactorMarkerMovesOf(marker.body);
  if (malformed) return { kind: 'malformed', key };
  return moves.length === 0 ? { kind: 'none' } : { kind: 'moves', moves };
}

/**
 * Process-cached, so for previews (`cdkd diff`) only; a command that acts must read under its
 * lock.
 */
const reads = new Map<string, Promise<MarkerVerdict>>();

export function readRefactorMarkerOnce(backend: Partial<MarkerBackend>): Promise<MarkerVerdict> {
  if (typeof backend.refactorMarkerKey !== 'function') return readRefactorMarker(backend);
  const key = backend.refactorMarkerKey();
  let pending = reads.get(key);
  if (pending === undefined) {
    pending = readRefactorMarker(backend);
    reads.set(key, pending);
    pending.catch(() => reads.delete(key));
  }
  return pending;
}

export function resetRefactorMarkerReadsForTest(): void {
  reads.clear();
}

export function markerMovesInvolving(
  verdict: MarkerVerdict,
  stackName: string,
  region: string
): RefactorMarkerMove[] {
  if (verdict.kind !== 'moves') return [];
  return verdict.moves.filter(
    (m) =>
      (m.fromStack === stackName && m.fromRegion === region) ||
      (m.toStack === stackName && m.toRegion === region)
  );
}

export function refactorMarkerRefusalMessage(
  verdict: MarkerVerdict,
  stackName: string,
  region: string,
  command: string
): string | undefined {
  if (verdict.kind === 'malformed') {
    return (
      safeMsg`${command} refused stack ${stackName} (${region}): the cdkd refactor marker ` +
      safeMsg`${verdict.key} cannot be read, so whether a move involving this stack is ` +
      `unfinished is unknown. Inspect it in the state bucket; run ${cdkdRemedy('cdkd refactor')} to finish the ` +
      'moves it lists, or delete it once no move is in progress.'
    );
  }
  const involved = markerMovesInvolving(verdict, stackName, region);
  if (involved.length === 0) return undefined;
  const sources = [...new Set(involved.map((m) => m.fromStack))];
  return (
    safeMsg`${command} refused stack ${stackName} (${region}): a cdkd refactor moving ` +
    safeMsg`${involved.map((m) => `${m.fromStack}.${m.from} -> ${m.toStack}.${m.to}`).join(', ')} ` +
    'did not finish, and acting on this stack now could delete a resource another stack ' +
    'owns or create it a second time. Run ' +
    safeMsg`${proseQuoted(
      pasteableCommand(
        'cdkd refactor',
        sources.map((source) => ({ value: source, hole: 'stack', opts: { patternMatched: true } }))
      ).command
    )} to finish the move, then re-run.`
  );
}

export function refuseRefactorMarker(
  verdict: MarkerVerdict,
  stackName: string,
  region: string,
  command: string
): void {
  const message = refactorMarkerRefusalMessage(verdict, stackName, region, command);
  if (message === undefined) return;
  throw markNonRetryable(new CdkdError(message, 'REFACTOR_UNFINISHED'));
}

type MarkerWriter = Pick<S3StateBackend, 'getRefactorMarker' | 'saveRefactorMarker'>;

/** An unreadable marker must refuse: rewriting it would drop the moves it records. */
export async function updateRefactorMarker(
  backend: MarkerWriter,
  update: (moves: RefactorMarkerMove[]) => RefactorMarkerMove[]
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await backend.getRefactorMarker();
    let moves: RefactorMarkerMove[] = [];
    if (current !== null) {
      const parsed = refactorMarkerMovesOf(current.body);
      if (parsed.malformed) {
        throw new CdkdError(
          'The cdkd refactor marker (_refactor/pending.json under the state prefix) cannot be ' +
            'read, so cdkd refactor will not rewrite it. Inspect it in the state bucket; delete ' +
            'it once no move is in progress.',
          'REFACTOR_REFUSED'
        );
      }
      moves = parsed.moves;
    }
    const outcome = await backend.saveRefactorMarker(
      { moves: update(moves) },
      current === null ? null : current.etag
    );
    if (outcome === 'saved') return;
  }
  throw new CdkdError(
    `The cdkd refactor marker kept changing under concurrent refactors; re-run ${cdkdRemedy('cdkd refactor')}.`,
    'REFACTOR_STATE_CHANGED'
  );
}

export function sameMove(
  a: Pick<RefactorMarkerMove, 'fromStack' | 'fromRegion' | 'from'>,
  b: Pick<RefactorMarkerMove, 'fromStack' | 'fromRegion' | 'from'>
): boolean {
  return a.fromStack === b.fromStack && a.fromRegion === b.fromRegion && a.from === b.from;
}
