/**
 * Declaring `context?: UpdateContext` does not prove the provider calls `assertRegionMatch`; this
 * checks only the declaration.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript-v6';

import { companionFiles } from './provider-companion-files.ts';

const SCRIPT_DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');

export const DEFAULT_PROVIDERS_DIR = join(REPO_ROOT, 'src/provisioning/providers');

/** The leading separator matters: without it, a sibling `mytypes/resource.js` also matches. */
const UPDATE_CONTEXT_MODULE_SUFFIX = '/types/resource.ts';

const REQUIRED_MEMBERS = ['create', 'update', 'delete'] as const;

/**
 * Providers deliberately omitting `update`'s `UpdateContext` parameter; say why beside each entry
 * and keep sorted.
 */
export const OMITS_UPDATE_CONTEXT: readonly string[] = [];

export const FLOORS = {
  files: 70,
  providerClasses: 75,
  declaring: 12,
} as const;

export type Verdict = 'declares' | 'omits';

export interface ProviderClass {
  readonly name: string;
  readonly file: string;
  readonly verdict: Verdict;
  readonly updateParams: number;
}

export interface Refusal {
  readonly file: string;
  readonly name: string;
  readonly reason: string;
}

export interface Report {
  readonly providersDir: string;
  readonly files: readonly string[];
  readonly classes: readonly ProviderClass[];
  readonly declaring: readonly string[];
  readonly omitting: readonly string[];
  readonly refusals: readonly Refusal[];
}

interface Member {
  readonly parameters: readonly ts.ParameterDeclaration[];
}

/** `undefined` means the name is unknowable at parse time: callers must refuse, not ignore. */
function memberName(node: ts.ClassElement): string | undefined {
  const nameNode = 'name' in node ? (node.name as ts.Node | undefined) : undefined;
  if (!nameNode) return undefined;
  // A private identifier's `.text` keeps the `#`, so `#update` never matches a required member.
  if (ts.isIdentifier(nameNode) || ts.isPrivateIdentifier(nameNode)) return nameNode.text;
  if (ts.isStringLiteral(nameNode)) return nameNode.text;
  if (ts.isComputedPropertyName(nameNode)) {
    const expr = nameNode.expression;
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
    return undefined;
  }
  return undefined;
}

function isStatic(node: ts.ClassElement): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) ?? false)
  );
}

/** An `unmodelled` member (unreadable parameter list) must be refused, never dropped. */
type MemberScan =
  | { readonly name: string; readonly kind: 'signature'; readonly member: Member }
  | { readonly name: string; readonly kind: 'unmodelled'; readonly why: string }
  | undefined;

function memberSignature(node: ts.ClassElement): MemberScan {
  const name = memberName(node);
  if (name === undefined) return undefined;
  if (!REQUIRED_MEMBERS.includes(name as (typeof REQUIRED_MEMBERS)[number])) return undefined;

  if (isStatic(node)) {
    return { name, kind: 'unmodelled', why: `\`static ${name}\` is not the instance member` };
  }
  if (ts.isMethodDeclaration(node)) {
    return { name, kind: 'signature', member: { parameters: [...node.parameters] } };
  }
  if (ts.isPropertyDeclaration(node)) {
    const init = node.initializer;
    if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
      return { name, kind: 'signature', member: { parameters: [...init.parameters] } };
    }
    return {
      name,
      kind: 'unmodelled',
      why: `\`${name}\` is a property whose initializer is not a function expression, so its parameter list cannot be read`,
    };
  }
  return {
    name,
    kind: 'unmodelled',
    why: `\`${name}\` is declared in a shape whose parameter list cannot be read (accessor, index signature or overload)`,
  };
}

function className(node: ts.ClassDeclaration | ts.ClassExpression): string {
  if (node.name) return node.name.text;
  const parent = node.parent as ts.Node | undefined;
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    return parent.name.text;
  }
  if (parent && ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) {
    return parent.name.text;
  }
  return '<anonymous class>';
}

function declaresResourceProvider(
  node: ts.ClassDeclaration | ts.ClassExpression,
  sf: ts.SourceFile
): boolean {
  return (
    node.heritageClauses?.some(
      (clause) =>
        clause.token === ts.SyntaxKind.ImplementsKeyword &&
        clause.types.some((t) => t.expression.getText(sf) === 'ResourceProvider')
    ) ?? false
  );
}

/** Aliased imports are deliberately not collected, so the classifier refuses them. */
function updateContextLocalNames(sf: ts.SourceFile, filePath: string): Set<string> {
  const names = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const spec = stmt.moduleSpecifier;
    if (!ts.isStringLiteral(spec)) continue;
    const resolved = resolve(filePath, '..', spec.text.replace(/\.js$/, '.ts'));
    if (!resolved.endsWith(UPDATE_CONTEXT_MODULE_SUFFIX)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (!element.propertyName && element.name.text === 'UpdateContext') {
        names.add(element.name.text);
      }
    }
  }
  return names;
}

function isUpdateContextType(type: ts.TypeNode | undefined, names: ReadonlySet<string>): boolean {
  if (!type) return false;
  if (ts.isTypeReferenceNode(type)) {
    return ts.isIdentifier(type.typeName) && names.has(type.typeName.text);
  }
  if (ts.isUnionTypeNode(type)) {
    let sawContext = false;
    for (const member of type.types) {
      if (isUpdateContextType(member, names)) {
        sawContext = true;
        continue;
      }
      if (
        member.kind === ts.SyntaxKind.UndefinedKeyword ||
        member.kind === ts.SyntaxKind.NullKeyword ||
        (ts.isLiteralTypeNode(member) && member.literal.kind === ts.SyntaxKind.NullKeyword)
      ) {
        continue;
      }
      return false;
    }
    return sawContext;
  }
  return false;
}

export function analyzeSource(
  filePath: string,
  text: string,
  fileLabel: string
): { readonly classes: ProviderClass[]; readonly refusals: Refusal[] } {
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const contextNames = updateContextLocalNames(sf, filePath);
  const classes: ProviderClass[] = [];
  const refusals: Refusal[] = [];

  const refuse = (name: string, reason: string): void => {
    refusals.push({ file: fileLabel, name, reason });
  };

  // A file that fails to parse yields zero classes, which looks the same as a clean file.
  const diagnostics =
    (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) {
    refuse('<file>', `${diagnostics.length} parse diagnostic(s); it contributes no classes`);
  }

  const walk = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const name = className(node);
      const members = new Map<string, Member>();
      const unmodelled: { readonly name: string; readonly why: string }[] = [];
      let unnameableMember = false;
      for (const element of node.members) {
        const found = memberSignature(element);
        if (!found) {
          if (memberName(element) === undefined && !ts.isSemicolonClassElement(element)) {
            unnameableMember = true;
          }
          continue;
        }
        if (found.kind === 'signature') members.set(found.name, found.member);
        else unmodelled.push({ name: found.name, why: found.why });
      }
      const present = REQUIRED_MEMBERS.filter((m) => members.has(m));
      const implementsInterface = declaresResourceProvider(node, sf);
      const extendsSomething =
        node.heritageClauses?.some((c) => c.token === ts.SyntaxKind.ExtendsKeyword) ?? false;

      // Gate every refusal arm on this: a single incidental `create`/`delete` (cache, factory) is
      // not a provider.
      const namesUpdate = members.has('update') || unmodelled.some((u) => u.name === 'update');
      const plausibleProvider = implementsInterface || present.length >= 2 || namesUpdate;

      const shapeRefusals: string[] = [];
      for (const u of unmodelled) {
        if (plausibleProvider && !members.has(u.name)) shapeRefusals.push(u.why);
      }
      if (unnameableMember && plausibleProvider && present.length !== REQUIRED_MEMBERS.length) {
        shapeRefusals.push(
          'a member has a computed name this checker cannot resolve, so it may be one of create/update/delete'
        );
      }
      if (extendsSomething && plausibleProvider && present.length !== REQUIRED_MEMBERS.length) {
        shapeRefusals.push(
          `it extends a base class and declares only ${present.length} of create/update/delete itself, so the rest may be inherited`
        );
      }
      if (shapeRefusals.length > 0) {
        for (const why of shapeRefusals) refuse(name, why);
      } else if (present.length === REQUIRED_MEMBERS.length) {
        const update = members.get('update');
        /** c8 ignore next -- unreachable */
        if (!update) return;
        const params = update.parameters;
        const defaulted = params.find((param) => param.initializer !== undefined);
        if (defaulted) {
          // A default lowers `update.length` below the declared arity, which the unit suite's
          // runtime check relies on.
          refuse(
            name,
            `update()'s \`${defaulted.name.getText(sf)}\` parameter has a default value, which lowers \`update.length\` below its declared arity and breaks the source-vs-runtime equivalence`
          );
        } else if (params.length < 5) {
          refuse(
            name,
            `update() declares ${params.length} parameters; ResourceProvider.update takes 5 plus an optional context`
          );
        } else if (params.length === 5) {
          classes.push({ name, file: fileLabel, verdict: 'omits', updateParams: params.length });
        } else if (params.length === 6) {
          const context = params[5];
          // A rest element's name is also an identifier, so `dotDotDotToken` needs its own check.
          if (!ts.isIdentifier(context.name) || context.dotDotDotToken) {
            refuse(name, "update()'s 6th parameter is destructured or a rest element");
          } else if (!context.type) {
            refuse(name, "update()'s 6th parameter has no type annotation");
          } else if (isUpdateContextType(context.type, contextNames)) {
            classes.push({ name, file: fileLabel, verdict: 'declares', updateParams: params.length });
          } else {
            refuse(
              name,
              `update()'s 6th parameter is typed \`${context.type.getText(sf)}\`, which is not \`UpdateContext\` imported from ${UPDATE_CONTEXT_MODULE_SUFFIX}`
            );
          }
        } else {
          refuse(name, `update() declares ${params.length} parameters; at most 6 are modelled`);
        }
      } else if (implementsInterface || present.length >= 2 || members.has('update')) {
        // `members.has('update')` keeps a class declaring only `update` from being silently
        // dropped.
        refuse(
          name,
          `declares ${present.length} of create/update/delete (${present.join(', ') || 'none'})${
            implementsInterface ? ' while implementing ResourceProvider' : ''
          } — an inherited or otherwise unmodelled member`
        );
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return { classes, refusals };
}

function moduleSiblingFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (
        entry.isFile() &&
        /\.(?:ts|mts|cts)$/.test(entry.name) &&
        !entry.name.endsWith('.d.ts') &&
        !entry.name.endsWith('.test.ts')
      ) {
        out.push(path);
      }
    }
  };
  walk(root);
  return out.sort();
}

export function buildReport(providersDir: string): Report {
  const entries = readdirSync(providersDir, { withFileTypes: true });
  // `.mts` / `.cts` too, or a provider written in one is silently invisible.
  const files = entries
    .filter((e) => e.isFile() && /\.(?:ts|mts|cts)$/.test(e.name) && !e.name.endsWith('.d.ts'))
    .map((e) => e.name)
    .sort();
  const classes: ProviderClass[] = [];
  const refusals: Refusal[] = [];
  // Not recursive on purpose: subdirectories are refused, except provider companion and
  // module-split directories.
  const companions = new Set<string>();
  for (const file of files) {
    for (const companion of companionFiles(join(providersDir, file))) {
      companions.add(relative(providersDir, companion).split(sep).join('/'));
    }
    const stem = file.replace(/\.(?:ts|mts|cts)$/, '');
    if (!stem.endsWith('-provider') && entries.some((e) => e.isDirectory() && e.name === stem)) {
      for (const moved of moduleSiblingFiles(join(providersDir, stem))) {
        companions.add(relative(providersDir, moved).split(sep).join('/'));
      }
    }
  }
  for (const entry of entries.filter((e) => e.isDirectory())) {
    if ([...companions].some((c) => c.startsWith(`${entry.name}/`))) continue;
    refusals.push({
      file: `${entry.name}/`,
      name: '<directory>',
      reason:
        'the provider scan is not recursive, so every provider under this subdirectory would be invisible',
    });
  }
  files.push(...companions);
  for (const file of files) {
    const filePath = join(providersDir, file);
    const text = readFileSync(filePath, 'utf8');
    const parsed = analyzeSource(filePath, text, file);
    classes.push(...parsed.classes);
    refusals.push(...parsed.refusals);
  }
  classes.sort((a, b) => a.name.localeCompare(b.name));
  return {
    providersDir,
    files,
    classes,
    declaring: classes.filter((c) => c.verdict === 'declares').map((c) => c.name),
    omitting: classes.filter((c) => c.verdict === 'omits').map((c) => c.name),
    refusals,
  };
}

export interface Finding {
  readonly kind:
    | 'new-omitting'
    | 'newly-declaring'
    | 'stale-entry'
    | 'duplicate-name'
    | 'refusal'
    | 'floor';
  readonly message: string;
}

export function findViolations(report: Report, allowList: readonly string[]): Finding[] {
  const findings: Finding[] = [];
  const allowed = new Set(allowList);

  const seen = new Set<string>();
  for (const cls of report.classes) {
    if (seen.has(cls.name)) {
      findings.push({
        kind: 'duplicate-name',
        message: `provider class name \`${cls.name}\` is declared more than once (last in ${cls.file}); the allow-list is keyed by class name and cannot address either one`,
      });
    }
    seen.add(cls.name);
  }

  for (const refusal of report.refusals) {
    findings.push({
      kind: 'refusal',
      message: `${refusal.file}: \`${refusal.name}\` — ${refusal.reason}. This shape is not modelled; extend scripts/check-provider-update-context.ts rather than working around it.`,
    });
  }

  const newOmitting = report.omitting.filter((n) => !allowed.has(n));
  if (newOmitting.length > 0) {
    findings.push({
      kind: 'new-omitting',
      message: `${newOmitting.length} provider(s) drop \`update()\`'s \`context?: UpdateContext\` parameter and are not recorded as known: ${newOmitting.join(', ')}. Declare the parameter (and call assertRegionMatch ahead of every mutating step — issue #2613 remedy 2); only add the name to OMITS_UPDATE_CONTEXT in scripts/check-provider-update-context.ts if you deliberately cannot.`,
    });
  }

  const newlyDeclaring = report.declaring.filter((n) => allowed.has(n));
  if (newlyDeclaring.length > 0) {
    findings.push({
      kind: 'newly-declaring',
      message: `good news — ${newlyDeclaring.length} provider(s) now declare \`context?: UpdateContext\`: ${newlyDeclaring.join(', ')}. Delete them from OMITS_UPDATE_CONTEXT in scripts/check-provider-update-context.ts so the list keeps ratcheting.`,
    });
  }

  // Refused providers count as known, or they are also reported stale and their live entry gets
  // deleted.
  const known = new Set([
    ...report.classes.map((c) => c.name),
    ...report.refusals.map((r) => r.name),
  ]);
  const stale = allowList.filter((n) => !known.has(n));
  if (stale.length > 0) {
    findings.push({
      kind: 'stale-entry',
      message: `OMITS_UPDATE_CONTEXT names ${stale.length} provider(s) that no longer exist under ${report.providersDir}: ${stale.join(', ')}. Remove or rename the entries.`,
    });
  }

  if (report.files.length < FLOORS.files) {
    findings.push({
      kind: 'floor',
      message: `scanned ${report.files.length} files, floor is ${FLOORS.files} — the walker is not seeing the provider tree`,
    });
  }
  if (report.classes.length < FLOORS.providerClasses) {
    findings.push({
      kind: 'floor',
      message: `found ${report.classes.length} provider classes, floor is ${FLOORS.providerClasses} — the class detector is not seeing the providers`,
    });
  }
  if (report.declaring.length < FLOORS.declaring) {
    findings.push({
      kind: 'floor',
      message: `only ${report.declaring.length} providers classify as declaring, floor is ${FLOORS.declaring} — the parameter classifier has collapsed`,
    });
  }

  return findings;
}

const IMPORT_LINE = "import type { UpdateContext } from '../../types/resource.js';\n";

interface ProbeCase {
  readonly label: string;
  readonly source: string;
  readonly expect: Verdict | 'refused' | 'ignored';
  /** Required on every `refused` case, so one refusal arm cannot pass as another. */
  readonly expectReason?: string;
}

// Self-probes catch a classifier degrading to "everything declares", which no count or floor can
// see.
export const SELF_PROBE_CASES: readonly ProbeCase[] = [
  {
    label: 'five-parameter update — the defect this fence exists for',
    expect: 'omits',
    source: `export class P implements ResourceProvider {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'six-parameter update with UpdateContext',
    expect: 'declares',
    source: `${IMPORT_LINE}export class P implements ResourceProvider {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object, context?: UpdateContext): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'NON-async update declaring the context still counts',
    expect: 'declares',
    source: `${IMPORT_LINE}export class P implements ResourceProvider {
      create(a: string): Promise<void> {}
      update(a: string, b: string, c: string, d: object, e: object, context?: UpdateContext): Promise<void> {}
      delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'no `implements` clause — membership decides, not the keyword',
    expect: 'omits',
    source: `export class P {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'context typed `unknown` is not a declaration',
    expect: 'refused',
    expectReason: 'typed `unknown`',
    source: `export class P implements ResourceProvider {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object, context?: unknown): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'context typed with a DIFFERENT context type is not a declaration',
    expect: 'refused',
    expectReason: 'typed `DeleteContext`',
    source: `import type { DeleteContext } from '../../types/resource.js';
    export class P implements ResourceProvider {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object, context?: DeleteContext): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'UpdateContext imported from somewhere else is not the shared type',
    expect: 'refused',
    expectReason: 'is not `UpdateContext` imported from',
    source: `import type { UpdateContext } from './local-shim.js';
    export class P implements ResourceProvider {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object, context?: UpdateContext): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'an ALIASED import is refused rather than modelled',
    expect: 'refused',
    expectReason: 'typed `Ctx`',
    source: `import type { UpdateContext as Ctx } from '../../types/resource.js';
    export class P implements ResourceProvider {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object, context?: Ctx): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'a destructured 6th parameter is refused',
    expect: 'refused',
    expectReason: 'destructured or a rest element',
    source: `${IMPORT_LINE}export class P implements ResourceProvider {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object, { expectedRegion }: UpdateContext): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'a 7th parameter is refused',
    expect: 'refused',
    expectReason: 'at most 6 are modelled',
    source: `${IMPORT_LINE}export class P implements ResourceProvider {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object, context: UpdateContext, extra: string): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'a class missing `update` while implementing the interface is refused',
    expect: 'refused',
    expectReason: 'while implementing ResourceProvider',
    source: `export class P implements ResourceProvider {
      async create(a: string): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'a helper class with none of the three members is ignored',
    expect: 'ignored',
    source: `export class Helper {
      toKey(a: string): string { return a; }
    }`,
  },
  {
    label: 'a REST 6th parameter is refused, not read as a declaration',
    expect: 'refused',
    expectReason: 'destructured or a rest element',
    source: `${IMPORT_LINE}export class P implements ResourceProvider {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object, ...context: UpdateContext[]): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'a class EXPRESSION assigned to a binding is classified, not skipped',
    expect: 'omits',
    source: `export const SneakyProvider = class {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object): Promise<void> {}
      async delete(a: string): Promise<void> {}
    };`,
  },
  {
    label: 'a class declaring ONLY update is refused, not silently dropped',
    expect: 'refused',
    expectReason: 'declares 1 of create/update/delete',
    source: `export class P {
      async update(a: string, b: string, c: string, d: object, e: object): Promise<void> {}
    }`,
  },
  {
    label: 'UpdateContext from a `mytypes/resource.js` sibling is not the shared type',
    expect: 'refused',
    expectReason: 'is not `UpdateContext` imported from',
    source: `import type { UpdateContext } from '../../mytypes/resource.js';
    export class P implements ResourceProvider {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object, context?: UpdateContext): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'an update() with fewer than five parameters is refused',
    expect: 'refused',
    expectReason: 'ResourceProvider.update takes 5',
    source: `export class P implements ResourceProvider {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'a 6th parameter with NO type annotation is refused',
    expect: 'refused',
    expectReason: 'no type annotation',
    source: `export class P implements ResourceProvider {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object, context): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'update as a function-EXPRESSION property is classified too',
    expect: 'omits',
    source: `export class P {
      create = async function (a: string): Promise<void> {};
      update = async function (a: string, b: string, c: string, d: object, e: object): Promise<void> {};
      delete = async function (a: string): Promise<void> {};
    }`,
  },
  {
    label: 'update as a NON-function property is refused, not dropped',
    expect: 'refused',
    expectReason: 'initializer is not a function expression',
    source: `export class P {
      async create(a: string): Promise<void> {}
      update = makeUpdate();
      delete = makeDelete();
    }`,
  },
  {
    label: 'STRING-LITERAL member names are resolved, not dropped',
    expect: 'omits',
    source: `export class P {
      async 'create'(a: string): Promise<void> {}
      async 'update'(a: string, b: string, c: string, d: object, e: object): Promise<void> {}
      async 'delete'(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'a COMPUTED member name over a string literal is resolved',
    expect: 'omits',
    source: `export class P {
      async create(a: string): Promise<void> {}
      async ['update'](a: string, b: string, c: string, d: object, e: object): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'an unresolvable COMPUTED member name refuses a plausible provider',
    expect: 'refused',
    expectReason: 'computed name this checker cannot resolve',
    source: `const KEY = 'update';
    export class P {
      async create(a: string): Promise<void> {}
      async [KEY](a: string, b: string, c: string, d: object, e: object): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'a STATIC update is not credited as the instance member',
    expect: 'refused',
    expectReason: 'is not the instance member',
    source: `${IMPORT_LINE}export class P {
      async create(a: string): Promise<void> {}
      static async update(a: string, b: string, c: string, d: object, e: object, context?: UpdateContext): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'a STATIC helper beside a real instance update is not refused',
    expect: 'omits',
    source: `export class P {
      async create(a: string): Promise<void> {}
      static async update(x: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'a SUBCLASS short of the triple is refused, since a base may supply it',
    expect: 'refused',
    expectReason: 'extends a base class',
    source: `export class P extends Base {
      async create(a: string): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'CONTROL: a static factory `create` on a helper class is ignored',
    expect: 'ignored',
    source: `export class Config { static create(raw: string): Config { return new Config(); } }`,
  },
  {
    label: 'CONTROL: a `get create()` accessor on a helper class is ignored',
    expect: 'ignored',
    source: `export class Shape {
      get create(): string { return 'x'; }
      set delete(v: boolean) {}
    }`,
  },
  {
    label: 'CONTROL: an options bag with `delete = true` is ignored',
    expect: 'ignored',
    source: `export class Opts { delete = true; create = { retries: 3 }; }`,
  },
  {
    label: 'CONTROL: `class LruCache extends Map` with a `delete` method is ignored',
    expect: 'ignored',
    source: `export class LruCache extends Map<string, string> {
      delete(k: string): boolean { return super.delete(k); }
    }`,
  },
  {
    label: 'CONTROL: a factory subclass declaring only `create` is ignored',
    expect: 'ignored',
    source: `export class WidgetFactory extends BaseFactory {
      create(a: string): void {}
    }`,
  },
  {
    label: 'a subclass naming `update` in an unreadable shape IS refused',
    expect: 'refused',
    expectReason: 'initializer is not a function expression',
    source: `export class P extends Base {
      update = makeUpdate();
    }`,
  },
  {
    label: 'a subclass declaring NONE of the three is ignored, not refused',
    expect: 'ignored',
    source: `export class HostedZoneNameNotFoundError extends Error {
      constructor(message: string) { super(message); }
    }`,
  },
  {
    label: 'a DEFAULTED update parameter is refused',
    expect: 'refused',
    expectReason: 'has a default value',
    source: `${IMPORT_LINE}export class P {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object, context: UpdateContext = {} as UpdateContext): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'a union with null still declares',
    expect: 'declares',
    source: `${IMPORT_LINE}export class P {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object, context: UpdateContext | null): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
  {
    label: 'update as an arrow-function PROPERTY is classified, not skipped',
    expect: 'omits',
    source: `export class P {
      create = async (a: string): Promise<void> => {};
      update = async (a: string, b: string, c: string, d: object, e: object): Promise<void> => {};
      delete = async (a: string): Promise<void> => {};
    }`,
  },
  {
    // Deliberately has no class, so only the parse-diagnostic arm can make this `refused`.
    label: 'a file that does not PARSE is refused, not silently classless',
    expect: 'refused',
    expectReason: 'parse diagnostic(s)',
    source: 'export const broken = ((( ;',
  },
  {
    label: 'a union with undefined still declares',
    expect: 'declares',
    source: `${IMPORT_LINE}export class P {
      async create(a: string): Promise<void> {}
      async update(a: string, b: string, c: string, d: object, e: object, context?: UpdateContext | undefined): Promise<void> {}
      async delete(a: string): Promise<void> {}
    }`,
  },
];

export interface SelfProbeFailure {
  readonly label: string;
  readonly expected: string;
  readonly actual: string;
}

export function runSelfProbes(providersDir: string): SelfProbeFailure[] {
  const failures: SelfProbeFailure[] = [];
  // Test seam: lets the spawned binary prove `main()` still runs the self-probes.
  if (process.env.CDKD_SELF_PROBE_FORCE_FAIL === '1') {
    failures.push({ label: 'forced by CDKD_SELF_PROBE_FORCE_FAIL', expected: 'n/a', actual: 'n/a' });
  }
  for (const probe of SELF_PROBE_CASES) {
    const parsed = analyzeSource(join(providersDir, '__self-probe.ts'), probe.source, '__probe');
    let actual: string;
    if (parsed.refusals.length > 0) actual = 'refused';
    else if (parsed.classes.length === 0) actual = 'ignored';
    else actual = parsed.classes[0].verdict;
    if (actual !== probe.expect) {
      failures.push({ label: probe.label, expected: probe.expect, actual });
      continue;
    }
    if (probe.expectReason !== undefined) {
      const reasons = parsed.refusals.map((r) => r.reason).join(' | ');
      if (!reasons.includes(probe.expectReason)) {
        failures.push({
          label: probe.label,
          expected: `refused with a reason containing "${probe.expectReason}"`,
          actual: `refused with: ${reasons}`,
        });
      }
    }
  }
  return failures;
}

function parseArgs(argv: readonly string[]): { providersDir: string; json: boolean } {
  let providersDir = DEFAULT_PROVIDERS_DIR;
  let json = false;
  for (const arg of argv) {
    if (arg === '--json') {
      json = true;
    } else if (arg.startsWith('--providers-dir=')) {
      const value = arg.slice('--providers-dir='.length);
      if (value === '') throw new Error('--providers-dir= requires a value');
      providersDir = resolve(value);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { providersDir, json };
}

function main(argv: readonly string[]): number {
  const { providersDir, json } = parseArgs(argv);

  const probeFailures = runSelfProbes(providersDir);
  if (probeFailures.length > 0) {
    for (const f of probeFailures) {
      process.stderr.write(
        `self-probe FAILED: ${f.label} — expected ${f.expected}, got ${f.actual}\n`
      );
    }
    process.stderr.write('the classifier is broken; the real-tree result below is meaningless\n');
    return 1;
  }

  const report = buildReport(providersDir);
  const findings = findViolations(report, OMITS_UPDATE_CONTEXT);

  if (json) {
    process.stdout.write(`${JSON.stringify({ report, findings }, undefined, 2)}\n`);
  } else {
    process.stdout.write(
      `${report.files.length} files, ${report.classes.length} provider classes: ` +
        `${report.declaring.length} declare update()'s UpdateContext parameter, ` +
        `${report.omitting.length} do not.\n`
    );
    if (report.omitting.length > 0) {
      process.stdout.write(`\nWithout the parameter (issue #2613 remedy 2 worklist):\n`);
      for (const name of report.omitting) process.stdout.write(`  ${name}\n`);
    }
  }

  for (const finding of findings) {
    process.stderr.write(`[${finding.kind}] ${finding.message}\n`);
  }
  return findings.length > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}
