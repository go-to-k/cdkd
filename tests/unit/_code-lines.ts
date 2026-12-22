import { parseSync } from 'vite-plus';

/**
 * Use a real parser: a hand-rolled stripper reads the `/*` inside a string like 'MyStage/*' as a
 * comment opener.
 */
export function codeLines(text: string, file = 'input.ts'): Array<{ line: number; text: string }> {
  const parsed = parseSync(file, text);
  if (parsed.errors.length > 0) {
    throw new Error(`cannot parse ${file}: ${parsed.errors[0]!.message}`);
  }
  const chunks: string[] = [];
  let at = 0;
  for (const c of [...parsed.comments].sort((x, y) => x.start - y.start)) {
    chunks.push(text.slice(at, c.start), text.slice(c.start, c.end).replace(/[^\n]/g, ' '));
    at = c.end;
  }
  chunks.push(text.slice(at));
  return chunks
    .join('')
    .split('\n')
    .map((t, i) => ({ line: i + 1, text: t }))
    .filter((l) => l.text.trim() !== '');
}
