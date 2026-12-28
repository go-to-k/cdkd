/** Check the complete variable first: a binding for X leaves X.Arn a GetAtt, and vice versa. */
export function subTarget(
  placeholder: string,
  variables?: ReadonlySet<string>
): string | undefined {
  if (placeholder.startsWith('!') || variables?.has(placeholder)) return undefined;
  const dot = placeholder.indexOf('.');
  return (dot < 0 ? placeholder : placeholder.slice(0, dot)) || undefined;
}

/** Every name the text of an `Fn::Sub` reads, but not its own variables. */
export function subTargets(
  text: string,
  localVariables: ReadonlySet<string>,
  out: Set<string>
): void {
  for (const match of text.matchAll(/\$\{([^}]*)\}/g)) {
    const inner = match[1] ?? '';
    const name = subTarget(inner, localVariables)?.trim();
    if (name) out.add(name);
  }
}
