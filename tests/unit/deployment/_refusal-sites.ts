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

/**
 * Every place that refuses an update. A helper that only refuses (`refuse*`, one returning `never`,
 * one nested in the update) stands for its callers, so another caller is another site.
 */
export function findRefusalSites(files: ReadonlyMap<string, string>): RefusalSite[] {
  const sources = [...files].map(([name, text]) =>
    ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  );
  const callsOf = (name: string, within: readonly ts.SourceFile[]): ts.Node[] => {
    const calls: ts.Node[] = [];
    for (const source of within) {
      each(source, (node) => {
        if (!ts.isCallExpression(node)) return;
        const callee = ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : node.expression.getText();
        if (callee === name) calls.push(node);
      });
    }
    return calls;
  };
  const expand = (node: ts.Node): RefusalSite[] => {
    const file = node.getSourceFile();
    const fn = enclosing(node);
    const name = fn && nameOf(fn);
    if (fn !== undefined && name !== undefined) {
      const shared = /^refuse[A-Z]/.test(name) && enclosing(fn) === undefined;
      const local =
        fn.type?.kind === ts.SyntaxKind.NeverKeyword || enclosing(fn) !== undefined;
      if (shared || local) {
        const callers = callsOf(name, shared ? sources : [file]);
        if (callers.length > 0) return callers.flatMap(expand);
      }
    }
    return [
      { where: `${file.fileName}#${name ?? ''}`, text: node.getText().replace(/\s+/g, ' ').slice(0, 160) },
    ];
  };
  const sites: RefusalSite[] = [];
  for (const source of sources) {
    each(source, (node) => {
      if (
        ts.isNewExpression(node) &&
        node.expression.getText() === 'ResourceUpdateNotSupportedError'
      ) {
        sites.push(...expand(node));
      }
    });
  }
  return sites;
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
