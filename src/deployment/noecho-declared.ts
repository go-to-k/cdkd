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

export function noEchoParameterNames(template: {
  Parameters?: Readonly<Record<string, unknown>> | undefined;
}): ReadonlySet<string> {
  return new Set(
    Object.entries(template.Parameters ?? {}).flatMap(([name, definition]) =>
      declaresNoEcho(definition) ? [name] : []
    )
  );
}
