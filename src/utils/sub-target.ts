/**
 * The logical ID in a Sub placeholder, before classifying it as a resource,
 * parameter or pseudo parameter. Like resolveSub, check the complete variable
 * first: a binding for X leaves X.Arn as a GetAtt, and vice versa.
 */
export function subTarget(
  placeholder: string,
  variables?: ReadonlySet<string>
): string | undefined {
  if (placeholder.startsWith('!') || variables?.has(placeholder)) return undefined;
  const dot = placeholder.indexOf('.');
  return (dot < 0 ? placeholder : placeholder.slice(0, dot)) || undefined;
}
