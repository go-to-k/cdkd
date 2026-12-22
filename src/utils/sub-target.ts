/** Check the complete variable first: a binding for X leaves X.Arn a GetAtt, and vice versa. */
export function subTarget(
  placeholder: string,
  variables?: ReadonlySet<string>
): string | undefined {
  if (placeholder.startsWith('!') || variables?.has(placeholder)) return undefined;
  const dot = placeholder.indexOf('.');
  return (dot < 0 ? placeholder : placeholder.slice(0, dot)) || undefined;
}
