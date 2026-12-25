/**
 * How this update may have changed a masked property: `written`, its own text did; `producer`, the
 * text is the same and a resource it reads returned another value; `unknown`, it was sent and
 * nothing proves the value unchanged.
 */
export type JournaledSecretMove = 'written' | 'producer' | 'unknown';

interface JournaledMoves {
  readonly secretMoves?: Readonly<Record<string, JournaledSecretMove>> | undefined;
}

/** The properties whose earlier value differs; `undefined` for a journal of an older cdkd. */
export function movedKeysOf(op: JournaledMoves): string[] | undefined {
  if (op.secretMoves === undefined) return undefined;
  return Object.entries(op.secretMoves).flatMap(([key, how]) => (how === 'unknown' ? [] : [key]));
}

/** Those that two equal records do not show. */
export function hiddenMovesOf(op: JournaledMoves): Array<[string, JournaledSecretMove]> {
  return Object.entries(op.secretMoves ?? {}).filter(([, how]) => how !== 'written');
}
