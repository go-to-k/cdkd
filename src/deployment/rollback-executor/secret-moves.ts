/**
 * How this update may have changed a masked property: `written`, its own text did; `producer`, the
 * text is the same and a resource it reads returned another value; `unknown`, it was sent and
 * nothing proves the value unchanged.
 */
export type JournaledSecretMove = 'written' | 'producer' | 'unknown';

interface JournaledMoves {
  readonly secretMoves?: Readonly<Record<string, JournaledSecretMove>> | undefined;
}

/** Those that two equal records do not show. */
export function hiddenMovesOf(op: JournaledMoves): Array<[string, JournaledSecretMove]> {
  return Object.entries(op.secretMoves ?? {}).filter(([, how]) => how !== 'written');
}
