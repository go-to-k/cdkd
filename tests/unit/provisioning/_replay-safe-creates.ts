/** Finds every create command the provider sources construct, and whether its client replays a 5xx. */
import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';
import ts from 'typescript-v6';
import { CREATE_SENDS } from '../../../scripts/held-key-create-sends.js';
import { HELD_KEY_CREATES } from '../../../scripts/held-key-creates.js';

const ROOT = resolve(__dirname, '../../..');
const BASE = resolve(ROOT, 'src/provisioning');
const SAFE_WRAPPER = 'withoutServerErrorRetries';
const ACCEPTING = 'acceptingOwnReplay';

const verbOf = (command: string): string => /^[A-Z][a-z0-9]+/.exec(command)![0];

/** Verbs whose command makes an object. A verb in neither set fails the check. */
const MAKES = new Set([
  'Allocate',
  'Copy',
  'Create',
  'Import',
  'Publish',
  'Register',
  'Request',
  'Restore',
  'Run',
]);

/** Verbs that link, move or batch objects; such a command counts where a type's create sends it. */
const LINKS = new Set([
  'Add',
  'Associate',
  'Attach',
  'Authorize',
  'Change',
  'Replace',
  'Subscribe',
]);

/** Verbs that switch or overwrite; such a command counts where it is a type's main create. */
const SETS = new Set(['Enable', 'Put', 'Set', 'Start']);

const NEVER_CREATES = new Set([
  'Assign',
  'Assume',
  'Batch',
  'Cancel',
  'Deactivate',
  'Decrease',
  'Delete',
  'Deregister',
  'Describe',
  'Detach',
  'Disable',
  'Disassociate',
  'Get',
  'Head',
  'Increase',
  'Invoke',
  'List',
  'Modify',
  'Monitor',
  'Promote',
  'Reboot',
  'Reimport',
  'Release',
  'Remove',
  'Rename',
  'Replicate',
  'Reset',
  'Revoke',
  'Rotate',
  'Schedule',
  'Stop',
  'Tag',
  'Terminate',
  'Unassign',
  'Unmonitor',
  'Unsubscribe',
  'Untag',
  'Update',
]);

const makes = (command: string): boolean =>
  MAKES.has(verbOf(command)) &&
  !/^Create(OrUpdate)?TagsCommand$/.test(command) &&
  command !== `${verbOf(command)}Command`;

/** The commands a type's create sends that do not make an object by their verb, but count. */
function linkingCreates(): { commands: Set<string>; unscannedTypes: string[] } {
  const commands = new Set<string>();
  const unscannedTypes: string[] = [];
  for (const [type, sends] of Object.entries(CREATE_SENDS)) {
    const refuses = HELD_KEY_CREATES[type]?.verdict === 'refuses';
    const links = sends.filter((c) => LINKS.has(verbOf(c)));
    // An overwrite collides only where the type is known to refuse a held key.
    const sets = sends.some(makes) || !refuses ? [] : sends.filter((c) => SETS.has(verbOf(c)));
    for (const command of [...links, ...sets]) commands.add(command);
    if (!sends.some(makes) && links.length + sets.length === 0) unscannedTypes.push(type);
  }
  return { commands, unscannedTypes };
}

export interface CreateSite {
  /** `<file under src/provisioning/providers>#<enclosing function>:<command>` */
  readonly key: string;
  /** `<service>:<command>` */
  readonly api: string;
  readonly file: string;
  /** Sent only through a client that does not replay a 5xx. */
  readonly replaySafe: boolean;
  /** The SDK fills an idempotency token when cdkd sends none, and repeats it on a replay. */
  readonly sdkToken: string | undefined;
  /** Sent through `acceptingOwnReplay`, which takes the repeat's refusal for its own first send. */
  readonly acceptsReplay: boolean;
  /** Member names in the object literal the command is made with. */
  readonly sent: readonly string[];
}

export interface CreateSites {
  readonly sites: readonly CreateSite[];
  readonly unknownVerbs: readonly string[];
  /** Types whose create sends no command that counts. */
  readonly unscannedTypes: readonly string[];
}

const IDEMPOTENCY_TOKEN_TRAIT = 4;

const parsed = new Map<string, ts.SourceFile | undefined>();

function sdkTokenOf(pkg: string, command: string): string | undefined {
  const sdk = createRequire(resolve(ROOT, 'package.json'))(pkg) as Record<
    string,
    new (input: object) => { schema?: unknown[] }
  >;
  let input = new sdk[command]!({}).schema?.[4] as unknown;
  while (typeof input === 'function') input = (input as () => unknown)();
  const [, , , , members, types] = (input ?? []) as [
    unknown,
    unknown,
    unknown,
    unknown,
    string[],
    unknown[],
  ];
  if (!members) throw new Error(`no input schema for ${pkg} ${command}`);
  return members.find((_, i) => {
    const traits = Array.isArray(types[i]) ? (types[i] as unknown[])[1] : undefined;
    return typeof traits === 'number'
      ? (traits & IDEMPOTENCY_TOKEN_TRAIT) !== 0
      : (traits as { idempotencyToken?: number } | undefined)?.idempotencyToken === 1;
  });
}

/** `edit` changes a file under `src/provisioning` before it is read. */
export function createSites(edit?: (file: string, text: string) => string): CreateSites {
  const config = ts.getParsedCommandLineOfConfigFile(
    resolve(ROOT, 'tsconfig.json'),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined }
  );
  const options = { ...config!.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  const { getSourceFile } = host;
  host.getSourceFile = (file, languageVersion, ...rest) => {
    if (!parsed.has(file)) parsed.set(file, getSourceFile(file, languageVersion, ...rest));
    const source = parsed.get(file);
    if (!source || !edit || !file.startsWith(`${BASE}/`)) return source;
    const text = edit(relative(BASE, file), source.text);
    return text === source.text ? source : ts.createSourceFile(file, text, languageVersion, true);
  };
  const program = ts.createProgram([resolve(BASE, 'register-providers.ts')], options, host);
  const checker = program.getTypeChecker();
  const files = program.getSourceFiles().filter((f) => f.fileName.startsWith(`${BASE}/`));

  const symbolOf = (n: ts.Node): ts.Symbol | undefined => {
    const s = ts.isShorthandPropertyAssignment(n.parent)
      ? checker.getShorthandAssignmentValueSymbol(n.parent)
      : checker.getSymbolAtLocation(n);
    return s && s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;
  };
  const nameNode = (e: ts.Expression): ts.Node => (ts.isPropertyAccessExpression(e) ? e.name : e);

  const walk = (n: ts.Node, visit: (n: ts.Node) => void): void => {
    visit(n);
    ts.forEachChild(n, (c) => walk(c, visit));
  };

  const assigned = new Map<ts.Symbol, ts.Expression[]>();
  /** `({ member: target } = made())`: target to member. */
  const copied = new Map<ts.Symbol, ts.Symbol[]>();
  /** Values put in a `Map` / `WeakMap`. */
  const stored = new Map<ts.Symbol, ts.Expression[]>();
  const calls = new Map<ts.Symbol, ts.CallExpression[]>();
  /** `object.member = …` */
  const writtenMembers = new Map<ts.Symbol, string[]>();
  const push = <V>(map: Map<ts.Symbol, V[]>, key: ts.Symbol | undefined, value: V): void => {
    if (key) map.set(key, [...(map.get(key) ?? []), value]);
  };
  for (const file of files) {
    walk(file, (n) => {
      if (
        ts.isBinaryExpression(n) &&
        (n.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
          n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken)
      ) {
        if (ts.isObjectLiteralExpression(n.left)) {
          const made = checker.getTypeAtLocation(n.right);
          for (const p of n.left.properties) {
            const member = checker.getPropertyOfType(made, p.name!.getText());
            if (member && ts.isPropertyAssignment(p)) {
              push(copied, symbolOf(nameNode(p.initializer)), member);
            }
          }
        } else {
          push(assigned, symbolOf(nameNode(n.left)), n.right);
          const { left } = n;
          const member = ts.isPropertyAccessExpression(left)
            ? left.name.text
            : ts.isElementAccessExpression(left) && ts.isStringLiteral(left.argumentExpression)
              ? left.argumentExpression.text
              : undefined;
          if (member !== undefined) {
            const { expression } = left as ts.PropertyAccessExpression;
            if (ts.isIdentifier(expression)) push(writtenMembers, symbolOf(expression), member);
          }
        }
      } else if (ts.isPropertyAssignment(n) && ts.isObjectLiteralExpression(n.parent)) {
        const type = checker.getContextualType(n.parent);
        const member =
          type && checker.getPropertyOfType(checker.getNonNullableType(type), n.name.getText());
        push(assigned, member, n.initializer);
      } else if (ts.isCallExpression(n)) {
        if (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'set') {
          const value = n.arguments[1];
          if (value) push(stored, symbolOf(nameNode(n.expression.expression)), value);
        }
        const called =
          ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'call'
            ? n.expression.expression
            : n.expression;
        push(calls, symbolOf(nameNode(called)), n);
      }
    });
  }

  const isVoid = (e: ts.Expression): boolean => ts.isIdentifier(e) && e.text === 'undefined';
  const returned = (fn: ts.Node): ts.Expression[] => {
    const body = (fn as ts.FunctionLikeDeclaration).body;
    if (!body) return [];
    if (!ts.isBlock(body)) return [body as ts.Expression];
    const found: ts.Expression[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isFunctionLike(n)) return;
      if (ts.isReturnStatement(n) && n.expression) found.push(n.expression);
      ts.forEachChild(n, visit);
    };
    visit(body);
    return found;
  };

  /** A test double or a client of another class is handed back as it came. */
  const isPassThrough = (e: ts.Expression): boolean => {
    for (let n: ts.Node = e; n && !ts.isFunctionLike(n); n = n.parent) {
      if (ts.isIfStatement(n)) return /^!\(\w+ instanceof \w+Client\)$/.test(n.expression.getText());
    }
    return false;
  };

  const safe = (e: ts.Expression, seen: ReadonlySet<ts.Node> = new Set()): boolean => {
    // A cycle adds no client of its own.
    if (seen.has(e)) return true;
    const next = new Set(seen).add(e);
    const all = (values: readonly ts.Expression[]): boolean => {
      const real = values.filter((v) => !isVoid(v));
      return real.length > 0 && real.every((v) => safe(v, next));
    };
    if (
      ts.isParenthesizedExpression(e) ||
      ts.isAwaitExpression(e) ||
      ts.isAsExpression(e) ||
      ts.isNonNullExpression(e)
    ) {
      return safe(e.expression, next);
    }
    if (ts.isConditionalExpression(e)) return all([e.whenTrue, e.whenFalse]);
    if (ts.isBinaryExpression(e)) {
      // `a ??= b`: the field holds only what is assigned to it.
      return e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken
        ? all([e.right])
        : all([e.left, e.right]);
    }
    const declarationsOf = (n: ts.Node): ts.Declaration[] =>
      (symbolOf(n)?.declarations ?? []).filter((d) => !d.getSourceFile().isDeclarationFile);
    if (ts.isCallExpression(e)) {
      const called = e.expression;
      if (ts.isIdentifier(called) && called.text === SAFE_WRAPPER) return true;
      if (ts.isPropertyAccessExpression(called)) {
        // `region().then((region) => wrapped client, ...)`
        if (called.name.text === 'then') {
          const made = e.arguments[0];
          return made !== undefined && ts.isArrowFunction(made) && all(returned(made));
        }
        const kept = called.name.text === 'get' && symbolOf(nameNode(called.expression));
        if (kept && stored.has(kept)) return all(stored.get(kept)!);
        if (called.name.text === 'call') {
          return declarationsOf(nameNode(called.expression)).some((d) => madeBy(d, next));
        }
      }
      return declarationsOf(nameNode(called)).some((d) => madeBy(d, next));
    }
    if (!ts.isIdentifier(e) && !ts.isPropertyAccessExpression(e)) return false;
    const symbol = symbolOf(nameNode(e));
    const values = [...((symbol && assigned.get(symbol)) ?? [])];
    for (const member of (symbol && copied.get(symbol)) ?? []) {
      values.push(...(assigned.get(member) ?? []));
    }
    for (const d of symbol?.declarations ?? []) {
      if (ts.isParameter(d)) {
        const fn = d.parent as ts.SignatureDeclaration;
        const at = fn.parameters.filter((p) => p.name.getText() !== 'this').indexOf(d);
        const fnSymbol = fn.name && symbolOf(fn.name);
        for (const call of (fnSymbol && calls.get(fnSymbol)) ?? []) {
          const viaCall = /\.call$/.test(call.expression.getText()) ? 1 : 0;
          const argument = call.arguments[at + viaCall];
          if (argument) values.push(argument);
        }
      } else if (ts.isBindingElement(d)) {
        const holder = checker.getTypeAtLocation(d.parent);
        const member = checker.getPropertyOfType(holder, (d.propertyName ?? d.name).getText());
        values.push(...((member && assigned.get(member)) ?? []));
      } else if (
        (ts.isVariableDeclaration(d) || ts.isPropertyDeclaration(d)) &&
        d.initializer !== undefined
      ) {
        values.push(d.initializer);
      }
    }
    return all(values);
  };
  const madeBy = (d: ts.Declaration, seen: ReadonlySet<ts.Node>): boolean => {
    if (ts.isShorthandPropertyAssignment(d)) {
      return (symbolOf(d.name)?.declarations ?? []).some((v) => madeBy(v, seen));
    }
    const fn =
      (ts.isVariableDeclaration(d) || ts.isPropertyDeclaration(d)) && d.initializer
        ? d.initializer
        : d;
    const values = returned(fn).filter((v) => !isVoid(v) && !isPassThrough(v));
    return values.length > 0 && values.every((v) => safe(v, seen));
  };

  /** Where a command that is not itself the argument of a `send` is sent. */
  const sendsOf = (start: ts.Node, seen: Set<ts.Node> = new Set()): ts.Expression[] => {
    if (seen.has(start)) return [];
    seen.add(start);
    let n = start;
    while (
      ts.isParenthesizedExpression(n.parent) ||
      ts.isAsExpression(n.parent) ||
      ts.isConditionalExpression(n.parent)
    ) {
      n = n.parent;
    }
    const parent = n.parent;
    const usesOf = (name: ts.Node, scope: ts.Node): ts.Node[] => {
      const symbol = symbolOf(name);
      const uses: ts.Node[] = [];
      walk(scope, (u) => {
        if (ts.isIdentifier(u) && u !== name && symbol && symbolOf(u) === symbol) uses.push(u);
      });
      return uses;
    };
    const scopeOf = (d: ts.Node): ts.Node => {
      let s = d.parent;
      while (!ts.isBlock(s) && !ts.isSourceFile(s)) s = s.parent;
      return s;
    };
    if (ts.isCallExpression(parent) && parent.expression === n) return sendsOf(parent, seen);
    if (ts.isCallExpression(parent)) {
      const called = parent.expression;
      if (ts.isPropertyAccessExpression(called) && called.name.text === 'send') {
        return [called.expression];
      }
      const viaCall = ts.isPropertyAccessExpression(called) && called.name.text === 'call';
      const fnName = nameNode(viaCall ? called.expression : called);
      const at = parent.arguments.indexOf(n as ts.Expression) - (viaCall ? 1 : 0);
      return (symbolOf(fnName)?.declarations ?? []).flatMap((d) => {
        const fn = (ts.isVariableDeclaration(d) && d.initializer) || d;
        if (!ts.isFunctionLike(fn) || !(fn as ts.FunctionLikeDeclaration).body) return [];
        const parameter = fn.parameters.filter((p) => p.name.getText() !== 'this')[at];
        if (!parameter || !ts.isIdentifier(parameter.name)) return [];
        return usesOf(parameter.name, (fn as ts.FunctionLikeDeclaration).body!).flatMap((u) =>
          sendsOf(u, seen)
        );
      });
    }
    if (ts.isArrowFunction(parent) && parent.body === n) return sendsOf(parent, seen);
    if (ts.isVariableDeclaration(parent)) {
      return usesOf(parent.name, scopeOf(parent)).flatMap((u) => sendsOf(u, seen));
    }
    return [];
  };

  const functionOf = (n: ts.Node): string => {
    let name = '';
    for (let p = n.parent; p && !ts.isSourceFile(p); p = p.parent) {
      if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p)) && p.name) {
        name = p.name.getText();
      }
    }
    return name;
  };

  /** The client package and name of the SDK command class `n` names, however it was imported. */
  const sdkCommand = (n: ts.Node): { pkg: string; command: string } | undefined => {
    if (!ts.isIdentifier(n) || !/Command$/.test(n.text)) return undefined;
    const made = checker.getTypeAtLocation(n).symbol as ts.Symbol | undefined;
    const from = /\/@aws-sdk\/(client-[^/]+)\//.exec(
      made?.declarations?.[0]?.getSourceFile().fileName ?? ''
    );
    return made && from ? { pkg: `@aws-sdk/${from[1]!}`, command: made.name } : undefined;
  };
  /** The `new` of the class, or the name itself where the class is handed on as a value. */
  const useOf = (n: ts.Node): ts.NewExpression | ts.Node | undefined => {
    const name = ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : n;
    const { parent } = name;
    if (ts.isNewExpression(parent) && parent.expression === name) return parent;
    if (
      ts.isImportSpecifier(parent) ||
      ts.isBindingElement(parent) ||
      ts.isTypeNode(parent) ||
      ts.isTypeQueryNode(parent)
    ) {
      return undefined;
    }
    // `error instanceof X` and a property's own name make nothing.
    if (ts.isBinaryExpression(parent)) return undefined;
    if (ts.isPropertyAssignment(parent) && parent.name === name) return undefined;
    return name;
  };
  const sentNames = (n: ts.Node): string[] => {
    const found: string[] = [];
    if (ts.isNewExpression(n)) {
      for (let argument of n.arguments ?? []) {
        while (ts.isAsExpression(argument)) argument = argument.expression;
        const symbol = ts.isIdentifier(argument) ? symbolOf(argument) : undefined;
        found.push(...((symbol && writtenMembers.get(symbol)) ?? []));
        const made = symbol?.declarations?.find(ts.isVariableDeclaration)?.initializer;
        walk(made ?? argument, (m) => {
          if (ts.isPropertyAssignment(m) || ts.isShorthandPropertyAssignment(m)) {
            found.push(m.name.getText());
          }
        });
      }
    }
    return found;
  };
  const acceptsReplay = (n: ts.Node): boolean =>
    ts.isCallExpression(n.parent) &&
    n.parent.arguments[0] === n &&
    n.parent.expression.getText() === ACCEPTING;

  const { commands: linking, unscannedTypes } = linkingCreates();
  const sites = new Map<string, CreateSite>();
  const unknownVerbs = new Set<string>();
  for (const file of files) {
    walk(file, (name) => {
      const named = sdkCommand(name);
      const n = named && useOf(name);
      if (!named || !n) return;
      const { pkg, command } = named;
      const verb = verbOf(command);
      if (![MAKES, LINKS, SETS, NEVER_CREATES].some((set) => set.has(verb))) unknownVerbs.add(verb);
      if (!makes(command) && !linking.has(command)) return;
      const path = relative(BASE, file.fileName);
      const key = `${path.replace(/^providers\//, '')}#${functionOf(n)}:${command}`;
      const clients = sendsOf(n);
      const replaySafe = clients.length > 0 && clients.every((c) => safe(c));
      const earlier = sites.get(key);
      sites.set(key, {
        key,
        api: `${pkg.replace('@aws-sdk/client-', '')}:${command}`,
        file: path,
        replaySafe: replaySafe && earlier?.replaySafe !== false,
        sdkToken: earlier ? earlier.sdkToken : sdkTokenOf(pkg, command),
        acceptsReplay: acceptsReplay(n) && earlier?.acceptsReplay !== false,
        sent: [...(earlier?.sent ?? []), ...sentNames(n)],
      });
    });
  }
  return { sites: [...sites.values()], unknownVerbs: [...unknownVerbs].sort(), unscannedTypes };
}
