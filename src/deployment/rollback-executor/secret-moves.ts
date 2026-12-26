/**
 * How this update may have changed a masked property: `written`, its own text did; `producer`, the
 * text is the same and a resource it reads returned another value; `unknown`, it was sent and
 * nothing proves the value unchanged.
 */
export type JournaledSecretMove = 'written' | 'producer' | 'unknown';
