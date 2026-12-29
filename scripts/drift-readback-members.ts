/**
 * Which members a provider's `readCurrentState` can put into the bag it returns, below the top
 * level. An abstract run of the read: an object it builds gives its keys, an SDK answer gives the
 * members of its type, and what the run cannot follow is `opaque`, never "left out". It does not see
 * a read that runs only under a condition, a `delete` on a copy, a typed list that is never filled, a
 * member lost when its holder is assigned again, or what `canonicalizeDrift*` drops.
 */
import ts from 'typescript-v6';
import { branchReach, endsClause, isResourceTypeOperand } from './gen-update-path-coverage.ts';

/** What an expression can hold. List elements are not told apart from their list. */
interface Shape {
  members: Map<string, Shape>;
  /** SDK types, looked into only when a member is asked for. */
  types: Set<ts.Type>;
  /** String literals it can be. */
  texts: Set<string>;
  closures: Set<{ fn: Fn; env: Env }>;
  /** The elements in order, where the code spells them all. */
  items?: Shape[] | undefined;
  opaque: Set<string>;
  /** Keys were respelled between `camelCase` and `PascalCase`. */
  respelled: boolean;
}
type Env = ReadonlyMap<ts.Node, Shape>;
type Fn = ts.FunctionLikeDeclaration;
interface Call {
  fn: Fn;
  env: Env;
  args: readonly ts.Expression[];
}

const EMPTY_ENV: Env = new Map();
const empty = (): Shape => ({
  members: new Map(),
  types: new Set(),
  texts: new Set(),
  closures: new Set(),
  opaque: new Set(),
  respelled: false,
});
const opaque = (why: string): Shape => ({ ...empty(), opaque: new Set([why]) });
const isBare = (s: Shape): boolean =>
  s.members.size + s.types.size + s.texts.size + s.closures.size + s.opaque.size === 0;

function merge(into: Shape, from: Shape): Shape {
  if (into === from) return into;
  if (into.items === undefined && isBare(into)) into.items = from.items;
  else if (!isBare(from)) into.items = undefined;
  for (const [name, member] of from.members) {
    const held = into.members.get(name);
    if (held) merge(held, member);
    else into.members.set(name, merge(empty(), member));
  }
  for (const key of ['types', 'texts', 'closures', 'opaque'] as const) {
    for (const one of from[key]) (into[key] as Set<unknown>).add(one);
  }
  into.respelled ||= from.respelled;
  return into;
}
const union = (...shapes: readonly Shape[]): Shape => shapes.reduce(merge, empty());

function bare(e: ts.Node): ts.Expression {
  let at = e as ts.Expression;
  while (
    ts.isParenthesizedExpression(at) ||
    ts.isAsExpression(at) ||
    ts.isNonNullExpression(at) ||
    ts.isAwaitExpression(at) ||
    ts.isSatisfiesExpression(at) ||
    ts.isSpreadElement(at)
  ) {
    at = at.expression;
  }
  return at;
}

const isAssignment = (n: ts.Node): n is ts.BinaryExpression =>
  ts.isBinaryExpression(n) &&
  n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
  n.operatorToken.kind <= ts.SyntaxKind.LastAssignment;

/** Calls that give a list or a map back with the same members. */
const SAME = new Set(
  'filter sort slice reverse toSorted toReversed concat find findLast at flat values pop shift splice'.split(' ')
);
const lower = (name: string): string => name.charAt(0).toLowerCase() + name.slice(1);

export interface ProviderType {
  readonly file: string;
  readonly className: string;
  readonly companionFiles: readonly string[];
  readonly type: string;
}

export type MemberVerdict =
  | { readonly status: 'read' | 'left' }
  | { readonly status: 'undecided'; readonly why: string };

export class ReadMembers {
  private readonly program: ts.Program;
  private readonly checker: ts.TypeChecker;
  private resourceType = '';
  private companions: ReadonlyMap<string, Fn> = new Map();
  private returned = new Map<string, Shape>();
  private held = new Map<string, Shape>();
  private nodes = new Map<ts.Node, readonly ts.Node[]>();
  private readonly running = new Set<Fn>();
  private readonly open = new Map<ts.Node, Shape>();
  private readonly ids = new WeakMap<object, number>();
  private lastId = 0;

  constructor(program: ts.Program) {
    this.program = program;
    this.checker = program.getTypeChecker();
  }

  /** Looks at one type of a provider class from here on. */
  private enter({ file, className, companionFiles, type }: ProviderType): (name: string) => Fn | undefined {
    this.resourceType = type;
    this.returned = new Map();
    this.held = new Map();
    this.nodes = new Map();
    const companions = new Map<string, Fn>();
    for (const one of companionFiles) {
      for (const st of this.program.getSourceFile(one)?.statements ?? []) {
        if (ts.isFunctionDeclaration(st) && st.name && st.body && st.parameters[0]?.name.getText() === 'this') {
          companions.set(st.name.text, st);
        }
      }
    }
    this.companions = companions;
    const cls = this.program
      .getSourceFile(file)
      ?.statements.find((st) => ts.isClassDeclaration(st) && st.name?.text === className);
    const own = cls ? this.checker.getPropertiesOfType(this.checker.getTypeAtLocation(cls)) : [];
    return (name) =>
      this.functionAt(own.find((one) => one.name === name)?.valueDeclaration) ?? companions.get(name);
  }

  /** The bag `readCurrentState` returns for the type. */
  bagOf(of: ProviderType): Shape {
    const entry = this.enter(of)('readCurrentState');
    if (!entry) throw new Error(`${of.type}: no readCurrentState in ${of.file}`);
    return this.returnsOf(entry, EMPTY_ENV);
  }

  verdict(bag: Shape, path: readonly string[]): MemberVerdict {
    let at = bag;
    // A write under a key the scan cannot name may replace anything below the holder.
    const unknown = new Set<string>();
    for (const [i, name] of path.entries()) {
      for (const why of at.opaque) unknown.add(why);
      const next = this.member(at, name);
      if (next) {
        at = next;
        continue;
      }
      // Nothing seen at all is a hole in this scan, not an answer about the read.
      if (unknown.size === 0 && at.members.size + at.types.size > 0) return { status: 'left' };
      const why = [...unknown].sort().slice(0, 2).join('; ') || 'nothing seen';
      return { status: 'undecided', why: `${path.slice(0, i).join('.') || 'the bag'}: ${why}` };
    }
    return { status: 'read' };
  }

  private id(o: object): number {
    let id = this.ids.get(o);
    if (id === undefined) this.ids.set(o, (id = ++this.lastId));
    return id;
  }

  private key(n: ts.Node, env: Env): string {
    return [n, ...[...env].flat()].map((o) => this.id(o)).join();
  }

  private member(s: Shape, name: string): Shape | undefined {
    const out = empty();
    let found = false;
    const is = (other: string): boolean =>
      other === name || (s.respelled && lower(other) === lower(name));
    for (const [other, held] of s.members) {
      if (!is(other)) continue;
      found = true;
      merge(out, held);
    }
    for (const type of s.types) {
      for (const prop of this.checker.getPropertiesOfType(type)) {
        if (!is(prop.name)) continue;
        found = true;
        merge(out, this.ofType(this.checker.getTypeOfSymbol(prop), 'open type'));
      }
    }
    out.respelled ||= s.respelled;
    return found ? out : undefined;
  }

  /** The object types in a type, looking through lists, unions, promises and maps. */
  private objectsIn(type: ts.Type, depth = 0): ts.Type[] {
    if (depth > 8) return [];
    const inner = (t: ts.Type): ts.Type[] => this.objectsIn(t, depth + 1);
    const t = this.checker.getNonNullableType(this.checker.getAwaitedType(type) ?? type);
    if (t.isUnion()) return t.types.flatMap(inner);
    if (this.checker.isArrayType(t) || this.checker.isTupleType(t)) {
      return this.checker.getTypeArguments(t as ts.TypeReference).flatMap(inner);
    }
    return [t];
  }

  private ofType(type: ts.Type, why: string): Shape {
    const out = empty();
    const { Any, Unknown, Object: Obj, Intersection, TypeParameter, NonPrimitive } = ts.TypeFlags;
    for (const t of this.objectsIn(type)) {
      if (t.flags & (Obj | Intersection)) {
        const isBuiltIn = t.symbol?.declarations?.some((d) =>
          this.program.isSourceFileDefaultLibrary(d.getSourceFile())
        );
        const values = this.checker.getIndexTypeOfType(t, ts.IndexKind.String);
        const isMap = values && !(values.flags & (Any | Unknown));
        if ((this.checker.getPropertiesOfType(t).length > 0 || isMap) && !isBuiltIn) out.types.add(t);
        else if (!isBuiltIn || t.symbol?.name !== 'Date') out.opaque.add(why);
      } else if (t.flags & (Any | Unknown | TypeParameter | NonPrimitive)) out.opaque.add(why);
      else if (t.isStringLiteral()) out.texts.add(t.value);
    }
    return out;
  }

  private byType(e: ts.Node, why = e.getText().slice(0, 40).replace(/\s+/g, ' ')): Shape {
    return this.ofType(this.checker.getTypeAtLocation(e), why);
  }

  private declarationOf(e: ts.Node): ts.Node | undefined {
    let symbol = this.checker.getSymbolAtLocation(e);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = this.checker.getAliasedSymbol(symbol);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }

  private functionAt(d: ts.Node | undefined): Fn | undefined {
    if (!d || d.getSourceFile().isDeclarationFile) return undefined;
    if (ts.isFunctionLike(d)) return (d as Fn).body ? (d as Fn) : undefined;
    const holds =
      ts.isVariableDeclaration(d) || ts.isPropertyDeclaration(d) || ts.isPropertyAssignment(d);
    return holds && d.initializer && ts.isFunctionLike(bare(d.initializer))
      ? (bare(d.initializer) as unknown as Fn)
      : undefined;
  }

  /** The functions of this repository a call reaches. */
  private targets(call: ts.CallExpression, env: Env): Call[] {
    const callee = bare(call.expression);
    if (ts.isPropertyAccessExpression(callee) && ['call', 'apply'].includes(callee.name.text)) {
      const fn = this.functionAt(this.declarationOf(callee.expression));
      if (fn) return [{ fn, env: EMPTY_ENV, args: call.arguments.slice(1) }];
    }
    const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
    const declaration = this.declarationOf(name);
    let fn = this.functionAt(declaration);
    if (!fn && ts.isPropertyAccessExpression(callee) && callee.expression.kind === ts.SyntaxKind.ThisKeyword) {
      fn = this.companions.get(callee.name.text);
    }
    if (fn) {
      // A closure sees the parameters of the function around it.
      const isLocal = !ts.isSourceFile(fn.parent.parent?.parent?.parent ?? fn.parent) || env.size === 0;
      const forwarded = this.forwards(fn);
      return [{ fn: forwarded ?? fn, env: isLocal && !forwarded ? env : EMPTY_ENV, args: call.arguments }];
    }
    const passed = declaration && env.get(declaration);
    return [...(passed?.closures ?? [])].map((one) => ({ ...one, args: call.arguments }));
  }

  /** `read(...args) { return read.call(this, ...args); }` of a provider split over files. */
  private forwards(fn: Fn): Fn | undefined {
    if (!fn.body || !ts.isBlock(fn.body) || fn.body.statements.length !== 1) return undefined;
    const [only] = fn.body.statements;
    const call =
      only && (ts.isReturnStatement(only) || ts.isExpressionStatement(only)) && only.expression
        ? bare(only.expression)
        : undefined;
    if (!call || !ts.isCallExpression(call)) return undefined;
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'call') return undefined;
    const same = call.arguments
      .slice(1)
      .every((arg, i) => bare(arg).getText() === fn.parameters[i]?.name.getText());
    return same ? this.functionAt(this.declarationOf(callee.expression)) : undefined;
  }

  /** Every node of a function the resource type can reach, its closures included. */
  private nodesOf(root: ts.Node): readonly ts.Node[] {
    const known = this.nodes.get(root);
    if (known) return known;
    const out: ts.Node[] = [];
    const type = this.resourceType;
    const block = (statements: readonly ts.Statement[]): void => {
      for (const st of statements) {
        visit(st);
        if (!ts.isIfStatement(st)) continue;
        const reach = branchReach(st.expression, type);
        if (reach?.then && !reach.else && endsClause([st.thenStatement])) return;
        if (reach?.else && !reach.then && st.elseStatement && endsClause([st.elseStatement])) return;
      }
    };
    const visit = (n: ts.Node): void => {
      if (ts.isTypeNode(n)) return;
      out.push(n);
      if (ts.isIfStatement(n) || ts.isConditionalExpression(n)) {
        const [test, yes, no] = ts.isIfStatement(n)
          ? [n.expression, n.thenStatement, n.elseStatement]
          : [n.condition, n.whenTrue, n.whenFalse];
        const reach = branchReach(test, type);
        visit(test);
        if (reach?.then !== false) visit(yes);
        if (no && reach?.else !== false) visit(no);
      } else if (ts.isBlock(n) || ts.isSourceFile(n)) block(n.statements);
      else if (ts.isSwitchStatement(n) && isResourceTypeOperand(n.expression)) {
        const { clauses } = n.caseBlock;
        const textOf = (c: ts.CaseOrDefaultClause): string | undefined =>
          ts.isCaseClause(c) && ts.isStringLiteralLike(c.expression) ? c.expression.text : undefined;
        let start = clauses.findIndex((c) => textOf(c) === type);
        if (start < 0) start = clauses.findIndex((c) => ts.isDefaultClause(c));
        for (const clause of start < 0 ? [] : clauses.slice(start)) {
          block(clause.statements);
          if (endsClause(clause.statements)) break;
        }
      } else ts.forEachChild(n, visit);
    };
    if (ts.isSourceFile(root)) block(root.statements);
    else visit(root);
    this.nodes.set(root, out);
    return out;
  }

  private bind({ fn, env, args }: Call, from: Env): Env {
    const out = new Map(env);
    const own = fn.parameters.filter((p) => p.name.getText() !== 'this');
    for (const [i, p] of own.entries()) {
      const given = p.dotDotDotToken ? undefined : args[i];
      if (given && !ts.isSpreadElement(given)) out.set(p, this.shape(given, from));
      else out.delete(p);
    }
    return out;
  }

  private returnsOf(fn: Fn, env: Env): Shape {
    const key = this.key(fn, env);
    const known = this.returned.get(key);
    if (known) return known;
    // The members of a recursive call are those of the first one.
    if (this.running.has(fn)) return empty();
    this.running.add(fn);
    const out = empty();
    if (fn.body && !ts.isBlock(fn.body)) merge(out, this.shape(fn.body, env));
    else if (fn.body) {
      for (const n of this.nodesOf(fn.body)) {
        if (ts.isReturnStatement(n) && n.expression && this.functionAround(n) === fn) {
          merge(out, this.shape(n.expression, env));
        }
      }
    }
    this.running.delete(fn);
    this.returned.set(key, out);
    return out;
  }

  private functionAround(n: ts.Node): ts.Node {
    let at = n.parent;
    while (!ts.isFunctionLike(at) && !ts.isSourceFile(at)) at = at.parent;
    return at;
  }

  private call({ fn, env, args }: Call, from: Env): Shape {
    return this.returnsOf(fn, this.bind({ fn, env, args }, from));
  }

  /** The keys an element access names, or undefined where the code computes them. */
  private keysOf(e: ts.Expression, env: Env): string[] | undefined {
    const { texts, opaque: unknown } = this.shape(e, env);
    if (texts.size === 0 || unknown.size > 0) return undefined;
    // The type knows the `case` or `if` the key is in; none is left where the code never runs.
    const typed = this.byType(e).texts;
    return [...texts].filter((name) => typed.size === 0 || typed.has(name));
  }

  private shape(expression: ts.Node, env: Env): Shape {
    const e = bare(expression);
    if (ts.isStringLiteralLike(e)) return { ...empty(), texts: new Set([e.text]) };
    if (ts.isObjectLiteralExpression(e)) return this.object(e, env);
    if (ts.isArrayLiteralExpression(e)) {
      const all = e.elements.map((one) => this.shape(one, env));
      const out = union(...all);
      const items = e.elements.flatMap((one, i) =>
        ts.isSpreadElement(one) ? (all[i]!.items ?? [undefined]) : [all[i]]
      );
      out.items = items.every((one) => one !== undefined) ? (items as Shape[]) : undefined;
      return out;
    }
    if (ts.isConditionalExpression(e)) return union(this.shape(e.whenTrue, env), this.shape(e.whenFalse, env));
    if (ts.isBinaryExpression(e)) {
      const { AmpersandAmpersandToken, BarBarToken, QuestionQuestionToken, PlusToken, CommaToken } = ts.SyntaxKind;
      const kind = e.operatorToken.kind;
      if (kind === AmpersandAmpersandToken || kind === CommaToken || isAssignment(e as ts.Node)) return this.shape(e.right, env);
      if (kind === BarBarToken || kind === QuestionQuestionToken) {
        return union(this.shape(e.left, env), this.shape(e.right, env));
      }
      return kind === PlusToken ? opaque('computed text') : empty();
    }
    if (ts.isFunctionLike(e)) return { ...empty(), closures: new Set([{ fn: e as Fn, env }]) };
    if (ts.isIdentifier(e)) {
      return e.text === 'undefined' ? empty() : this.declared(this.declarationOf(e), e, env);
    }
    if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) return this.access(e, env);
    if (ts.isCallExpression(e)) return this.called(e, env);
    return this.byType(e);
  }

  private object(e: ts.ObjectLiteralExpression, env: Env): Shape {
    const out = empty();
    for (const p of e.properties) {
      if (ts.isSpreadAssignment(p)) {
        merge(out, this.shape(p.expression, env));
        continue;
      }
      const names = ts.isComputedPropertyName(p.name!)
        ? this.keysOf(p.name.expression, env)
        : [(p.name as ts.Identifier).text];
      if (!names) {
        out.opaque.add('computed key');
        continue;
      }
      const value = ts.isPropertyAssignment(p)
        ? this.shape(p.initializer, env)
        : ts.isShorthandPropertyAssignment(p)
          ? this.declared(this.checker.getShorthandAssignmentValueSymbol(p)?.valueDeclaration, p.name, env)
          : empty();
      for (const name of names) merge(out, { ...empty(), members: new Map([[name, value]]) });
    }
    return out;
  }

  private access(e: ts.PropertyAccessExpression | ts.ElementAccessExpression, env: Env): Shape {
    const base = this.shape(e.expression, env);
    if (ts.isElementAccessExpression(e)) {
      const index = bare(e.argumentExpression);
      const isIndex = this.checker.getTypeAtLocation(index).flags & ts.TypeFlags.NumberLike;
      if (isIndex) return union(base);
    }
    const names = ts.isPropertyAccessExpression(e)
      ? [e.name.text]
      : this.keysOf(e.argumentExpression, env);
    const found = (names ?? []).flatMap((name) => this.member(base, name) ?? []);
    if (found.length > 0) return union(...found);
    // A map the code looks a key up in.
    if (!names && (base.members.size > 0 || base.types.size > 0)) return union(base, ...base.members.values());
    return this.byType(e);
  }

  private called(e: ts.CallExpression, env: Env): Shape {
    const callee = bare(e.expression);
    const [first] = e.arguments;
    const text = callee.getText();
    if (first && text === 'Array.from') {
      const mapper = e.arguments[1];
      return mapper ? this.mapped(mapper, this.shape(first, env), env) : this.shape(first, env);
    }
    if (text === 'Object.fromEntries') return opaque(text);
    if (/^(Object\.assign|Promise\.\w+)$/.test(text)) return union(...e.arguments.map((a) => this.shape(a, env)));
    const targets = this.targets(e, env);
    if (targets.length > 0) {
      const out = union(...targets.map((one) => this.call(one, env)));
      return isBare(out) ? this.byType(e) : out;
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const name = callee.name.text;
      const list = (): Shape => this.shape(callee.expression, env);
      if ((name === 'map' || name === 'flatMap' || name === 'then') && first) return this.mapped(first, list(), env);
      if (SAME.has(name)) {
        const own = list();
        const out = union(own, ...(name === 'concat' ? e.arguments.map((a) => this.shape(a, env)) : []));
        if (name !== 'concat' && name !== 'filter' && !isBare(own)) out.items = undefined;
        if (!isBare(out)) return out;
      }
    }
    const typed = this.byType(e);
    if (typed.types.size > 0) return typed;
    // A wrapper such as a retry gives back what its callback returns.
    const inner = e.arguments.flatMap((a) => [...this.shape(a, env).closures]);
    const out = union(...inner.map((one) => this.returnsOf(one.fn, one.env)));
    return isBare(out) ? typed : out;
  }

  private mapped(callback: ts.Expression, list: Shape, env: Env): Shape {
    const run = ({ fn, env: own }: { fn: Fn; env: Env }, one: Shape): Shape => {
      const bound = new Map(own);
      if (fn.parameters[0]) bound.set(fn.parameters[0], one);
      return this.returnsOf(fn, bound);
    };
    const named = this.functionAt(this.declarationOf(bare(callback)));
    const closures = [...this.shape(callback, env).closures];
    const all = named && closures.length === 0 ? [{ fn: named, env: EMPTY_ENV }] : closures;
    if (all.length === 0) return opaque(`callback ${callback.getText().slice(0, 30)}`);
    return { ...union(...all.map((fn) => run(fn, list))), items: undefined };
  }

  private mentions(n: ts.Node, name: string): boolean {
    if (ts.isIdentifier(n) && n.text === name) return true;
    return ts.forEachChild(n, (child) => this.mentions(child, name) || undefined) ?? false;
  }

  private declared(d: ts.Node | undefined, at: ts.Node, env: Env): Shape {
    if (!d) return this.byType(at);
    const bound = env.get(d);
    if (bound) return bound;
    const partial = this.open.get(d);
    if (partial) return union(partial);
    const fn = this.functionAt(d);
    if (fn) return { ...empty(), closures: new Set([{ fn, env: ts.isSourceFile(d.parent) ? EMPTY_ENV : env }]) };
    if (!ts.isVariableDeclaration(d) && !ts.isBindingElement(d) && !ts.isParameter(d)) return this.byType(at);
    if (d.getSourceFile().isDeclarationFile) return this.byType(at);
    const key = this.key(d, env);
    const known = this.held.get(key);
    if (known) return known;
    const out = empty();
    this.open.set(d, out);
    merge(out, this.initial(d, env));
    if (ts.isIdentifier(d.name)) this.writes(d, this.functionAround(d), env, out);
    this.open.delete(d);
    if (isBare(out)) merge(out, this.byType(at));
    this.held.set(key, out);
    return out;
  }

  private initial(d: ts.VariableDeclaration | ts.BindingElement | ts.ParameterDeclaration, env: Env): Shape {
    if (ts.isParameter(d)) return this.byType(d.name, `parameter ${d.name.getText().slice(0, 20)}`);
    if (ts.isVariableDeclaration(d)) {
      if (d.initializer) return this.shape(d.initializer, env);
      const loop = d.parent.parent;
      return ts.isForOfStatement(loop) ? { ...union(this.shape(loop.expression, env)), items: undefined } : empty();
    }
    const pattern = d.parent;
    const owner = pattern.parent;
    const from = env.get(owner) ?? this.initial(owner, env);
    const fallback = d.initializer ? this.shape(d.initializer, env) : empty();
    if (ts.isArrayBindingPattern(pattern)) {
      const item = from.items?.[pattern.elements.indexOf(d)];
      return union(item ?? this.byType(d.name), fallback);
    }
    if (d.dotDotDotToken) {
      const rest = { ...union(from), types: new Set<ts.Type>() };
      for (const type of from.types) {
        const props = this.checker.getPropertiesOfType(type);
        if (props.length === 0) rest.types.add(type);
        for (const { name } of props) rest.members.set(name, this.member(from, name)!);
      }
      for (const one of pattern.elements) rest.members.delete((one.propertyName ?? one.name).getText().replace(/^['"]|['"]$/g, ''));
      return rest;
    }
    const name = (d.propertyName ?? d.name).getText().replace(/^['"]|['"]$/g, '');
    return union(this.member(from, name) ?? this.byType(d.name), fallback);
  }

  /** Adds what `scope` writes into the variable or parameter `d` after its declaration. */
  private writes(d: ts.Node, scope: ts.Node, env: Env, out: Shape): void {
    const is = (e: ts.Node): boolean => ts.isIdentifier(e) && this.declarationOf(e) === d;
    const root = ts.isSourceFile(scope) ? scope : (scope as Fn).body;
    for (const n of root ? this.nodesOf(root) : []) {
      if (isAssignment(n)) {
        const path: ts.Expression[] = [];
        let left = bare(n.left);
        while (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) {
          path.unshift(left);
          left = bare(left.expression);
        }
        if (!is(left)) continue;
        this.put(out, path, n, env);
        continue;
      }
      if (ts.isCallExpression(n)) this.passed(n, is, env, out);
      const alias = this.aliasOf(n);
      if (!alias || alias.name === d || this.open.has(alias.name)) continue;
      // `const inner = bag['X']; inner['Y'] = ...`
      const path: ts.Expression[] = [];
      let from = bare(alias.of);
      while (ts.isPropertyAccessExpression(from) || ts.isElementAccessExpression(from)) {
        path.unshift(from);
        from = bare(from.expression);
      }
      if (!is(from)) continue;
      const added = empty();
      this.open.set(alias.name, added);
      this.writes(alias.name, scope, env, added);
      this.open.delete(alias.name);
      if (!isBare(added)) this.put(out, path, added, env);
    }
  }

  /** A name that holds the same object as another expression: a variable or a loop item. */
  private aliasOf(n: ts.Node): { name: ts.Node; of: ts.Expression } | undefined {
    if (ts.isVariableDeclaration(n) && n.initializer && ts.isIdentifier(n.name)) {
      return { name: n, of: n.initializer };
    }
    if (ts.isForOfStatement(n) && ts.isVariableDeclarationList(n.initializer)) {
      return { name: n.initializer.declarations[0]!, of: n.expression };
    }
    return undefined;
  }

  private put(out: Shape, path: readonly ts.Expression[], value: ts.BinaryExpression | Shape, env: Env): void {
    const [step, ...rest] = path;
    if (!step) {
      merge(out, 'members' in value ? value : this.shape(value.right, env));
      return;
    }
    const isIndex =
      ts.isElementAccessExpression(step) &&
      this.checker.getTypeAtLocation(step.argumentExpression).flags & ts.TypeFlags.NumberLike;
    if (isIndex) return this.put(out, rest, value, env);
    const names = ts.isPropertyAccessExpression(step)
      ? [step.name.text]
      : this.keysOf((step as ts.ElementAccessExpression).argumentExpression, env);
    if (!names) {
      merge(out, this.copied((step as ts.ElementAccessExpression).argumentExpression, env));
      return;
    }
    for (const name of names) {
      const held = out.members.get(name) ?? empty();
      this.put(held, rest, value, env);
      out.members.set(name, held);
    }
  }

  /** `for (const [key, value] of Object.entries(bag)) out[f(key)] = ...` copies the bag. */
  private copied(key: ts.Expression, env: Env): Shape {
    for (let at: ts.Node = key; !ts.isFunctionLike(at) && !ts.isSourceFile(at); at = at.parent) {
      if (!ts.isForOfStatement(at) || !ts.isVariableDeclarationList(at.initializer)) continue;
      const list = bare(at.expression);
      const from = ts.isCallExpression(list) && /^Object\.(entries|keys)$/.test(list.expression.getText());
      const { name } = at.initializer.declarations[0]!;
      const own = (ts.isArrayBindingPattern(name) ? name.elements[0] : name)?.getText();
      if (!from || !own) continue;
      const skips = this.nodesOf(at.statement).some(
        (n) => ts.isIfStatement(n) && this.mentions(n.expression, own) && this.leavesLoop(n.thenStatement)
      );
      if (skips) return opaque('copied without some keys');
      const isSame = bare(key).getText() === own;
      const bag = union(this.shape((list as ts.CallExpression).arguments[0]!, env));
      return { ...bag, items: undefined, respelled: bag.respelled || !isSame };
    }
    return opaque('computed key');
  }

  private leavesLoop(n: ts.Node): boolean {
    return ts.isContinueStatement(n) || (ts.isBlock(n) && n.statements.some((st) => this.leavesLoop(st)));
  }

  /** The variable given to a call: a list grows, a function of this repository may write into it. */
  private passed(n: ts.CallExpression, is: (e: ts.Node) => boolean, env: Env, out: Shape): void {
    const callee = bare(n.expression);
    if (ts.isPropertyAccessExpression(callee) && is(bare(callee.expression))) {
      if (!['push', 'unshift', 'set', 'add', 'splice'].includes(callee.name.text)) return;
      for (const a of n.arguments) merge(out, { ...union(this.shape(a, env)), items: undefined, texts: new Set() });
      return;
    }
    if (!n.arguments.some((a) => is(bare(a)))) return;
    if (callee.getText() === 'Object.assign' && is(bare(n.arguments[0]!))) {
      for (const a of n.arguments.slice(1)) merge(out, this.shape(a, env));
      return;
    }
    for (const target of this.targets(n, env)) {
      if (this.running.has(target.fn)) continue;
      const own = target.fn.parameters.filter((p) => p.name.getText() !== 'this');
      const p = own[target.args.findIndex((a) => is(bare(a)))];
      if (!p || !ts.isIdentifier(p.name)) continue;
      this.running.add(target.fn);
      const inner = new Map(this.bind(target, env));
      inner.delete(p);
      this.open.set(p, out);
      this.writes(p, target.fn, inner, out);
      this.open.delete(p);
      this.running.delete(target.fn);
    }
  }
}

export interface MemberRow {
  readonly resourceType: string;
  readonly read: number;
  /** Members the schema calls read-only, or the SDK does not model. */
  readonly notReadable: number;
  /** The shortest path of each member left out. */
  readonly left: readonly string[];
  /** The undecided members of each property. */
  readonly undecided: Readonly<Record<string, readonly string[]>>;
  /** What stopped the scan at the first undecided member of each property. */
  readonly why: Readonly<Record<string, string>>;
}

const isUnder = (path: readonly string[], holder: readonly string[]): boolean =>
  holder.every((name, i) => path[i] === name);

export function memberRow(
  scan: ReadMembers,
  of: ProviderType,
  paths: readonly (readonly string[])[],
  notReadable: readonly (readonly string[])[]
): MemberRow {
  const bag = scan.bagOf(of);
  const left: string[][] = [];
  const undecided: Record<string, string[]> = {};
  const why: Record<string, string> = {};
  let [read, skipped] = [0, 0];
  for (const path of paths) {
    const verdict = scan.verdict(bag, path);
    if (verdict.status === 'read') read++;
    else if (notReadable.some((one) => isUnder(path, one))) skipped++;
    else if (verdict.status === 'undecided') {
      why[path[0]!] ??= verdict.why;
      (undecided[path[0]!] ??= []).push(path.slice(1).join('.') || '(itself)');
    } else if (!left.some((one) => isUnder(path, one))) left.push([...path]);
  }
  const names = left.map((path) => path.join('.')).sort();
  return { resourceType: of.type, read, notReadable: skipped, left: names, undecided, why };
}

export interface MemberBaseline {
  readonly left: Readonly<Record<string, readonly (readonly [string, ...string[]])[]>>;
  readonly undecided: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

/** Every difference between the rows and the baseline, in both directions. */
export function memberProblems(rows: readonly MemberRow[], baseline: MemberBaseline): string[] {
  const out: string[] = [];
  const byType = new Map(rows.map((row) => [row.resourceType, row]));
  const types = [...byType.keys(), ...[baseline.left, baseline.undecided].flatMap(Object.keys)];
  for (const type of [...new Set(types)].sort()) {
    const row = byType.get(type);
    const known = (baseline.left[type] ?? []).flatMap(([, ...paths]) => paths);
    for (const path of row?.left ?? []) if (!known.includes(path)) out.push(`left out: ${type}#${path}`);
    for (const path of known) if (!row?.left.includes(path)) out.push(`stale, delete it from LEFT_OUT: ${type}#${path}`);
    const [now, before] = [row?.undecided ?? {}, baseline.undecided[type] ?? {}];
    for (const property of new Set([...Object.keys(now), ...Object.keys(before)])) {
      const [paths, count] = [now[property] ?? [], before[property] ?? 0];
      if (paths.length > count) {
        out.push(`undecided: ${type}#${property} has ${paths.length} members, ${count} in UNDECIDED (${row!.why[property]}): ${paths.join(', ')}`);
      } else if (paths.length < count) out.push(`stale, lower it in UNDECIDED: ${type}#${property} to ${paths.length}`);
    }
  }
  return out;
}
