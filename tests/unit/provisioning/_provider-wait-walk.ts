/** Walks the registered providers for every function a lifecycle method reaches that sleeps or polls. */
import { relative, resolve } from 'node:path';
import ts from 'typescript-v6';

/** Classed at each function that calls them, since the caller decides what they repeat. */
const RETRY_HELPERS = new Set(['withRetry', 'withGuardReadRetry', 'withDependencyViolationRetry']);

export const ROOT = resolve(__dirname, '../../..');
export type Fn = ts.FunctionLikeDeclaration & { body: ts.Node };

const nameOf = (fn: Fn): string => {
  const named = fn.name ?? (fn.parent as { name?: ts.Node }).name;
  return named?.getText() ?? '?';
};
const inLoop = (n: ts.Node, fn: Fn): boolean => {
  for (let up = n.parent; up && up !== fn; up = up.parent) {
    if (ts.isIterationStatement(up, false)) return true;
  }
  return false;
};
const inPackages = (d: ts.Node): boolean => d.getSourceFile().fileName.includes('node_modules');

export interface Reached {
  /** Functions holding a sleep or a poll, by `file#name`. */
  readonly waits: Map<string, Fn>;
  /** Functions whose loop pauses through another function that sleeps, by `file#name`. */
  readonly loops: Map<string, Fn>;
  readonly calls: Set<string>;
}

/**
 * What each registered type's `methods` reach. `skip` leaves a type out; `unregistered` adds
 * provider classes by name, with the file under `src/provisioning` that declares them.
 */
export function reachedWaits(
  methods: readonly string[],
  skip: ReadonlySet<string> = new Set(),
  unregistered: Readonly<Record<string, string>> = {}
): Map<string, Reached> {
  const entry = resolve(ROOT, 'src/provisioning/register-providers.ts');
  const config = ts.getParsedCommandLineOfConfigFile(
    resolve(ROOT, 'tsconfig.json'),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined }
  );
  const program = ts.createProgram([entry], { ...config!.options, noEmit: true });
  const checker = program.getTypeChecker();
  const real = (s: ts.Symbol | undefined): ts.Symbol | undefined =>
    s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;

  const functionOf = (d: ts.Node): Fn | undefined => {
    const through = (s: ts.Symbol | undefined): Fn | undefined =>
      real(s)?.declarations?.map(functionOf).find(Boolean);
    if (ts.isShorthandPropertyAssignment(d)) {
      return through(checker.getShorthandAssignmentValueSymbol(d));
    }
    if ((ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) && d.body) return d as Fn;
    if (ts.isPropertyAssignment(d) && ts.isIdentifier(d.initializer)) {
      return through(checker.getSymbolAtLocation(d.initializer));
    }
    if (
      (ts.isVariableDeclaration(d) || ts.isPropertyDeclaration(d) || ts.isPropertyAssignment(d)) &&
      d.initializer &&
      (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
    ) {
      return d.initializer as Fn;
    }
    return undefined;
  };

  const classOf = (provider: ts.Expression): ts.ClassDeclaration | undefined =>
    checker.getTypeAtLocation(provider).symbol?.declarations?.find(ts.isClassDeclaration);

  const methodOf = (start: ts.ClassDeclaration | undefined, method: string): Fn => {
    let cls = start;
    while (cls) {
      const own = cls.members.find(
        (m) => ts.isMethodDeclaration(m) && m.body && m.name.getText() === method
      );
      if (own) return own as Fn;
      const base = cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword);
      cls = base
        ? real(checker.getSymbolAtLocation(base.types[0]!.expression))?.declarations?.find(
            ts.isClassDeclaration
          )
        : undefined;
    }
    throw new Error(`no ${method}() found for ${start?.name?.text}`);
  };

  const scan = (type: string, starts: Fn[]): Reached => {
    const seen = new Set<Fn>(starts);
    const queue = [...starts];
    const waits = new Map<string, Fn>();
    const looped: [caller: Fn, callee: Fn][] = [];
    const keyOf = (fn: Fn): string =>
      `${relative(resolve(ROOT, 'src/provisioning'), fn.getSourceFile().fileName)}#${nameOf(fn)}`;
    const visitIn = (fn: Fn) => {
      const hit = (): void => {
        waits.set(keyOf(fn), fn);
      };
      const visit = (n: ts.Node): void => {
        if (ts.isTypeNode(n)) return;
        if (ts.isSwitchStatement(n)) {
          const clauses = n.caseBlock.clauses;
          const labelled = (c: ts.CaseOrDefaultClause, want: (text: string) => boolean): boolean =>
            ts.isCaseClause(c) && ts.isStringLiteral(c.expression) && want(c.expression.text);
          if (clauses.some((c) => labelled(c, (text) => text.startsWith('AWS::')))) {
            let i = clauses.findIndex((c) => labelled(c, (text) => text === type));
            if (i < 0) i = clauses.findIndex(ts.isDefaultClause);
            for (; i >= 0 && i < clauses.length; i++) {
              clauses[i]!.statements.forEach(visit);
              if (clauses[i]!.statements.length > 0) break;
            }
            return;
          }
        }
        if (ts.isIdentifier(n)) {
          const parent = n.parent as ts.Node & { name?: ts.Node };
          const shorthand = ts.isShorthandPropertyAssignment(parent);
          if (parent.name !== n || ts.isPropertyAccessExpression(parent) || shorthand) {
            const symbol = real(
              shorthand
                ? checker.getShorthandAssignmentValueSymbol(parent)
                : checker.getSymbolAtLocation(n)
            );
            const declared = symbol?.declarations ?? [];
            const called = ts.isCallExpression(parent.name === n ? parent.parent : parent);
            if (RETRY_HELPERS.has(n.text)) {
              if (called) hit();
            } else if (n.text === 'setTimeout' || n.text === 'deadlineSleep') hit();
            else if (/^waitUntil/.test(n.text) && declared[0] && inPackages(declared[0])) hit();
            else if (/sleep/i.test(n.text) && !/budget/i.test(n.text) && called) {
              if (declared.some((d) => !inPackages(d))) hit();
            } else {
              for (const d of declared) {
                const next = inPackages(d) ? undefined : functionOf(d);
                if (next && called && inLoop(n, fn)) looped.push([fn, next]);
                if (next && !/sleep/i.test(nameOf(next)) && !seen.has(next)) {
                  seen.add(next);
                  queue.push(next);
                }
              }
            }
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(fn.body);
    };
    for (let fn = queue.shift(); fn; fn = queue.shift()) visitIn(fn);
    const waiting = new Set(waits.values());
    const loops = new Map(
      looped.filter(([, callee]) => waiting.has(callee)).map(([fn]) => [keyOf(fn), fn])
    );
    return { waits, loops, calls: new Set([...seen].map(nameOf)) };
  };

  const found = new Map<string, Reached>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'register' &&
      n.arguments[0] &&
      ts.isStringLiteral(n.arguments[0])
    ) {
      const type = n.arguments[0].text;
      if (!skip.has(type)) {
        const provider = classOf(n.arguments[1]!);
        found.set(type, scan(type, methods.map((method) => methodOf(provider, method))));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(program.getSourceFile(entry)!);
  for (const [name, file] of Object.entries(unregistered)) {
    const cls = program
      .getSourceFile(resolve(ROOT, 'src/provisioning', file))
      ?.statements.filter(ts.isClassDeclaration)
      .find((c) => c.name?.text === name);
    found.set(name, scan(name, methods.map((method) => methodOf(cls, method))));
  }
  return found;
}
