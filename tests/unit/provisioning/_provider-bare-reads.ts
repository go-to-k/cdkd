/**
 * Finds the status reads a waiting loop sends with nothing to read them again: a failure of one
 * ends the wait. Follows helpers and callbacks; reads are recognised by their command's name.
 */
import ts from 'typescript-v6';
import type { Fn, ProviderWalk } from './_provider-wait-walk.js';

/** The read helpers of `status-read-again.ts`, or a predicate built on them. */
const READS_AGAIN =
  /\b(reads\s*\.(?:next|answer)|readsStatusAgain|isTransientReadFailure(?:ByName)?|isTransientRead|isTransientPollFailure|isTransientFailure|isTransientFsxError|isTransientTagFailure|\w+ForPoll)\(/;
const READ_COMMAND = /^(Describe|Get|List|Head|BatchGet|Search|Lookup)\w*Command$/;
/** Turn a failed read into an error of their own, so no `catch` shows it is bare. */
const CONVERTED_READ = /^readRequired$/;
const PAUSE = /sleep|pause|backoff|wait|setTimeout/i;

const isFn = (n: ts.Node): n is Fn => ts.isFunctionLike(n) && 'body' in n && n.body !== undefined;
const calleeName = (call: ts.CallExpression): ts.Identifier | undefined => {
  let e: ts.Expression = call.expression;
  // `helper.call(this, ...)` and `(helper<T>).call(this, ...)`.
  if (ts.isPropertyAccessExpression(e) && e.name.text === 'call') e = e.expression;
  while (ts.isParenthesizedExpression(e) || ts.isExpressionWithTypeArguments(e)) e = e.expression;
  if (ts.isPropertyAccessExpression(e)) return ts.isIdentifier(e.name) ? e.name : undefined;
  return ts.isIdentifier(e) ? e : undefined;
};
const viaCall = (call: ts.CallExpression): boolean =>
  ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'call';

/** An absence or an interrupt ends the wait however often AWS is asked. */
const ENDS_THE_WAIT = /NotFound|NoSuch|Interrupted/;

/** Whether a `catch` can throw on a failure that says nothing of the resource. */
function leaves(n: ts.Node, checker: ts.TypeChecker): boolean {
  if (ts.isIfStatement(n) && ENDS_THE_WAIT.test(n.expression.getText())) {
    return n.elseStatement !== undefined && leaves(n.elseStatement, checker);
  }
  if (ts.isThrowStatement(n)) return true;
  if (ts.isCallExpression(n) && checker.getTypeAtLocation(n).flags & ts.TypeFlags.Never) return true;
  return ts.forEachChild(n, (child) => leaves(child, checker)) ?? false;
}

/** Whether a failure at `n` is read again, or never leaves its `catch`, within `fn`. */
function covered(n: ts.Node, fn: Fn, checker: ts.TypeChecker): boolean {
  for (let at = n; at !== fn && at.parent; at = at.parent) {
    const up = at.parent;
    if (ts.isCallExpression(up) && up.expression !== at) {
      if (/^(reads\s*\.(?:next|answer)|withRetry)$/.test(up.expression.getText())) return true;
    }
    if (ts.isPropertyAccessExpression(up) && up.name.text === 'catch') return true;
    if (ts.isTryStatement(up) && up.tryBlock === at && up.catchClause) {
      const caught = up.catchClause.block;
      if (READS_AGAIN.test(caught.getText()) || !leaves(caught, checker)) return true;
    }
  }
  return false;
}

export function bareReads(walk: ProviderWalk): Map<string, string[]> {
  /** The parameter, as `index` or `index.member`, that `name` calls or passes on. */
  const parameterOf = (name: ts.Expression, fn: Fn): string | undefined => {
    const root = ts.isPropertyAccessExpression(name) ? name.expression : name;
    if (!ts.isIdentifier(root)) return undefined;
    const member = ts.isPropertyAccessExpression(name) ? `.${name.name.text}` : '';
    let d: ts.Node | undefined = walk.checker.getSymbolAtLocation(root)?.declarations?.[0];
    let key = member;
    if (d && ts.isBindingElement(d)) {
      key = `.${(d.propertyName ?? d.name).getText()}${member}`;
      d = d.parent.parent;
    }
    const index = d && ts.isParameter(d) ? realParameters(fn).indexOf(d) : -1;
    return index < 0 ? undefined : `${index}${key}`;
  };
  const realParameters = (fn: Fn): ts.ParameterDeclaration[] =>
    fn.parameters.filter((p) => p.name.getText() !== 'this');
  const argumentsOf = (call: ts.CallExpression): [key: string, value: ts.Expression][] =>
    call.arguments.slice(viaCall(call) ? 1 : 0).flatMap((arg, i) =>
      ts.isObjectLiteralExpression(arg)
        ? arg.properties.flatMap((p): [string, ts.Expression][] =>
            ts.isPropertyAssignment(p)
              ? [[`${i}.${p.name.getText()}`, p.initializer]]
              : ts.isShorthandPropertyAssignment(p)
                ? [[`${i}.${p.name.text}`, p.name]]
                : ts.isMethodDeclaration(p)
                  ? [[`${i}.${p.name.getText()}`, p as unknown as ts.Expression]]
                  : []
          )
        : [[`${i}`, arg] as [string, ts.Expression]]
    );

  interface Uses {
    /** Reads whose failure leaves the function. */
    reads: string[];
    /** Those sent from a loop that pauses. */
    looped: string[];
    /** Callbacks whose failure leaves the function, and those a loop that pauses calls. */
    calls: Set<string>;
    polls: Set<string>;
  }
  /** The commands themselves, without the helpers they go through. */
  const commandsOf = (reads: readonly string[]): string[] => [
    ...new Set(reads.map((read) => read.replace(/^.*: /, ''))),
  ];
  const memo = new Map<Fn, Uses>();
  const usesOf = (fn: Fn): Uses => {
    const known = memo.get(fn);
    if (known) return known;
    const uses: Uses = { reads: [], looped: [], calls: new Set(), polls: new Set() };
    memo.set(fn, uses);
    const add = (at: ts.Node, looped: boolean, names: readonly string[]): void => {
      if (names.length === 0 || covered(at, fn, walk.checker)) return;
      uses.reads.push(...names);
      if (looped) uses.looped.push(...names);
    };
    const callback = (at: ts.Node, looped: boolean, key: string): void => {
      if (covered(at, fn, walk.checker)) return;
      uses.calls.add(key);
      if (looped) uses.polls.add(key);
    };
    const functionsIn = (e: ts.Expression): Fn[] => {
      if (isFn(e)) return [e];
      return ts.isIdentifier(e) ? walk.functionsOf(e) : [];
    };
    const visit = (n: ts.Node, looped: boolean): void => {
      if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
      // A named local function counts where it is called.
      if (isFn(n) && n !== fn && !ts.isCallExpression(n.parent)) return;
      if (ts.isNewExpression(n) && READ_COMMAND.test(n.expression.getText())) {
        add(n, looped, [n.expression.getText()]);
      }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const command = n.arguments[0];
        if (n.expression.name.text === 'send' && command && !ts.isNewExpression(command)) {
          const type = walk.checker.getTypeAtLocation(command).symbol?.name ?? 'unnamed';
          if (!isFn(command) && (READ_COMMAND.test(type) || !/Command$/.test(type))) {
            add(n, looped, [READ_COMMAND.test(type) ? type : 'a command it cannot name']);
          }
        }
      }
      const inner = looped || (ts.isIterationStatement(n, false) && polls(n));
      if (ts.isCallExpression(n)) {
        const name = calleeName(n);
        const targets = name ? walk.functionsOf(name) : [];
        const own = parameterOf(n.expression, fn);
        if (own !== undefined) callback(n, looped, own);
        if (name && (/^paginate[A-Z]/.test(name.text) || CONVERTED_READ.test(name.text))) add(n, looped, [name.text]);
        for (const target of targets) {
          const callee = usesOf(target);
          add(n, looped, commandsOf(callee.reads).map((read) => `${name!.text}: ${read}`));
          for (const [key, value] of argumentsOf(n)) {
            const called = [...callee.calls].filter((k) => k === key || k.startsWith(`${key}.`));
            for (const k of called) {
              const polled = callee.polls.has(k) && name!.text !== 'withRetry';
              for (const given of k === key ? functionsIn(value) : []) {
                const sent = commandsOf(usesOf(given).reads);
                add(n, looped || polled, sent.map((read) => `${name!.text}: ${read}`));
              }
              const passed = parameterOf(value, fn);
              if (passed !== undefined) {
                callback(n, looped || polled, `${passed}${k.slice(key.length)}`);
              }
            }
          }
        }
        if (targets.length > 0) {
          // The callee decides what becomes of a callback; other arguments run here.
          visit(n.expression, looped);
          for (const [, value] of argumentsOf(n)) if (!isFn(value)) visit(value, looped);
          return;
        }
      }
      ts.forEachChild(n, (child) => visit(child, inner));
    };
    visit(fn.body, false);
    return uses;
  };
  const polls = (loop: ts.IterationStatement): boolean => {
    // A loop over a list visits its entries; it polls only when it pauses itself.
    const pause = ts.isForOfStatement(loop) || ts.isForInStatement(loop) ? /sleep|pause/i : PAUSE;
    let found = false;
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && pause.test(calleeName(n)?.text ?? '')) found = true;
      if (!found && !(isFn(n) && !ts.isCallExpression(n.parent))) ts.forEachChild(n, visit);
    };
    ts.forEachChild(loop, visit);
    return found;
  };

  const bare = new Map<string, string[]>();
  for (const { seen } of walk.types.values()) {
    for (const fn of seen) {
      const { looped } = usesOf(fn);
      if (looped.length > 0) bare.set(walk.keyOf(fn), [...looped].sort());
    }
  }
  return bare;
}
