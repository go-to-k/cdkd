/**
 * Exactly these two spellings: widening (e.g. "True") would compare unmasked records against
 * `***`, even forcing a replacement.
 */
export function isNoEchoDeclared(noEcho: unknown): boolean {
  return noEcho === true || noEcho === 'true';
}

export function declaresNoEcho(definition: unknown): boolean {
  return (
    definition !== null &&
    typeof definition === 'object' &&
    isNoEchoDeclared((definition as { NoEcho?: unknown }).NoEcho)
  );
}
