const VARIABLE = /^CdkdJsonText([1-9]\d*)$/;

/**
 * An intrinsic whose value `Fn::ToJsonString` places inside a JSON string, `depth` documents deep.
 * The transform writes the text around it, so the deploy escapes the value: the variable's name
 * says so, in a shape every reader of a template knows.
 */
export function jsonTextNode(node: unknown, depth: number): Record<string, unknown> {
  const variable = `CdkdJsonText${depth}`;
  return { 'Fn::Sub': [`\${${variable}}`, { [variable]: node }] };
}

/** How many times the value of an `Fn::Sub` variable is escaped; `0` for any other variable. */
export function jsonTextDepth(variable: string): number {
  return Number(VARIABLE.exec(variable)?.[1] ?? 0);
}

export function escapeJsonText(text: string, depth: number): string {
  let escaped = text;
  for (let i = 0; i < depth; i++) escaped = JSON.stringify(escaped).slice(1, -1);
  return escaped;
}
