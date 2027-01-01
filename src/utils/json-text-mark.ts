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

/** What an `Fn::Sub` variable stands for, with the literal pieces `piecesOf` knows escaped. */
export function subVariableNode(
  variables: unknown,
  variable: string,
  piecesOf: (node: unknown) => readonly string[] | undefined
): unknown {
  const known = typeof variables === 'object' && variables !== null && !Array.isArray(variables);
  if (!known || !Object.hasOwn(variables, variable)) return { Ref: variable };
  const node = (variables as Record<string, unknown>)[variable];
  const pieces = piecesOf(node);
  if (pieces === undefined) return node;
  const parts = pieces.flatMap((piece, at) => [
    ...(at === 0 ? [] : [{ Ref: variable }]),
    subVariableText(variable, piece),
  ]);
  return { 'Fn::Join': ['', parts] };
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

/** Each JSON object or array `text` holds, itself included, but none inside another one. */
export function jsonDocumentsIn(text: string): string[] {
  const found: string[] = [];
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '{' && text[start] !== '[') continue;
    const document = text.slice(start, closingAt(text, start) + 1);
    if (!isJsonDocument(document)) continue;
    found.push(document);
    start += document.length - 1;
  }
  return found;
}

/** Where the bracket at `start` closes, brackets inside JSON strings apart. */
function closingAt(text: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (quoted && c === '\\') i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '{' || c === '[')) depth++;
    else if (!quoted && (c === '}' || c === ']') && --depth === 0) return i;
  }
  return -1;
}

/**
 * Whether filling the references `text` holds wrote a character JSON must escape into a JSON
 * document there. Such a document does not say whether its writer escaped the value.
 */
export function filledUnescaped(text: string, filled: string): boolean {
  if (text === filled) return false;
  // eslint-disable-next-line no-control-regex
  const special = (s: string): number => s.match(/["\\\u0000-\u001f]/g)?.length ?? 0;
  return (
    special(text) !== special(filled) &&
    jsonDocumentsIn(text).some((document) => document.includes('{{resolve:'))
  );
}
