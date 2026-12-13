/**
 * go-to-k/cdkd#8241: the AWS SDK commands each registered SDK provider's `create` can send, read
 * statically, so a held-key verdict (`scripts/held-key-creates.ts`) is pinned to the create it was
 * read against: a create that starts sending another command fails CI until the verdict is re-read.
 *
 * From the provider class's `create` method, the walk follows, transitively:
 *   - `this.<method>` of the class (and of a base class it extends);
 *   - a function, arrow-function constant or class of the same module, or one imported from a
 *     relative module (re-exports and `import * as ns` included); a class reached this way
 *     contributes every member;
 * and records every identifier imported from an `@aws-sdk/*` package whose name ends in
 * `Command` (a `new XCommand(...)`, or the class handed to a helper), except a read or a tagging
 * call ({@link READ_ONLY_COMMAND}).
 *
 * A `switch (<create's type parameter>)` keeps only the clause of the type, and an `if` comparing
 * the parameter with `===` / `!==` to a type literal keeps only the branch the type takes, so a
 * provider registered for several types pins each one's own commands.
 *
 * A field the class constructs (`helper = new C()`, or `this.helper = new C()` in the constructor)
 * is followed through `this.helper.run()`; an aliased or namespace `@aws-sdk/*` import records the
 * command's exported name.
 *
 * BOUND: a value computed at run time (a helper passed in, a command class chosen from a map, a
 * destructured `await import('@aws-sdk/...')`), a
 * field assigned anything but `new C()`, or a module outside `src/` is not followed. The set is
 * what the create can send, not what a given template makes it send.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

import ts from 'typescript-v6';

export const REGISTER_FILE = 'src/provisioning/register-providers.ts';
export const PROVIDER_CLASSES_FILE = 'src/provisioning/provider-classes.ts';

type FnLike = ts.FunctionLikeDeclaration;

/**
 * A command that reads, or only tags: adding or dropping one does not change what the create does
 * to a held key, so it stays out of the pin.
 */
export const READ_ONLY_COMMAND =
  /^(?:Get|Describe|List|Head|Lookup|Search|Check|Validate|Query|Scan|Tag|Untag)[A-Z]|^(?:Create|Delete)TagsCommand$|^(?:AddTagsTo|RemoveTagsFrom|ChangeTagsFor)[A-Z]|TaggingCommand$/;

interface ModuleIndex {
  readonly file: string;
  readonly functions: Map<string, FnLike>;
  readonly classes: Map<string, ts.ClassDeclaration>;
  /** object-literal constants: method tables a class installs on its prototype (`ec2/vpc.ts`). */
  readonly objects: Map<string, ts.ObjectLiteralExpression>;
  /** local name -> { module, imported name } for a relative import. */
  readonly imports: Map<string, { file: string; name: string }>;
  /** local namespace name -> module, for `import * as ns from './x.js'`. */
  readonly namespaces: Map<string, string>;
  /** local name -> exported name, for a name imported from an `@aws-sdk/*` package (`as` aliases resolved). */
  readonly sdk: Map<string, string>;
  /** local names of `import * as sdk from '@aws-sdk/...'`. */
  readonly sdkNamespaces: Set<string>;
  /** exported name -> { module, name } for `export { a as b } from './x.js'`. */
  readonly reexports: Map<string, { file: string; name: string }>;
  /** modules of `export * from './x.js'`. */
  readonly starExports: string[];
}

interface Hit {
  readonly mod: ModuleIndex;
  readonly fn?: FnLike;
  readonly cls?: ts.ClassDeclaration;
  readonly obj?: ts.ObjectLiteralExpression;
}

export class CreateCommandReader {
  private readonly modules = new Map<string, ModuleIndex>();
  /** The module each indexed class is declared in: a `this.<method>` resolves there. */
  private readonly classModules = new Map<ts.ClassDeclaration, ModuleIndex>();
  private readonly repoRoot: string;

  constructor(repoRoot: string) {
    this.repoRoot = repoRoot;
  }

  /** Resolves a relative specifier of `fromFile` (repo-relative) to a repo-relative `.ts` path. */
  private resolveSpecifier(fromFile: string, spec: string): string | undefined {
    if (!spec.startsWith('.')) return undefined;
    const abs = resolve(this.repoRoot, dirname(fromFile), spec);
    for (const candidate of [abs.replace(/\.js$/, '.ts'), `${abs}.ts`, resolve(abs, 'index.ts')]) {
      if (existsSync(candidate)) return relative(this.repoRoot, candidate);
    }
    return undefined;
  }

  module(file: string): ModuleIndex {
    const cached = this.modules.get(file);
    if (cached !== undefined) return cached;
    const sf = ts.createSourceFile(file, readFileSync(resolve(this.repoRoot, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const idx: ModuleIndex = {
      file,
      functions: new Map(),
      classes: new Map(),
      objects: new Map(),
      imports: new Map(),
      namespaces: new Map(),
      sdk: new Map(),
      sdkNamespaces: new Set(),
      reexports: new Map(),
      starExports: [],
    };
    const isDefault = (st: ts.Node): boolean =>
      ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    for (const st of sf.statements) {
      if (ts.isFunctionDeclaration(st) && (st.name !== undefined || isDefault(st))) {
        if (st.name !== undefined) idx.functions.set(st.name.text, st);
        if (isDefault(st)) idx.functions.set('default', st);
      } else if (ts.isClassDeclaration(st) && (st.name !== undefined || isDefault(st))) {
        if (st.name !== undefined) idx.classes.set(st.name.text, st);
        if (isDefault(st)) idx.classes.set('default', st);
        this.classModules.set(st, idx);
      } else if (ts.isExportAssignment(st) && !st.isExportEquals) {
        let e = st.expression;
        while (ts.isParenthesizedExpression(e)) e = e.expression;
        // `export default name;` / `export default () => ...;`
        if (ts.isIdentifier(e)) idx.reexports.set('default', { file, name: e.text });
        else if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) idx.functions.set('default', e);
      }
      else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || d.initializer === undefined) continue;
          const init = d.initializer;
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) idx.functions.set(d.name.text, init);
          else if (ts.isObjectLiteralExpression(init)) idx.objects.set(d.name.text, init);
        }
      } else if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
        const spec = st.moduleSpecifier.text;
        const clause = st.importClause;
        if (clause === undefined) continue;
        if (spec.startsWith('@aws-sdk/')) {
          const b = clause.namedBindings;
          if (b !== undefined && ts.isNamedImports(b)) {
            for (const el of b.elements) idx.sdk.set(el.name.text, (el.propertyName ?? el.name).text);
          } else if (b !== undefined && ts.isNamespaceImport(b)) idx.sdkNamespaces.add(b.name.text);
          continue;
        }
        const target = this.resolveSpecifier(file, spec);
        if (target === undefined) continue;
        if (clause.name !== undefined) idx.imports.set(clause.name.text, { file: target, name: 'default' });
        const b = clause.namedBindings;
        if (b !== undefined && ts.isNamespaceImport(b)) idx.namespaces.set(b.name.text, target);
        else if (b !== undefined && ts.isNamedImports(b)) {
          for (const el of b.elements) idx.imports.set(el.name.text, { file: target, name: (el.propertyName ?? el.name).text });
        }
      } else if (ts.isExportDeclaration(st) && st.moduleSpecifier === undefined && st.exportClause !== undefined && ts.isNamedExports(st.exportClause)) {
        // `export { local as name };`
        for (const el of st.exportClause.elements) {
          if (el.propertyName !== undefined) idx.reexports.set(el.name.text, { file, name: el.propertyName.text });
        }
      } else if (ts.isExportDeclaration(st) && st.moduleSpecifier !== undefined && ts.isStringLiteral(st.moduleSpecifier)) {
        const target = this.resolveSpecifier(file, st.moduleSpecifier.text);
        if (target === undefined) continue;
        if (st.exportClause === undefined) idx.starExports.push(target);
        else if (ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) idx.reexports.set(el.name.text, { file: target, name: (el.propertyName ?? el.name).text });
        }
      }
    }
    this.modules.set(file, idx);
    return idx;
  }

  /** The declaration an exported `name` of `file` resolves to, following re-exports. */
  private lookupExport(file: string, name: string, seen = new Set<string>()): Hit | undefined {
    const key = `${file}#${name}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    const mod = this.module(file);
    const fn = mod.functions.get(name);
    if (fn !== undefined) return { mod, fn };
    const cls = mod.classes.get(name);
    if (cls !== undefined) return { mod, cls };
    const obj = mod.objects.get(name);
    if (obj !== undefined) return { mod, obj };
    const re = mod.reexports.get(name) ?? mod.imports.get(name);
    if (re !== undefined) return this.lookupExport(re.file, re.name, seen);
    for (const star of mod.starExports) {
      const hit = this.lookupExport(star, name, seen);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }

  private lookupLocal(mod: ModuleIndex, name: string): Hit | undefined {
    const fn = mod.functions.get(name);
    if (fn !== undefined) return { mod, fn };
    const cls = mod.classes.get(name);
    if (cls !== undefined) return { mod, cls };
    const obj = mod.objects.get(name);
    if (obj !== undefined) return { mod, obj };
    const imp = mod.imports.get(name);
    return imp === undefined ? undefined : this.lookupExport(imp.file, imp.name);
  }

  /** The method `name` of `cls` or of the base class it extends. */
  private method(from: ModuleIndex, cls: ts.ClassDeclaration, name: string): { mod: ModuleIndex; cls: ts.ClassDeclaration; fn: FnLike } | undefined {
    const mod = this.classModules.get(cls) ?? from;
    for (const m of cls.members) {
      if ((ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m)) && m.name !== undefined && m.name.getText() === name && m.body !== undefined) {
        return { mod, cls, fn: m };
      }
      if (ts.isPropertyDeclaration(m) && m.name.getText() === name && m.initializer !== undefined && (ts.isArrowFunction(m.initializer) || ts.isFunctionExpression(m.initializer))) {
        return { mod, cls, fn: m.initializer };
      }
    }
    const base = cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
    if (base !== undefined && ts.isIdentifier(base)) {
      const hit = this.lookupLocal(mod, base.text);
      if (hit?.cls !== undefined) return this.method(hit.mod, hit.cls, name);
    }
    // A method table installed on the prototype (`for (const methods of [vpcMethods, ...])`).
    for (const local of [...mod.objects.keys(), ...mod.imports.keys()]) {
      const hit = this.lookupLocal(mod, local);
      if (hit?.obj === undefined) continue;
      const fn = this.objectMember(hit.mod, hit.obj, name);
      if (fn !== undefined) return { mod: fn.mod, cls, fn: fn.fn };
    }
    return undefined;
  }

  /** The class a field of `cls` holds: `helper = new C()`, or `this.helper = new C()` in the constructor. */
  private fieldClass(cls: ts.ClassDeclaration, field: string): Hit | undefined {
    const mod = this.classModules.get(cls);
    if (mod === undefined) return undefined;
    const fromNew = (e: ts.Expression | undefined): Hit | undefined => {
      if (e === undefined || !ts.isNewExpression(e) || !ts.isIdentifier(e.expression)) return undefined;
      const hit = this.lookupLocal(mod, e.expression.text);
      return hit?.cls === undefined ? undefined : hit;
    };
    for (const m of cls.members) {
      if (ts.isPropertyDeclaration(m) && m.name.getText() === field) {
        const hit = fromNew(m.initializer);
        if (hit !== undefined) return hit;
      }
      if (ts.isConstructorDeclaration(m) && m.body !== undefined) {
        let hit: Hit | undefined;
        const scan = (n: ts.Node): void => {
          if (
            hit === undefined &&
            ts.isBinaryExpression(n) &&
            n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isPropertyAccessExpression(n.left) &&
            n.left.expression.kind === ts.SyntaxKind.ThisKeyword &&
            n.left.name.text === field
          ) {
            hit = fromNew(n.right);
          }
          ts.forEachChild(n, scan);
        };
        scan(m.body);
        if (hit !== undefined) return hit;
      }
    }
    return undefined;
  }

  private objectMember(mod: ModuleIndex, obj: ts.ObjectLiteralExpression, name: string): { mod: ModuleIndex; fn: FnLike } | undefined {
    for (const p of obj.properties) {
      if (p.name === undefined || p.name.getText() !== name) continue;
      if (ts.isMethodDeclaration(p)) return { mod, fn: p };
      if (ts.isShorthandPropertyAssignment(p)) {
        const hit = this.lookupLocal(mod, p.name.text);
        if (hit?.fn !== undefined) return { mod: hit.mod, fn: hit.fn };
      }
      if (ts.isPropertyAssignment(p)) {
        const init = p.initializer;
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return { mod, fn: init };
        if (ts.isIdentifier(init)) {
          const hit = this.lookupLocal(mod, init.text);
          if (hit?.fn !== undefined) return { mod: hit.mod, fn: hit.fn };
        }
      }
    }
    return undefined;
  }

  /** The class `className` exports through `provider-classes.ts`. */
  providerClass(className: string): { mod: ModuleIndex; cls: ts.ClassDeclaration } | undefined {
    const hit = this.lookupExport(PROVIDER_CLASSES_FILE, className);
    return hit?.cls === undefined ? undefined : { mod: hit.mod, cls: hit.cls };
  }

  /** The `@aws-sdk/*` commands `className`'s `create` can send for `type`, sorted. */
  createCommands(className: string, type: string): string[] {
    const start = this.providerClass(className);
    if (start === undefined) throw new Error(`${className}: not exported by ${PROVIDER_CLASSES_FILE}`);
    const create = this.method(start.mod, start.cls, 'create');
    if (create === undefined) throw new Error(`${className}: no create method`);
    const typeParam = create.fn.parameters[1]?.name;
    const typeName = typeParam !== undefined && ts.isIdentifier(typeParam) ? typeParam.text : 'resourceType';
    const out = new Set<string>();
    const visited = new Set<ts.Node>();
    const queue: Array<{ mod: ModuleIndex; cls?: ts.ClassDeclaration; node: ts.Node }> = [{ ...create, node: create.fn }];

    const enqueueClass = (mod: ModuleIndex, cls: ts.ClassDeclaration): void => {
      for (const m of cls.members) queue.push({ mod, cls, node: m });
    };
    const isTypeRef = (e: ts.Expression): boolean => ts.isIdentifier(e) && (e.text === typeName || e.text === 'resourceType');
    const literal = (e: ts.Expression): string | undefined => (ts.isStringLiteralLike(e) ? e.text : undefined);

    while (queue.length > 0) {
      const { mod, cls, node } = queue.pop()!;
      if (visited.has(node)) continue;
      visited.add(node);
      const visit = (n: ts.Node): void => {
        if (ts.isSwitchStatement(n) && isTypeRef(n.expression)) {
          const clauses = n.caseBlock.clauses;
          let i = clauses.findIndex((c) => ts.isCaseClause(c) && literal(c.expression) === type);
          if (i < 0) i = clauses.findIndex((c) => ts.isDefaultClause(c));
          // No clause takes the type: every clause counts (fail closed).
          if (i < 0) {
            clauses.forEach((c) => c.statements.forEach(visit));
            return;
          }
          // A clause falls through to the next one until it ends in a break, return, throw or continue.
          for (; i < clauses.length; i++) {
            const statements = clauses[i]!.statements;
            statements.forEach(visit);
            const last = statements[statements.length - 1];
            if (
              last !== undefined &&
              (ts.isBreakStatement(last) || ts.isReturnStatement(last) || ts.isThrowStatement(last) || ts.isContinueStatement(last))
            ) {
              break;
            }
          }
          return;
        }
        if (ts.isIfStatement(n) && ts.isBinaryExpression(n.expression)) {
          const { left, right, operatorToken } = n.expression;
          const op = operatorToken.kind;
          const lit = isTypeRef(left) ? literal(right) : isTypeRef(right) ? literal(left) : undefined;
          if (lit !== undefined && (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken)) {
            const taken = (lit === type) === (op === ts.SyntaxKind.EqualsEqualsEqualsToken);
            const branch = taken ? n.thenStatement : n.elseStatement;
            if (branch !== undefined) visit(branch);
            return;
          }
        }
        // A type annotation sends nothing.
        if (ts.isTypeNode(n) || ts.isImportDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n)) return;
        // A function reached from the provider runs with the provider as `this` (`create.call(this, ...)`).
        const follow = (hit: Hit | undefined, member?: string): void => {
          if (hit === undefined) return;
          if (hit.fn !== undefined) queue.push({ mod: hit.mod, cls, node: hit.fn });
          else if (hit.cls !== undefined && member !== undefined) {
            const m = this.method(hit.mod, hit.cls, member);
            if (m !== undefined) queue.push({ mod: m.mod, cls: m.cls, node: m.fn });
          } else if (hit.cls !== undefined && hit.cls !== cls) enqueueClass(hit.mod, hit.cls);
          else if (hit.obj !== undefined && member !== undefined) {
            const m = this.objectMember(hit.mod, hit.obj, member);
            if (m !== undefined) queue.push({ mod: m.mod, cls, node: m.fn });
          }
        };
        const record = (name: string): void => {
          if (name.endsWith('Command') && !READ_ONLY_COMMAND.test(name)) out.add(name);
        };
        if (ts.isPropertyAccessExpression(n)) {
          const target = n.expression;
          if (ts.isIdentifier(target) && mod.sdkNamespaces.has(target.text)) {
            record(n.name.text);
          } else if (
            ts.isPropertyAccessExpression(target) &&
            target.expression.kind === ts.SyntaxKind.ThisKeyword &&
            cls !== undefined
          ) {
            // `this.helper.run()`: a field the class constructs.
            const field = this.fieldClass(cls, target.name.text);
            if (field !== undefined) follow(field, n.name.text);
          }
          if (target.kind === ts.SyntaxKind.ThisKeyword && cls !== undefined) {
            const m = this.method(mod, cls, n.name.text);
            if (m !== undefined) queue.push({ mod: m.mod, cls: m.cls, node: m.fn });
          } else if (ts.isIdentifier(target) && mod.namespaces.has(target.text)) {
            const hit = this.lookupExport(mod.namespaces.get(target.text)!, n.name.text);
            follow(hit?.cls !== undefined ? { mod: hit.mod, cls: hit.cls } : hit);
          } else if (ts.isIdentifier(target) && !(mod.sdk.has(target.text))) {
            // `Helper.staticMethod(...)`, `methods.name(...)`.
            const hit = this.lookupLocal(mod, target.text);
            if (hit?.cls !== undefined || hit?.obj !== undefined) follow(hit, n.name.text);
          }
        } else if (ts.isNewExpression(n) && ts.isIdentifier(n.expression)) {
          const hit = this.lookupLocal(mod, n.expression.text);
          if (hit?.cls !== undefined) follow(hit);
        } else if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
          const exported = mod.sdk.get(n.text);
          if (exported !== undefined) record(exported);
          else {
            const hit = this.lookupLocal(mod, n.text);
            if (hit?.fn !== undefined) follow(hit);
          }
        }
        ts.forEachChild(n, visit);
      };
      ts.forEachChild(node, visit);
    }
    return [...out].sort();
  }
}

/**
 * `type -> provider class name` from `register-providers.ts`: `registry.register('T', new C())`
 * and `const x = new C(); registry.register('T', x)`.
 */
export function registeredClasses(source: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const m of source.matchAll(/const\s+(\w+)\s*=\s*new\s+(\w+)\(/g)) vars.set(m[1]!, m[2]!);
  const out = new Map<string, string>();
  for (const m of source.matchAll(/registry\.register\(\s*['"](AWS::[A-Za-z0-9:]+)['"]\s*,\s*(new\s+(\w+)\(|(\w+))/g)) {
    const cls = m[3] ?? vars.get(m[4]!);
    if (cls === undefined) throw new Error(`${m[1]}: cannot tell which provider class ${REGISTER_FILE} registers`);
    out.set(m[1]!, cls);
  }
  return out;
}

/** `type -> commands its create can send`, for every registered SDK type. */
export function sdkCreateCommands(repoRoot: string): Record<string, string[]> {
  const reader = new CreateCommandReader(repoRoot);
  const out: Record<string, string[]> = {};
  const classes = registeredClasses(readFileSync(resolve(repoRoot, REGISTER_FILE), 'utf8'));
  for (const [type, cls] of [...classes].sort(([a], [b]) => a.localeCompare(b))) out[type] = reader.createCommands(cls, type);
  return out;
}
