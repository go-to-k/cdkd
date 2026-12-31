/** `-` cannot stand in the name of an `Fn::Sub` variable CloudFormation accepts. */
const VARIABLE = /^cdkd-json-text:([1-9])$/;

/** An escape doubles each backslash before it, so the text grows exponentially with the depth. */
export const MAX_JSON_TEXT_DEPTH = 9;

/**
 * An intrinsic whose value `Fn::ToJsonString` places inside a JSON string, `depth` documents deep.
 * The transform writes the text around it, so the deploy escapes the value: the variable's name
 * says so, in a shape every reader of a template knows.
 */
export function jsonTextNode(node: unknown, depth: number): Record<string, unknown> {
  const variable = `cdkd-json-text:${depth}`;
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

/** The text an evaluator of `Fn::Sub` writes for the value of `variable`. */
export function subVariableText(variable: string, value: string): string {
  return escapeJsonText(value, jsonTextDepth(variable));
}

/** Whether `template` holds a node only cdkd's own deploy escapes. */
export function holdsJsonTextNode(template: unknown): boolean {
  if (template === null || typeof template !== 'object') return false;
  if (Array.isArray(template)) return template.some(holdsJsonTextNode);
  return Object.entries(template).some(
    ([key, value]) => jsonTextDepth(key) > 0 || holdsJsonTextNode(value)
  );
}

export function isJsonDocument(text: string): boolean {
  const head = text.trimStart()[0];
  if (head !== '{' && head !== '[') return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether filling the references `document` holds wrote a character JSON must escape. Such a
 * document does not say whether its writer escaped the value.
 */
export function filledUnescaped(document: string, filled: string): boolean {
  if (document === filled) return false;
  // eslint-disable-next-line no-control-regex
  const special = (text: string): number => text.match(/["\\\u0000-\u001f]/g)?.length ?? 0;
  return special(document) !== special(filled) && isJsonDocument(document);
}
