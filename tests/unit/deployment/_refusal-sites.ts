import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript-v6';

export interface RefusalSite {
  /** `<file>#<function>`. */
  readonly where: string;
  readonly text: string;
}

type Fn = ts.SignatureDeclaration;

const nameOf = (fn: Fn): string | undefined => {
  if (fn.name !== undefined) return fn.name.getText();
  return ts.isVariableDeclaration(fn.parent) ? fn.parent.name.getText() : undefined;
};

const enclosing = (node: ts.Node): Fn | undefined => {
  for (let at = node.parent; at !== undefined; at = at.parent) {
    if (ts.isFunctionLike(at) && nameOf(at) !== undefined) return at;
  }
  return undefined;
};

function each(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => each(child, visit));
}

interface Parsed {
  readonly file: ts.SourceFile;
  readonly refusals: readonly ts.Node[];
  readonly calls: ReadonlyMap<string, readonly ts.Node[]>;
}

const parsed = new Map<string, Parsed>();

function parse(name: string, text: string): Parsed {
  const key = `${name}\n${text}`;
  const known = parsed.get(key);
  if (known !== undefined) return known;
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const refusals: ts.Node[] = [];
  const calls = new Map<string, ts.Node[]>();
  each(file, (node) => {
    if (ts.isNewExpression(node)) {
      if (node.expression.getText() === 'ResourceUpdateNotSupportedError') refusals.push(node);
    } else if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : node.expression.getText();
      calls.set(callee, [...(calls.get(callee) ?? []), node]);
    }
  });
  const result = { file, refusals, calls };
  parsed.set(key, result);
  return result;
}

/** A file with neither word holds no refusal and calls no shared helper. */
const RELEVANT = /ResourceUpdateNotSupportedError|refuse[A-Z]/;

/**
 * Every place that refuses an update. A helper that only refuses (`refuse*`, one returning `never`,
 * one nested in the update) stands for its callers, so another caller is another site.
 */
export function findRefusalSites(files: ReadonlyMap<string, string>): RefusalSite[] {
  const sources = [...files]
    .filter(([, text]) => RELEVANT.test(text))
    .map(([name, text]) => parse(name, text));
  const callsOf = (name: string, within: readonly Parsed[]): ts.Node[] =>
    within.flatMap(({ calls }) => calls.get(name) ?? []);
  const expand = (node: ts.Node): RefusalSite[] => {
    const file = node.getSourceFile();
    const fn = enclosing(node);
    const name = fn && nameOf(fn);
    if (fn !== undefined && name !== undefined) {
      const shared = /^refuse[A-Z]/.test(name) && enclosing(fn) === undefined;
      const local =
        fn.type?.kind === ts.SyntaxKind.NeverKeyword || enclosing(fn) !== undefined;
      if (shared || local) {
        const callers = callsOf(name, shared ? sources : sources.filter((one) => one.file === file));
        if (callers.length > 0) return callers.flatMap(expand);
      }
    }
    return [
      { where: `${file.fileName}#${name ?? ''}`, text: node.getText().replace(/\s+/g, ' ').slice(0, 160) },
    ];
  };
  return sources.flatMap(({ refusals }) => refusals.flatMap(expand));
}

export function provisioningSources(): Map<string, string> {
  const root = 'src/provisioning';
  return new Map(
    readdirSync(root, { recursive: true })
      .map(String)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.generated.ts'))
      .sort()
      .map((name) => [name.replaceAll('\\', '/'), readFileSync(join(root, name), 'utf8')])
  );
}
