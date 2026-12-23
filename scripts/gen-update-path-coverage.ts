import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-v6';
import { parseProviderSource } from './gen-property-coverage.ts';
import { escapeCell } from './markdown-table.ts';
import { companionFiles } from './provider-companion-files.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');
const PROVIDERS_DIR = resolve(repoRoot, 'src/provisioning/providers');
const FIXTURE_DIR = resolve(repoRoot, 'tests/fixtures/cfn-schemas');
const RULES_FILE = resolve(repoRoot, 'src/analyzer/replacement-rules/rules.ts');
const OUT_JSON = resolve(repoRoot, 'docs/_generated/update-path-coverage.json');
const OUT_MD = resolve(repoRoot, 'docs/_generated/update-path-coverage.md');

export interface AllowListEntry {
  readonly rationale: string;
}

const DELETE_TIME = (reader: string): AllowListEntry => ({
  rationale: `delete-time input: ${reader} reads it from the record the update rewrites`,
});
export const UPDATE_PATH_ALLOW_LIST: ReadonlyMap<string, AllowListEntry> = new Map<
  string,
  AllowListEntry
>([
  ['AWS::AppConfig::Environment#DeletionProtectionCheck', DELETE_TIME('DeleteEnvironment (#5875)')],
  ['AWS::ECR::Repository#EmptyOnDelete', DELETE_TIME("DeleteRepository's force flag (#1340)")],
  [
    'AWS::LakeFormation::DataLakeSettings#MutationType',
    { rationale: 'update() refuses a change of it before any call (#8998)' },
  ],
  ['AWS::KMS::Key#PendingWindowInDays', DELETE_TIME('ScheduleKeyDeletion')],
  ...(['Count', 'Handle', 'Timeout'] as const).map(
    (prop): [string, AllowListEntry] => [
      `AWS::CloudFormation::WaitCondition#${prop}`,
      {
        rationale:
          'never sent to AWS: it parameterizes the S3 signal poll, which a change re-runs ' +
          '(update() waits again; #6694)',
      },
    ]
  ),
  [
    'AWS::ElasticLoadBalancingV2::TargetGroup#QuicCidEncryption',
    {
      rationale:
        'every member is read-only (the secret ELB manages once QuicCidEncryptionEnabled is set): ' +
        'a template has nothing in it to send',
    },
  ],
  [
    'AWS::ApiGateway::RestApi#CloneFrom',
    {
      rationale:
        'create-time input: CreateRestApi clones from it and no UpdateRestApi patch path takes it; ' +
        'CloudFormation documents No interruption (unmeasured)',
    },
  ],
  [
    'AWS::CodeCommit::Repository#Code',
    {
      rationale:
        'create-time seed commit: CloudFormation documents that Code is used only at creation and ' +
        'ignored on update',
    },
  ],
  ...['RestoreToTime', 'RestoreType', 'UseLatestRestorableTime'].map(
    (p): [string, AllowListEntry] => [
      `AWS::DocDB::DBCluster#${p}`,
      {
        rationale:
          "restore-time input read by the create alone; CloudFormation's update sends nothing for it " +
          '(measured, #5628)',
      },
    ]
  ),
  ...['Domain', 'PublicIpv4Pool'].map((p): [string, AllowListEntry] => [
    `AWS::EC2::EIP#${p}`,
    {
      rationale:
        'no EC2 call moves an allocated address; CloudFormation neither replaces nor changes it ' +
        '(measured, #5449)',
    },
  ]),
  ...['AdditionalInfo', 'PropagateTagsToVolumeOnCreation'].map((p): [string, AllowListEntry] => [
    `AWS::EC2::Instance#${p}`,
    {
      rationale: 'applied at launch only; a change to a running instance changes nothing (measured, #5630)',
    },
  ]),
  [
    'AWS::Events::EventBus#EventSourceName',
    {
      rationale:
        'create-time partner-source binding: UpdateEventBus has no such member; CloudFormation ' +
        'documents No interruption (unmeasured)',
    },
  ],
  [
    'AWS::Glue::Trigger#StartOnCreation',
    {
      rationale:
        'create-time action: TriggerUpdate has no such member; CloudFormation documents No ' +
        'interruption (unmeasured)',
    },
  ],
  [
    'AWS::RDS::DBCluster#MasterUsername',
    {
      rationale:
        'ModifyDBCluster has no such member; CloudFormation completes the update in place and keeps ' +
        'the old user (measured, #5467)',
    },
  ],
  [
    'AWS::ECS::TaskDefinition#TrustedExecutionConfiguration',
    {
      rationale:
        "refused: updateTaskDefinition refuses every changed key but Tags through a loop over the bag's " +
        'keys, which names no property (#6301)',
    },
  ],
  [
    'AWS::CloudFormation::Stack#TemplateURL',
    {
      rationale:
        "informational: the update deploys the child from the assembly's local template " +
        "(Metadata['aws:asset:path']), so a changed child template is applied without reading the URL",
    },
  ],
  [
    'AWS::Glue::SecurityConfiguration#EncryptionConfiguration',
    {
      rationale:
        'refused: the update refuses every change with ResourceUpdateNotSupportedError, as Glue has no ' +
        'UpdateSecurityConfiguration',
    },
  ],
]);

export const allowKey = (resourceType: string, prop: string): string => `${resourceType}#${prop}`;

interface ModuleInfo {
  readonly file: string;
  readonly sf: ts.SourceFile;
  readonly decls: Map<string, ts.Node>;
  readonly imports: Map<string, { file: string; name: string }>;
}

export interface SourceHost {
  read(file: string): string | null;
}

const diskHost: SourceHost = {
  read: (file) => (existsSync(file) ? readFileSync(file, 'utf8') : null),
};

function resolveImport(from: string, spec: string, host: SourceHost): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(from), spec);
  const candidates = [
    base.replace(/\.js$/, '.ts'),
    `${base}.ts`,
    join(base.replace(/\.js$/, ''), 'index.ts'),
  ];
  for (const c of candidates) if (host.read(c) !== null) return c;
  return null;
}

export class ModuleIndex {
  private readonly cache = new Map<string, ModuleInfo | null>();
  private readonly host: SourceHost;
  constructor(host: SourceHost = diskHost) {
    this.host = host;
  }

  get(file: string): ModuleInfo | null {
    if (this.cache.has(file)) return this.cache.get(file)!;
    const text = this.host.read(file);
    if (text === null) {
      this.cache.set(file, null);
      return null;
    }
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const decls = new Map<string, ts.Node>();
    const imports = new Map<string, { file: string; name: string }>();
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) decls.set(stmt.name.text, stmt);
      else if (ts.isVariableStatement(stmt)) {
        for (const d of stmt.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) decls.set(d.name.text, d);
        }
      } else if (ts.isClassDeclaration(stmt) && stmt.name) decls.set(stmt.name.text, stmt);
      else if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        stmt.importClause &&
        !stmt.importClause.isTypeOnly
      ) {
        const target = resolveImport(file, stmt.moduleSpecifier.text, this.host);
        if (target === null) continue;
        const bindings = stmt.importClause.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if (el.isTypeOnly) continue;
            imports.set(el.name.text, {
              file: target,
              name: (el.propertyName ?? el.name).text,
            });
          }
        }
      } else if (
        ts.isExportDeclaration(stmt) &&
        stmt.moduleSpecifier &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        const target = resolveImport(file, stmt.moduleSpecifier.text, this.host);
        if (target === null) continue;
        for (const el of stmt.exportClause.elements) {
          imports.set(el.name.text, { file: target, name: (el.propertyName ?? el.name).text });
        }
      }
    }
    const info: ModuleInfo = { file, sf, decls, imports };
    this.cache.set(file, info);
    return info;
  }

  resolve(file: string, name: string, depth = 0): { file: string; node: ts.Node } | null {
    if (depth > 8) return null;
    const mod = this.get(file);
    if (!mod) return null;
    const local = mod.decls.get(name);
    if (local) return { file, node: local };
    const imp = mod.imports.get(name);
    if (imp) return this.resolve(imp.file, imp.name, depth + 1);
    return null;
  }
}

/**
 * Narrow only on the resource type under update; a referenced resource's `Type` says nothing about
 * it.
 */
export function isResourceTypeOperand(e: ts.Expression): boolean {
  const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : null;
  return name === 'resourceType' || name === 'type';
}

function typeComparison(expr: ts.Expression): { literal: string; equal: boolean } | null {
  let e = expr;
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  if (!ts.isBinaryExpression(e)) return null;
  const op = e.operatorToken.kind;
  const equal =
    op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
  const notEqual =
    op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
  if (!equal && !notEqual) return null;
  for (const [lit, other] of [
    [e.left, e.right],
    [e.right, e.left],
  ] as const) {
    if (
      ts.isStringLiteralLike(lit) &&
      /^AWS::[\w]+::[\w]+$/.test(lit.text) &&
      isResourceTypeOperand(other)
    ) {
      return { literal: lit.text, equal };
    }
  }
  return null;
}

export function branchReach(
  expr: ts.Expression,
  resourceType: string
): { then: boolean; else: boolean } | null {
  let e = expr;
  while (ts.isParenthesizedExpression(e)) e = e.expression;
  const cmp = typeComparison(e);
  if (cmp) {
    const match = (cmp.literal === resourceType) === cmp.equal;
    return { then: match, else: !match };
  }
  if (!ts.isBinaryExpression(e)) return null;
  const op = e.operatorToken.kind;
  if (op !== ts.SyntaxKind.AmpersandAmpersandToken && op !== ts.SyntaxKind.BarBarToken) return null;
  const left = branchReach(e.left, resourceType);
  const right = branchReach(e.right, resourceType);
  if (!left && !right) return null;
  const any = { then: true, else: true };
  const l = left ?? any;
  const r = right ?? any;
  return op === ts.SyntaxKind.AmpersandAmpersandToken
    ? { then: l.then && r.then, else: l.else || r.else }
    : { then: l.then || r.then, else: l.else && r.else };
}

export function endsClause(statements: ts.NodeArray<ts.Statement> | readonly ts.Statement[]): boolean {
  const last = statements[statements.length - 1];
  if (!last) return false;
  if (ts.isBlock(last)) return endsClause(last.statements);
  if (ts.isIfStatement(last)) {
    return (
      last.elseStatement !== undefined &&
      endsClause([last.thenStatement]) &&
      endsClause([last.elseStatement])
    );
  }
  return ts.isBreakStatement(last) || ts.isReturnStatement(last) || ts.isThrowStatement(last);
}

function isInvokedOrBound(n: ts.PropertyAccessExpression): boolean {
  const p = n.parent;
  if (ts.isCallExpression(p) && p.expression === n) return true;
  return (
    ts.isPropertyAccessExpression(p) &&
    p.expression === n &&
    ['call', 'apply', 'bind'].includes(p.name.text)
  );
}

function isObjectLiteralKey(node: ts.Node): boolean {
  const p = node.parent;
  if (!p) return false;
  if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name === node) return true;
  if (ts.isPropertyDeclaration(p) && p.name === node) return true;
  return false;
}

export interface WalkInput {
  readonly cls: ts.ClassDeclaration;
  readonly file: string;
  readonly companions: ReadonlyMap<string, { file: string; fn: ts.FunctionDeclaration }>;
  readonly index: ModuleIndex;
}

export interface WalkOutput {
  readonly reads: ReadonlySet<string>;
  readonly hasUpdate: boolean;
  readonly unresolved: ReadonlySet<string>;
}

/**
 * These declare property names without acting on them; walking one would count every listed name
 * as read.
 */
const DECLARATIVE_FIELDS: ReadonlySet<string> = new Set([
  'handledProperties',
  'unhandledByDesign',
  'removalDefaults',
  'removalHandledInUpdate',
]);

export function classMembers(
  cls: ts.ClassDeclaration,
  file: string,
  index: ModuleIndex
): Map<string, { node: ts.Node; file: string }> {
  const out = new Map<string, { node: ts.Node; file: string }>();
  let current: { cls: ts.ClassDeclaration; file: string } | null = { cls, file };
  for (let depth = 0; current && depth < 8; depth++) {
    for (const m of current.cls.members) {
      if (!m.name || !ts.isIdentifier(m.name) || out.has(m.name.text)) continue;
      if (DECLARATIVE_FIELDS.has(m.name.text)) continue;
      const body =
        ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m)
          ? m.body
          : ts.isPropertyDeclaration(m)
            ? m.initializer
            : undefined;
      if (body) out.set(m.name.text, { node: body, file: current.file });
    }
    const ext: ts.HeritageClause | undefined = current.cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword);
    const base: ts.Expression | undefined = ext?.types[0]?.expression;
    const hit: { file: string; node: ts.Node } | null =
      base && ts.isIdentifier(base) ? index.resolve(current.file, base.text) : null;
    current = hit && ts.isClassDeclaration(hit.node) ? { cls: hit.node, file: hit.file } : null;
  }
  return out;
}

interface Effect {
  readonly hard: boolean;
  readonly refuse: boolean;
  readonly warn: boolean;
}
const NO_EFFECT: Effect = { hard: false, refuse: false, warn: false };
const orEffect = (a: Effect, b: Effect): Effect => ({
  hard: a.hard || b.hard,
  refuse: a.refuse || b.refuse,
  warn: a.warn || b.warn,
});

function sinkOf(n: ts.Node): Effect | null {
  if (ts.isNewExpression(n) && ts.isIdentifier(n.expression)) {
    const name = n.expression.text;
    if (name === 'ResourceUpdateNotSupportedError') return { hard: true, refuse: true, warn: false };
    if (/Command$/.test(name)) return { hard: true, refuse: false, warn: false };
  }
  if (ts.isCallExpression(n)) {
    const callee = n.expression;
    const name = ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : ts.isIdentifier(callee)
        ? callee.text
        : null;
    if (name === 'send' && ts.isPropertyAccessExpression(callee)) return { hard: true, refuse: false, warn: false };
    if (name !== null && /^waitUntil[A-Z]/.test(name)) return { hard: true, refuse: false, warn: false };
    if (name === 'warn' || name === 'replayWarn') return { hard: false, refuse: false, warn: true };
  }
  return null;
}

function exitsEarly(node: ts.Node): boolean {
  const statements = ts.isBlock(node) ? node.statements : [node as ts.Statement];
  const last = statements[statements.length - 1];
  return last !== undefined && ts.isReturnStatement(last);
}

function rootName(e: ts.Expression): string | null {
  let cur: ts.Expression = e;
  for (;;) {
    if (ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur) || ts.isAsExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      cur = cur.expression;
    } else break;
  }
  return ts.isIdentifier(cur) ? cur.text : null;
}

function boundNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((el) => (ts.isOmittedExpression(el) ? [] : boundNames(el.name)));
}

const isAssignment = (n: ts.Node): n is ts.BinaryExpression =>
  ts.isBinaryExpression(n) &&
  n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
  n.operatorToken.kind <= ts.SyntaxKind.LastAssignment;

function mutatedRoot(n: ts.CallExpression): string | null {
  const callee = n.expression;
  if (!ts.isPropertyAccessExpression(callee)) return null;
  if (['push', 'unshift', 'set', 'add', 'splice'].includes(callee.name.text)) {
    return rootName(callee.expression);
  }
  if (callee.name.text === 'assign' && callee.expression.getText() === 'Object' && n.arguments[0]) {
    return rootName(n.arguments[0]);
  }
  return null;
}

const TYPE_KEY = /^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/;

function literalTableKey(n: ts.Identifier): string | null {
  const p = n.parent;
  if (ts.isElementAccessExpression(p) && p.expression === n) {
    return ts.isStringLiteralLike(p.argumentExpression) ? p.argumentExpression.text : null;
  }
  if (
    ts.isPropertyAccessExpression(p) &&
    p.expression === n &&
    (p.name.text === 'get' || p.name.text === 'has') &&
    ts.isCallExpression(p.parent) &&
    p.parent.expression === p
  ) {
    const key = p.parent.arguments[0];
    return key && ts.isStringLiteralLike(key) ? key.text : null;
  }
  return null;
}

export function walkUpdatePath(input: WalkInput, resourceType: string): WalkOutput {
  const { cls, file, companions, index } = input;
  const members = classMembers(cls, file, index);
  const update = members.get('update');
  const unresolved = new Set<string>();
  if (!update) return { reads: new Set(), hasUpdate: false, unresolved };

  const reads = new Set<string>();

  const resolveTarget = (n: ts.Node, nodeFile: string): { node: ts.Node; file: string } | null => {
    if (ts.isPropertyAccessExpression(n) && n.expression.kind === ts.SyntaxKind.ThisKeyword) {
      const member = members.get(n.name.text);
      if (member) return member;
      const comp = companions.get(n.name.text);
      return comp?.fn.body ? { node: comp.fn.body, file: comp.file } : null;
    }
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'call' &&
      n.arguments[0]?.kind === ts.SyntaxKind.ThisKeyword
    ) {
      let target: ts.Expression = n.expression.expression;
      while (ts.isParenthesizedExpression(target)) target = target.expression;
      if (ts.isExpressionWithTypeArguments(target)) target = target.expression;
      if (ts.isIdentifier(target)) {
        const comp = companions.get(target.text);
        if (comp?.fn.body) return { node: comp.fn.body, file: comp.file };
      }
      return null;
    }
    if (ts.isIdentifier(n) && !isDeclarationName(n)) {
      const hit = index.resolve(nodeFile, n.text);
      // Do not follow classes (e.g. `ReplacementRulesRegistry`) or generated modules: they name
      // nearly every property.
      if (hit && !ts.isClassDeclaration(hit.node) && !hit.file.endsWith('.generated.ts')) return hit;
    }
    return null;
  };

  const effectMemo = new Map<ts.Node, Effect>();
  const effectOf = (node: ts.Node, nodeFile: string, locals?: Map<string, ts.Node>): Effect => {
    let acc = NO_EFFECT;
    const seen = new Set<ts.Node>();
    const visitE = (n: ts.Node, f: string, loc: Map<string, ts.Node> | undefined): void => {
      if (acc.hard && acc.refuse && acc.warn) return;
      if (ts.isIfStatement(n) || ts.isConditionalExpression(n)) {
        const condition = ts.isIfStatement(n) ? n.expression : n.condition;
        const reach = branchReach(condition, resourceType);
        if (reach) {
          visitE(condition, f, loc);
          const [whenTrue, whenFalse] = ts.isIfStatement(n)
            ? [n.thenStatement, n.elseStatement]
            : [n.whenTrue, n.whenFalse];
          if (reach.then) visitE(whenTrue, f, loc);
          if (reach.else && whenFalse) visitE(whenFalse, f, loc);
          return;
        }
      }
      if (ts.isSwitchStatement(n) && isResourceTypeOperand(n.expression)) {
        const clauses = n.caseBlock.clauses;
        const literalOf = (c: ts.CaseOrDefaultClause): string | null =>
          ts.isCaseClause(c) && ts.isStringLiteralLike(c.expression) && /^AWS::/.test(c.expression.text)
            ? c.expression.text
            : null;
        if (clauses.some((c) => literalOf(c) !== null)) {
          let start = clauses.findIndex((c) => literalOf(c) === resourceType);
          if (start < 0) start = clauses.findIndex((c) => ts.isDefaultClause(c));
          for (let i = Math.max(start, 0); start >= 0 && i < clauses.length; i++) {
            for (const st of clauses[i]!.statements) visitE(st, f, loc);
            if (endsClause(clauses[i]!.statements)) break;
          }
          return;
        }
      }
      const sink = sinkOf(n);
      if (sink) acc = orEffect(acc, sink);
      const follow = (target: ts.Node, tf: string): void => {
        if (seen.has(target)) return;
        seen.add(target);
        acc = orEffect(acc, declEffect(target, tf));
      };
      const target = resolveTarget(n, f);
      if (target && (ts.isCallExpression(n.parent) || ts.isCallExpression(n))) follow(target.node, target.file);
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && loc?.has(n.expression.text)) {
        follow(loc.get(n.expression.text)!, f);
      }
      ts.forEachChild(n, (c) => visitE(c, f, loc));
    };
    visitE(node, nodeFile, locals);
    return acc;
  };
  // Cycles answer NO_EFFECT provisionally; frames that saw one stay uncached so they are
  // recomputed.
  const inProgress: ts.Node[] = [];
  const provisional = new Set<ts.Node>();
  const declEffect = (decl: ts.Node, declFile: string): Effect => {
    const cached = effectMemo.get(decl);
    if (cached) return cached;
    const at = inProgress.indexOf(decl);
    if (at >= 0) {
      for (const frame of inProgress.slice(at + 1)) provisional.add(frame);
      return NO_EFFECT;
    }
    inProgress.push(decl);
    const e = effectOf(decl, declFile, localDeclarations(decl));
    inProgress.pop();
    if (provisional.has(decl)) provisional.delete(decl);
    else effectMemo.set(decl, e);
    return e;
  };

  type Mode = 'effect' | 'plain';
  const walked = new Map<ts.Node, Set<string>>();
  const NO_SEED: ReadonlySet<string> = new Set();

  // `null` while being computed is read as "all", so a cycle can only add reads.
  const paramMemo = new Map<string, ReadonlySet<string> | null>();
  const nodeIds = new Map<ts.Node, number>();
  const consumedParams = (
    target: { node: ts.Node; file: string },
    seed: ReadonlySet<string>
  ): ReadonlySet<string> | null => {
    if (!nodeIds.has(target.node)) nodeIds.set(target.node, nodeIds.size);
    const memoKey = `${nodeIds.get(target.node)}|${[...seed].sort().join(',')}`;
    if (paramMemo.has(memoKey)) return paramMemo.get(memoKey)!;
    paramMemo.set(memoKey, null);
    const fn = signatureOf(target.node);
    const unit = makeUnit(target.node, target.file, 'plain', seed);
    unit.settle();
    const names = new Set(
      (fn?.parameters ?? []).flatMap((p) => boundNames(p.name)).filter((n) => unit.consumed.has(n))
    );
    paramMemo.set(memoKey, names);
    return names;
  };

  const walkUnit = (root: ts.Node, rootFile: string, mode: Mode, seed: ReadonlySet<string> = NO_SEED): void => {
    const key = `${mode}|${[...seed].sort().join(',')}`;
    const keys = walked.get(root) ?? new Set<string>();
    if (keys.has(key) || keys.has('effect|')) return;
    keys.add(key);
    walked.set(root, keys);
    const unit = makeUnit(root, rootFile, mode, seed);
    unit.settle();
    unit.run(false);
  };

  function makeUnit(
    root: ts.Node,
    rootFile: string,
    mode: Mode,
    seed: ReadonlySet<string>
  ): { consumed: Set<string>; settle: () => void; run: (collect: boolean) => void } {
    const locals = localDeclarations(root);
    const requestLocals = requestDeclarations(root);
    const subtreeEffect = (n: ts.Node): Effect => effectOf(n, rootFile, locals);
    // An early-return dispatch must test the VALUE: a condition reading the previous side there is
    // change detection.
    const previousNames = previousDerived(root);
    const testsValue = (condition: ts.Expression): boolean => {
      let tainted = false;
      const scan = (x: ts.Node): void => {
        if (tainted) return;
        if (ts.isIdentifier(x) && previousNames.has(x.text)) tainted = true;
        ts.forEachChild(x, scan);
      };
      scan(condition);
      return !tainted;
    };
    const dispatches = (a: ts.Node, b: ts.Node | undefined): boolean =>
      b !== undefined && subtreeEffect(a).hard && subtreeEffect(b).hard;
    const guards = (n: ts.Node | undefined): boolean => {
      if (!n) return false;
      const e = subtreeEffect(n);
      return e.refuse || (e.warn && !exitsEarly(n));
    };

    const consumed = new Set<string>([...seed].filter((k) => !k.startsWith(RETURN_KEY)));
    const returnKeysFor = new Map<ts.CallExpression, Set<string>>();
    const earlyDispatch = new Set<ts.IfStatement>();
    const run = (collect: boolean): void => {
      const visit = (n: ts.Node, eff: boolean, cond: boolean, neg: boolean): void => {
        if (ts.isIfStatement(n)) {
          const reach = branchReach(n.expression, resourceType);
          const condEff =
            eff ||
            ((!reach || reach.then) && guards(n.thenStatement)) ||
            ((!reach || reach.else) && guards(n.elseStatement)) ||
            (!reach && (dispatches(n.thenStatement, n.elseStatement) || earlyDispatch.has(n)));
          visit(n.expression, condEff, true, false);
          if (!reach || reach.then) visit(n.thenStatement, eff, false, false);
          if ((!reach || reach.else) && n.elseStatement) visit(n.elseStatement, eff, false, false);
          return;
        }
        if (ts.isConditionalExpression(n)) {
          const reach = branchReach(n.condition, resourceType);
          visit(
            n.condition,
            eff || guards(n.whenTrue) || guards(n.whenFalse) || (!reach && dispatches(n.whenTrue, n.whenFalse)),
            true,
            false
          );
          if (!reach || reach.then) visit(n.whenTrue, eff, false, false);
          if (!reach || reach.else) visit(n.whenFalse, eff, false, false);
          return;
        }
        if (ts.isSwitchStatement(n)) {
          const clauses = n.caseBlock.clauses;
          const literalOf = (c: ts.CaseOrDefaultClause): string | null =>
            ts.isCaseClause(c) && ts.isStringLiteralLike(c.expression) && /^AWS::/.test(c.expression.text)
              ? c.expression.text
              : null;
          if (isResourceTypeOperand(n.expression) && clauses.some((c) => literalOf(c) !== null)) {
            let start = clauses.findIndex((c) => literalOf(c) === resourceType);
            if (start < 0) start = clauses.findIndex((c) => ts.isDefaultClause(c));
            if (start >= 0) {
              for (let i = start; i < clauses.length; i++) {
                const c = clauses[i]!;
                visitStatements(c.statements, eff);
                if (endsClause(c.statements)) break;
              }
            }
            return;
          }
          const anyEffect =
            clauses.some((c) => guards(ts.factory.createBlock(c.statements))) ||
            clauses.filter((c) => subtreeEffect(ts.factory.createBlock(c.statements)).hard).length >= 2;
          visit(n.expression, eff || anyEffect, true, false);
          for (const c of clauses) {
            if (ts.isCaseClause(c)) visit(c.expression, eff || guards(ts.factory.createBlock(c.statements)), true, false);
            visitStatements(c.statements, eff);
          }
          return;
        }
        if (ts.isBlock(n) || ts.isSourceFile(n) || ts.isModuleBlock(n)) {
          visitStatements(n.statements, eff);
          return;
        }
        if (
          ts.isForOfStatement(n) ||
          ts.isForInStatement(n) ||
          ts.isWhileStatement(n) ||
          ts.isDoStatement(n) ||
          ts.isForStatement(n)
        ) {
          const loopVars =
            (ts.isForOfStatement(n) || ts.isForInStatement(n)) && ts.isVariableDeclarationList(n.initializer)
              ? n.initializer.declarations.flatMap((d) => boundNames(d.name))
              : [];
          const headerEff = eff || guards(n.statement) || loopVars.some((v) => consumed.has(v));
          if (ts.isForOfStatement(n) || ts.isForInStatement(n)) {
            visit(n.expression, headerEff, true, false);
            visit(n.initializer, headerEff, false, false);
          } else if (ts.isForStatement(n)) {
            if (n.initializer) visit(n.initializer, headerEff, false, false);
            if (n.condition) visit(n.condition, headerEff, true, false);
            if (n.incrementor) visit(n.incrementor, eff, false, false);
          } else {
            visit(n.expression, headerEff, true, false);
          }
          visit(n.statement, eff, false, false);
          return;
        }
        if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken) {
          visit(n.operand, eff, cond, !neg);
          return;
        }
        if (ts.isBinaryExpression(n)) {
          const op = n.operatorToken.kind;
          if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
            visit(n.left, eff || guards(n.right), cond || guards(n.right), neg);
            visit(n.right, eff, cond, neg);
            return;
          }
          if (
            cond &&
            (op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken)
          ) {
            visit(n.left, eff, cond, !neg);
            visit(n.right, eff, cond, !neg);
            return;
          }
          if (isAssignment(n)) {
            const target = rootName(n.left);
            visit(n.left, eff, false, false);
            visit(n.right, eff || (target !== null && consumed.has(target)), false, false);
            if (collect && eff && target) consumed.add(target);
            return;
          }
        }
        if (ts.isVariableDeclaration(n)) {
          const names = boundNames(n.name);
          const live = eff || names.some((v) => consumed.has(v));
          const call = n.initializer ? unwrapCall(n.initializer) : undefined;
          if (!eff && call && ts.isObjectBindingPattern(n.name)) {
            const keys = new Set<string>();
            for (const el of n.name.elements) {
              const key = el.propertyName ?? el.name;
              if (
                (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) &&
                boundNames(el.name).some((v) => consumed.has(v))
              ) {
                keys.add(key.text);
              }
            }
            returnKeysFor.set(call, keys);
            visit(n.initializer!, false, false, false);
            visitBinding(n.name, eff);
            return;
          }
          if (n.initializer) visit(n.initializer, live, false, false);
          if (!ts.isIdentifier(n.name)) visitBinding(n.name, eff);
          return;
        }
        if (ts.isReturnStatement(n)) {
          if (!n.expression) return;
          const keys = [...seed].filter((k) => k.startsWith(RETURN_KEY)).map((k) => k.slice(RETURN_KEY.length));
          if (!eff && mode !== 'effect' && keys.length > 0) {
            let e: ts.Expression = n.expression;
            while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isAwaitExpression(e)) e = e.expression;
            if (ts.isObjectLiteralExpression(e)) {
              for (const prop of e.properties) {
                const name = prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) ? prop.name.text : null;
                const live = name !== null && keys.includes(name);
                if (ts.isShorthandPropertyAssignment(prop)) visit(prop.name, live, false, false);
                else if (ts.isPropertyAssignment(prop)) visit(prop.initializer, live, false, false);
                else visit(prop, true, false, false);
              }
              return;
            }
            const call = unwrapCall(e);
            if (call) {
              returnKeysFor.set(call, new Set(keys));
              visit(n.expression, false, false, false);
              return;
            }
          }
          visit(n.expression, eff || mode === 'effect' || keys.length > 0, false, false);
          return;
        }
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === 'get' &&
          n.arguments.length === 1
        ) {
          const entry = keyedEntry(n.expression.expression, n.arguments[0]!, rootFile);
          if (entry) {
            if (!collect) walkUnit(entry.node, entry.file, eff ? 'effect' : 'plain');
            return;
          }
        }
        if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
          const sink = sinkOf(n);
          const target = resolveTarget(ts.isCallExpression(n) ? n.expression : n, rootFile) ??
            (ts.isCallExpression(n) ? resolveTarget(n, rootFile) : null);
          const local =
            ts.isCallExpression(n) && ts.isIdentifier(n.expression) ? locals.get(n.expression.text) : undefined;
          const calleeEffect = target
            ? declEffect(target.node, target.file)
            : local
              ? effectOf(local, rootFile, locals)
              : NO_EFFECT;
          const mutated = ts.isCallExpression(n) ? mutatedRoot(n) : null;
          const args = n.arguments ?? [];
          const composesEffect = args.some((a) => {
            const e = subtreeEffect(a);
            return e.hard || e.warn;
          });
          const base =
            eff || sink !== null || (mutated !== null && consumed.has(mutated)) || composesEffect;
          const calleeUnit = target ?? (local ? { node: local, file: rootFile } : null);
          const fn = calleeUnit ? signatureOf(calleeUnit.node) : undefined;
          const viaCall =
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            n.expression.name.text === 'call' &&
            n.arguments[0]?.kind === ts.SyntaxKind.ThisKeyword;
          const offset = viaCall ? 1 : 0;
          const params = (fn?.parameters ?? []).filter(
            (p) => !(ts.isIdentifier(p.name) && p.name.text === 'this')
          );
          const paramAt = (i: number): ts.ParameterDeclaration | undefined => {
            const j = i - offset;
            if (j < 0) return undefined;
            const last = params[params.length - 1];
            return params[j] ?? (last?.dotDotDotToken ? last : undefined);
          };
          const seedNames = new Set<string>();
          for (const k of returnKeysFor.get(n as ts.CallExpression) ?? []) seedNames.add(RETURN_KEY + k);
          args.forEach((a, i) => {
            const param = paramAt(i);
            const fills =
              ts.isIdentifier(a) && ((requestLocals.has(a.text) && consumed.has(a.text)) || seed.has(a.text));
            if (fills && param) {
              for (const name of boundNames(param.name)) seedNames.add(name);
            }
            if (ts.isSpreadElement(a) && ts.isIdentifier(a.expression) && seed.has(a.expression.text)) {
              for (let j = i - offset; j < params.length; j++) {
                if (j >= 0) for (const name of boundNames(params[j]!.name)) seedNames.add(name);
              }
            }
          });
          const argEffAt = (i: number): boolean => {
            if (base) return true;
            if (viaCall && i === 0) return false;
            if (!calleeUnit || !fn) return calleeEffect.hard || calleeEffect.warn;
            const used = consumedParams(calleeUnit, seedNames);
            if (used === null) return true;
            const a = args[i];
            const param = paramAt(i);
            if ((a && ts.isSpreadElement(a)) || !param) return used.size > 0;
            return boundNames(param.name).some((name) => used.has(name));
          };
          if (collect && local && eff && ts.isIdentifier((n as ts.CallExpression).expression)) {
            consumed.add(((n as ts.CallExpression).expression as ts.Identifier).text);
          }
          visit(n.expression, eff, cond, neg);
          args.forEach((a, i) => visit(a, argEffAt(i), false, false));
          if (!collect && target) {
            walkUnit(target.node, target.file, eff || composesEffect ? 'effect' : 'plain', seedNames);
          }
          if (ts.isPropertyAccessExpression(n.expression) && n.expression.expression.kind === ts.SyntaxKind.ThisKeyword && !target && isInvokedOrBound(n.expression) && !collect) {
            unresolved.add(n.expression.name.text);
          }
          return;
        }
        if (ts.isFunctionLike(n) && n !== root) {
          const declName =
            ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name) ? n.parent.name.text : null;
          const body = (n as ts.FunctionLikeDeclaration).body;
          if (body) visit(body, eff || (declName !== null && consumed.has(declName)), false, false);
          return;
        }

        if (ts.isIdentifier(n) && !isDeclarationName(n)) {
          if (collect && eff) consumed.add(n.text);
          if (!collect) {
            const target = resolveTarget(n, rootFile);
            const entryFor = target ? typeKeyedTable(target.node) : null;
            const key = entryFor ? literalTableKey(n) : null;
            const walked =
              target && entryFor
                ? {
                    node:
                      key === null
                        ? entryFor(resourceType)
                        : TYPE_KEY.test(key)
                          ? entryFor(key)
                          : ts.factory.createNull(),
                    file: target.file,
                  }
                : target;
            // A table under a negation in a guard (`!MUTABLE.has(key)`) names what the refusal
            // EXEMPTS: not a read.
            if (walked) walkUnit(walked.node, walked.file, eff && !(cond && neg) ? 'effect' : 'plain');
          }
        } else if (ts.isPropertyAccessExpression(n)) {
          if (!collect && eff) reads.add(n.name.text);
          if (n.expression.kind === ts.SyntaxKind.ThisKeyword) {
            const target = resolveTarget(n, rootFile);
            if (target && !collect) walkUnit(target.node, target.file, eff ? 'effect' : 'plain');
            else if (!target && isInvokedOrBound(n) && !collect) unresolved.add(n.name.text);
            return;
          }
          visit(n.expression, eff, cond, neg);
          return;
        } else if (ts.isElementAccessExpression(n)) {
          if (!collect && eff && ts.isStringLiteralLike(n.argumentExpression)) {
            reads.add(n.argumentExpression.text);
          }
          const entry = keyedEntry(n.expression, n.argumentExpression, rootFile);
          if (entry) {
            if (!collect) walkUnit(entry.node, entry.file, eff ? 'effect' : 'plain');
            return;
          }
          visit(n.expression, eff, cond, neg);
          visit(n.argumentExpression, eff, cond, neg);
          return;
        } else if (ts.isShorthandPropertyAssignment(n)) {
          if (!collect && eff) reads.add(n.name.text);
          if (collect && eff) consumed.add(n.name.text);
        } else if (ts.isStringLiteralLike(n) && !isObjectLiteralKey(n)) {
          if (!collect && eff && !(cond && neg)) reads.add(n.text);
        }
        ts.forEachChild(n, (c) => visit(c, eff, cond, neg));
      };

      const visitStatements = (statements: readonly ts.Statement[], eff: boolean): void => {
        statements.forEach((st, i) => {
          if (
            ts.isIfStatement(st) &&
            !st.elseStatement &&
            testsValue(st.expression) &&
            exitsEarly(st.thenStatement) &&
            subtreeEffect(st.thenStatement).hard &&
            subtreeEffect(ts.factory.createBlock(statements.slice(i + 1))).hard
          ) {
            earlyDispatch.add(st);
          }
        });
        for (const st of statements) {
          visit(st, eff, false, false);
          if (ts.isIfStatement(st) && !st.elseStatement) {
            const reach = branchReach(st.expression, resourceType);
            if (reach && reach.then && !reach.else && endsClause([st.thenStatement])) return;
          }
        }
      };
      const visitBinding = (pattern: ts.BindingPattern, eff: boolean): void => {
        for (const el of pattern.elements) {
          if (ts.isOmittedExpression(el)) continue;
          if (ts.isObjectBindingPattern(pattern)) {
            const key = el.propertyName ?? el.name;
            const live = eff || boundNames(el.name).some((v) => consumed.has(v));
            if (live && !collect && (ts.isIdentifier(key) || ts.isStringLiteralLike(key))) reads.add(key.text);
          }
          if (!ts.isIdentifier(el.name)) visitBinding(el.name, eff);
        }
      };
      const visitRootBody = (): void => {
        const body = ts.isFunctionLike(root) ? (root as ts.FunctionLikeDeclaration).body : root;
        if (body) visit(body, mode === 'effect', false, false);
      };
      visitRootBody();
    };
    const settle = (): void => {
      for (let i = 0; i < 8; i++) {
        const before = consumed.size;
        run(true);
        if (consumed.size === before) break;
      }
    };
    return { consumed, settle, run };
  }

  const typeKeyedTable = (decl: ts.Node): ((type: string) => ts.Node) | null => {
    if (!ts.isVariableDeclaration(decl) || !decl.initializer) return null;
    let init: ts.Expression = decl.initializer;
    while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init)) {
      init = init.expression;
    }
    const tuples = (list: ts.ArrayLiteralExpression): ((type: string) => ts.Node) | null => {
      // Require exact `[type, value]` pairs with distinct keys: longer rows can name another type;
      // repeats hold two entries.
      const keyed = list.elements.filter(
        (e): e is ts.ArrayLiteralExpression =>
          ts.isArrayLiteralExpression(e) &&
          e.elements.length === 2 &&
          ts.isStringLiteralLike(e.elements[0]!) &&
          TYPE_KEY.test((e.elements[0] as ts.StringLiteralLike).text)
      );
      if (keyed.length === 0 || keyed.length !== list.elements.length) return null;
      const keys = keyed.map((e) => (e.elements[0] as ts.StringLiteralLike).text);
      if (new Set(keys).size !== keys.length) return null;
      return (type) =>
        keyed.find((e) => (e.elements[0] as ts.StringLiteralLike).text === type)?.elements[1] ??
        ts.factory.createNull();
    };
    if (
      ts.isNewExpression(init) &&
      ts.isIdentifier(init.expression) &&
      init.expression.text === 'Map' &&
      init.arguments?.[0] &&
      ts.isArrayLiteralExpression(init.arguments[0])
    ) {
      return tuples(init.arguments[0]);
    }
    if (ts.isArrayLiteralExpression(init)) return tuples(init);
    if (ts.isObjectLiteralExpression(init)) {
      if (init.properties.some(ts.isSpreadAssignment)) return null;
      const entries = init.properties.filter(
        (p): p is ts.PropertyAssignment =>
          ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.name) && TYPE_KEY.test(p.name.text)
      );
      if (entries.length === 0 || entries.length !== init.properties.length) return null;
      const keys = entries.map((p) => (p.name as ts.StringLiteralLike).text);
      if (new Set(keys).size !== keys.length) return null;
      return (type) =>
        entries.find((p) => (p.name as ts.StringLiteralLike).text === type)?.initializer ??
        ts.factory.createNull();
    }
    return null;
  };

  const keyedEntry = (
    table: ts.Expression,
    key: ts.Expression,
    nodeFile: string
  ): { node: ts.Node; file: string } | null => {
    if (!isResourceTypeOperand(key) || !ts.isIdentifier(table)) return null;
    const hit = resolveTarget(table, nodeFile);
    const entryFor = hit ? typeKeyedTable(hit.node) : null;
    return hit && entryFor ? { node: entryFor(resourceType), file: hit.file } : null;
  };

  walkUnit(update.node, update.file, 'plain');
  return { reads, hasUpdate: true, unresolved };
}

/**
 * Only a locally built request makes a helper a request filler; forwarded parameters like
 * `logicalId` must not.
 */
function requestDeclarations(root: ts.Node): Set<string> {
  const out = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      let init: ts.Expression = n.initializer;
      while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init)) {
        init = init.expression;
      }
      if (
        ts.isObjectLiteralExpression(init) ||
        ts.isArrayLiteralExpression(init) ||
        (ts.isNewExpression(init) && ts.isIdentifier(init.expression) && ['Map', 'Set'].includes(init.expression.text))
      ) {
        out.add(n.name.text);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return out;
}

function previousDerived(root: ts.Node): Set<string> {
  const names = new Set<string>();
  const isPrevName = (n: string): boolean =>
    /^(previous|prev|old|current|cur|live|existing|recorded|observed)([A-Z_]|$)/.test(n);
  const decls: Array<{ names: string[]; value: ts.Node }> = [];
  const visit = (n: ts.Node): void => {
    if (ts.isParameter(n)) for (const b of boundNames(n.name)) if (isPrevName(b)) names.add(b);
    if (ts.isVariableDeclaration(n) && n.initializer) {
      const bound = boundNames(n.name);
      for (const b of bound) if (isPrevName(b)) names.add(b);
      decls.push({ names: bound, value: n.initializer });
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  const fn = signatureOf(root);
  for (const p of fn?.parameters ?? []) for (const b of boundNames(p.name)) if (isPrevName(b)) names.add(b);
  for (let changed = true; changed; ) {
    changed = false;
    for (const d of decls) {
      if (d.names.every((v) => names.has(v))) continue;
      let reads = false;
      const scan = (x: ts.Node): void => {
        if (reads) return;
        if (ts.isIdentifier(x) && names.has(x.text)) reads = true;
        ts.forEachChild(x, scan);
      };
      scan(d.value);
      if (reads) {
        for (const v of d.names) names.add(v);
        changed = true;
      }
    }
  }
  return names;
}

const RETURN_KEY = 'return:';

function unwrapCall(e: ts.Expression): ts.CallExpression | undefined {
  let cur = e;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isAwaitExpression(cur)) {
    cur = cur.expression;
  }
  return ts.isCallExpression(cur) ? cur : undefined;
}

function signatureOf(node: ts.Node): ts.SignatureDeclaration | undefined {
  if (ts.isFunctionLike(node)) return node;
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isFunctionLike(node.initializer)) {
    return node.initializer;
  }
  if (ts.isBlock(node) && node.parent && ts.isFunctionLike(node.parent)) return node.parent;
  return undefined;
}

function localDeclarations(root: ts.Node): Map<string, ts.Node> {
  const out = new Map<string, ts.Node>();
  const visit = (n: ts.Node): void => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
    ) {
      out.set(n.name.text, n.initializer);
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return out;
}

function isDeclarationName(n: ts.Identifier): boolean {
  const p = n.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === n) return true;
  if (
    (ts.isFunctionDeclaration(p) ||
      ts.isVariableDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isClassDeclaration(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isPropertyAssignment(p) ||
      ts.isBindingElement(p)) &&
    (p as { name?: ts.Node }).name === n
  ) {
    return true;
  }
  return ts.isImportSpecifier(p) || ts.isImportClause(p);
}

export interface RuleSets {
  readonly replacement: ReadonlySet<string>;
  readonly updateable: ReadonlySet<string>;
  readonly conditional: ReadonlySet<string>;
}

/**
 * An unreadable `rules.set` must throw: a missed `updateable` entry would invent replacements and
 * hide real gaps.
 */
export function parseReplacementRules(source: string): Map<string, RuleSets> {
  const sf = ts.createSourceFile('rules.ts', source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const out = new Map<string, RuleSets>();
  const strings = (e: ts.Expression | undefined, kind: 'Set' | 'Map'): Set<string> => {
    const s = new Set<string>();
    if (!e) return s;
    if (!ts.isNewExpression(e) || !ts.isIdentifier(e.expression) || e.expression.text !== kind) {
      throw new Error(`replacement rules: expected new ${kind}(...) at ${e.getText().slice(0, 60)}`);
    }
    const arr = e.arguments?.[0];
    if (arr === undefined) return s;
    if (
      kind === 'Map' &&
      ts.isCallExpression(arr) &&
      ts.isPropertyAccessExpression(arr.expression) &&
      arr.expression.name.text === 'map' &&
      ts.isArrayLiteralExpression(arr.expression.expression)
    ) {
      for (const el of arr.expression.expression.elements) {
        if (!ts.isStringLiteralLike(el)) {
          throw new Error(`replacement rules: non-literal entry ${el.getText().slice(0, 60)}`);
        }
        s.add(el.text);
      }
      return s;
    }
    if (!ts.isArrayLiteralExpression(arr)) {
      throw new Error(`replacement rules: non-literal ${kind} at ${e.getText().slice(0, 60)}`);
    }
    for (const el of arr.elements) {
      const key = kind === 'Map' && ts.isArrayLiteralExpression(el) ? el.elements[0] : el;
      if (!key || !ts.isStringLiteralLike(key)) {
        throw new Error(`replacement rules: non-literal entry ${el.getText().slice(0, 60)}`);
      }
      s.add(key.text);
    }
    return s;
  };
  const visit = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'set' &&
      n.expression.expression.getText() === 'this.rules'
    ) {
      const [typeArg, ruleArg] = n.arguments;
      if (!typeArg || !ts.isStringLiteralLike(typeArg) || !ruleArg || !ts.isObjectLiteralExpression(ruleArg)) {
        throw new Error(`replacement rules: unreadable rules.set at ${n.getText().slice(0, 80)}`);
      }
      const prop = (name: string): ts.Expression | undefined => {
        for (const p of ruleArg.properties) {
          if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === name) {
            return p.initializer;
          }
        }
        return undefined;
      };
      for (const p of ruleArg.properties) {
        if (
          !ts.isPropertyAssignment(p) ||
          !ts.isIdentifier(p.name) ||
          ![
            'replacementProperties',
            'updateableProperties',
            'conditionalReplacements',
            // Only says more about a conditional property.
            'replacedWhenEmptied',
          ].includes(p.name.text)
        ) {
          throw new Error(`replacement rules: unmodelled member in ${typeArg.text}: ${p.getText().slice(0, 60)}`);
        }
      }
      out.set(typeArg.text, {
        replacement: strings(prop('replacementProperties'), 'Set'),
        updateable: strings(prop('updateableProperties'), 'Set'),
        conditional: strings(prop('conditionalReplacements'), 'Map'),
      });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (out.size === 0) throw new Error('replacement rules: parsed zero rules.set calls');
  return out;
}

export type Status = 'update' | 'replacement' | 'allow-listed' | 'gap';

export interface PropertyRow {
  readonly property: string;
  readonly status: Status;
  readonly via?: 'rule' | 'create-only';
  readonly rationale?: string;
}

export interface TypeRow {
  readonly resourceType: string;
  readonly file: string;
  readonly className: string;
  readonly properties: readonly PropertyRow[];
  readonly outsideSchema: readonly string[];
  readonly unresolved: readonly string[];
}

export interface SchemaFacts {
  readonly properties: ReadonlySet<string>;
  readonly readOnly: ReadonlySet<string>;
  readonly createOnly: ReadonlySet<string>;
}

export function classifyProperty(
  resourceType: string,
  prop: string,
  reads: ReadonlySet<string>,
  rules: RuleSets | undefined,
  schema: SchemaFacts,
  allowList: ReadonlyMap<string, AllowListEntry>
): PropertyRow {
  // The diff decides a replacement before update() runs, so it is checked first.
  if (rules?.replacement.has(prop)) return { property: prop, status: 'replacement', via: 'rule' };
  if (
    schema.createOnly.has(prop) &&
    !(rules?.updateable.has(prop) ?? false) &&
    !(rules?.conditional.has(prop) ?? false)
  ) {
    return { property: prop, status: 'replacement', via: 'create-only' };
  }
  if (reads.has(prop)) return { property: prop, status: 'update' };
  const allow = allowList.get(allowKey(resourceType, prop));
  if (allow) return { property: prop, status: 'allow-listed', rationale: allow.rationale };
  return { property: prop, status: 'gap' };
}

export interface ClassifyInput {
  readonly file: string;
  readonly companions: readonly string[];
  readonly index: ModuleIndex;
  readonly rules: ReadonlyMap<string, RuleSets>;
  readonly schema: (resourceType: string) => SchemaFacts | null;
  readonly allowList?: ReadonlyMap<string, AllowListEntry>;
  readonly displayFile?: string;
}

export function classifyFile(input: ClassifyInput): TypeRow[] {
  const { file, index, rules, schema } = input;
  const allowList = input.allowList ?? UPDATE_PATH_ALLOW_LIST;
  const sf = index.get(file)?.sf;
  if (!sf) throw new Error(`cannot read provider file ${input.displayFile ?? file}`);
  const companions = new Map<string, { file: string; fn: ts.FunctionDeclaration }>();
  for (const c of input.companions) {
    const mod = index.get(c);
    if (!mod) continue;
    for (const stmt of mod.sf.statements) {
      const first = ts.isFunctionDeclaration(stmt) ? stmt.parameters[0] : undefined;
      if (
        ts.isFunctionDeclaration(stmt) &&
        stmt.name &&
        stmt.body &&
        first !== undefined &&
        ts.isIdentifier(first.name) &&
        first.name.text === 'this'
      ) {
        companions.set(stmt.name.text, { file: c, fn: stmt });
      }
    }
  }
  const rows: TypeRow[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isClassDeclaration(n) && n.name) {
      const handled = parseProviderSource(n.getText(), file).handled;
      for (const [resourceType, props] of handled) {
        const facts = schema(resourceType);
        if (!facts) {
          throw new Error(`${resourceType} (${input.displayFile ?? file}) has no CFn schema fixture`);
        }
        const walk = walkUpdatePath({ cls: n, file, companions, index }, resourceType);
        if (!walk.hasUpdate) {
          throw new Error(
            `${n.name.text} (${input.displayFile ?? file}) handles ${resourceType} but no update() ` +
              'is declared on it or on a base class this script can resolve'
          );
        }
        const typeRules = rules.get(resourceType);
        const inSchema = (p: string): boolean => facts.properties.has(p) && !facts.readOnly.has(p);
        const sorted = [...props].sort((a, b) => a.localeCompare(b));
        const properties = sorted
          .filter(inSchema)
          .map((p) => classifyProperty(resourceType, p, walk.reads, typeRules, facts, allowList));
        rows.push({
          resourceType,
          file: input.displayFile ?? file,
          className: n.name.text,
          properties,
          outsideSchema: sorted.filter((p) => !inSchema(p)),
          unresolved: [...walk.unresolved].sort((a, b) => a.localeCompare(b)),
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return rows;
}

export interface UpdatePathCoverageReport {
  readonly summary: {
    readonly types: number;
    readonly properties: number;
    readonly update: number;
    readonly replacement: number;
    readonly allowListed: number;
    readonly gap: number;
    readonly outsideSchema: number;
  };
  readonly types: readonly TypeRow[];
}

export function buildReport(rows: readonly TypeRow[]): UpdatePathCoverageReport {
  const sorted = [...rows].sort((a, b) => a.resourceType.localeCompare(b.resourceType));
  const all = sorted.flatMap((r) => r.properties);
  const count = (s: Status): number => all.filter((p) => p.status === s).length;
  return {
    summary: {
      types: sorted.length,
      properties: all.length,
      update: count('update'),
      replacement: count('replacement'),
      allowListed: count('allow-listed'),
      gap: count('gap'),
      outsideSchema: sorted.reduce((n, r) => n + r.outsideSchema.length, 0),
    },
    types: sorted,
  };
}

export function findGaps(report: UpdatePathCoverageReport): string[] {
  return report.types.flatMap((t) =>
    t.properties.filter((p) => p.status === 'gap').map((p) => allowKey(t.resourceType, p.property))
  );
}

export function findUnresolved(report: UpdatePathCoverageReport): string[] {
  return report.types.flatMap((t) =>
    t.unresolved.map((u) => `${t.className} (${t.resourceType}): this.${u}()`)
  );
}

export function findStaleAllowEntries(
  report: UpdatePathCoverageReport,
  allowList: ReadonlyMap<string, AllowListEntry> = UPDATE_PATH_ALLOW_LIST
): string[] {
  const live = new Set(
    report.types.flatMap((t) =>
      t.properties
        .filter((p) => p.status === 'allow-listed')
        .map((p) => allowKey(t.resourceType, p.property))
    )
  );
  return [...allowList.keys()].filter((k) => !live.has(k)).sort();
}

function loadSchema(resourceType: string): SchemaFacts | null {
  const path = join(FIXTURE_DIR, `${resourceType.replace(/::/g, '-')}.json`);
  if (!existsSync(path)) return null;
  const f = JSON.parse(readFileSync(path, 'utf8')) as {
    properties: string[];
    readOnlyProperties: string[];
    createOnlyProperties?: string[];
  };
  return {
    properties: new Set(f.properties),
    readOnly: new Set(f.readOnlyProperties),
    createOnly: new Set(f.createOnlyProperties ?? []),
  };
}

export function loadReport(host: SourceHost = diskHost): UpdatePathCoverageReport {
  const index = new ModuleIndex(host);
  const rules = parseReplacementRules(readFileSync(RULES_FILE, 'utf8'));
  const rows: TypeRow[] = [];
  for (const name of readdirSync(PROVIDERS_DIR).sort()) {
    if (!name.endsWith('.ts') || name.endsWith('.d.ts') || name.endsWith('.test.ts')) continue;
    const file = join(PROVIDERS_DIR, name);
    rows.push(
      ...classifyFile({
        file,
        companions: companionFiles(file),
        index,
        rules,
        schema: loadSchema,
        displayFile: relative(repoRoot, file),
      })
    );
  }
  return buildReport(rows);
}

function renderMarkdown(report: UpdatePathCoverageReport): string {
  const s = report.summary;
  const lines: string[] = [
    '---',
    'title: "Update-path property coverage matrix"',
    'unlisted: true',
    '---',
    '',
    '# SDK-provider update-path property coverage matrix',
    '',
    '<!-- AUTO-GENERATED by scripts/gen-update-path-coverage.ts — DO NOT EDIT BY HAND. -->',
    '<!-- Regenerate: `vp run gen:update-path-coverage`. -->',
    '',
    'For every SDK provider type and every top-level property its `handledProperties` ' +
      'declares, whether a change of that property reaches AWS on an update: a read of it ' +
      'on the `update()` path reaches a send, a refusal (a replacement) or a warning ' +
      '(`update`), or the diff replaces the resource for it (`replacement`). A property ' +
      'in neither is a change the deploy would report applied while AWS keeps the old ' +
      'value (issue #6611).',
    '',
    '## Summary',
    '',
    `- SDK provider types: **${s.types}**`,
    `- Handled properties classified: **${s.properties}**`,
    `- Read on the update path: **${s.update}**`,
    `- Replacement: **${s.replacement}**`,
    `- Allow-listed (does NOT block CI): **${s.allowListed}**`,
    `- Handled names outside the schema's writable properties (not classified): **${s.outsideSchema}**`,
    `- **Gaps (blocks CI): ${s.gap}**`,
    '',
  ];
  const flagged = report.types.flatMap((t) =>
    t.properties
      .filter((p) => p.status === 'gap' || p.status === 'allow-listed')
      .map((p) => ({ t, p }))
  );
  lines.push('## Gaps and allow-listed properties', '');
  if (flagged.length === 0) {
    lines.push('None. Every handled property is read on the update path or replaces.', '');
  } else {
    lines.push('| Type | Property | Status | Provider | Rationale |', '| --- | --- | --- | --- | --- |');
    for (const { t, p } of flagged) {
      lines.push(
        `| \`${t.resourceType}\` | \`${p.property}\` | ${p.status} | \`${t.className}\` | ${escapeCell(p.rationale ?? '')} |`
      );
    }
    lines.push('');
  }
  lines.push('## Full classification', '', '| Type | Provider | Update | Replacement |', '| --- | --- | --- | --- |');
  for (const t of report.types) {
    const names = (pred: (p: PropertyRow) => boolean): string =>
      t.properties
        .filter(pred)
        .map((p) => p.property)
        .join(', ');
    lines.push(
      `| \`${t.resourceType}\` | \`${t.className}\` | ${escapeCell(names((p) => p.status === 'update'))} | ${escapeCell(
        names((p) => p.status === 'replacement')
      )} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

function main(): void {
  const report = loadReport();
  if (process.argv.includes('--check')) {
    const gaps = findGaps(report);
    const stale = findStaleAllowEntries(report);
    const unresolved = findUnresolved(report);
    if (gaps.length > 0 || stale.length > 0 || unresolved.length > 0) {
      process.stderr.write(
        'update-path-coverage: FAIL\n' +
          (gaps.length > 0
            ? 'A handled property that update() never reads and that does not replace is a\n' +
              'change the deploy reports applied while AWS keeps the old value (#6611).\n' +
              'Send it from update() only when it changed, refuse it with\n' +
              'ResourceUpdateNotSupportedError, add a replacement rule, OR add an\n' +
              'UPDATE_PATH_ALLOW_LIST entry with a reason in scripts/gen-update-path-coverage.ts.\n' +
              gaps.map((g) => `  gap: ${g}\n`).join('')
            : '') +
          (stale.length > 0
            ? 'UPDATE_PATH_ALLOW_LIST entries that are no longer gaps — delete them:\n' +
              stale.map((g) => `  stale: ${g}\n`).join('')
            : '') +
          (unresolved.length > 0
            ? 'update() reaches this.x() calls that resolve to no member, base-class member or\n' +
              'companion function, so the code behind them is unseen — make them resolvable:\n' +
              unresolved.map((u) => `  unresolved: ${u}\n`).join('')
            : '')
      );
      process.exit(1);
    }
    process.stderr.write(
      `update-path-coverage: OK — ${report.summary.properties} handled properties over ` +
        `${report.summary.types} types, 0 gaps (${report.summary.allowListed} allow-listed).\n`
    );
    return;
  }
  mkdirSync(dirname(OUT_JSON), { recursive: true });
  atomicWrite(OUT_JSON, JSON.stringify(report, null, 2) + '\n');
  atomicWrite(OUT_MD, renderMarkdown(report) + '\n');
  process.stderr.write(
    `update-path-coverage: wrote update-path-coverage.{json,md} — ${report.summary.properties} ` +
      `properties, ${report.summary.update} update, ${report.summary.replacement} replacement, ` +
      `${report.summary.allowListed} allow-listed, ${report.summary.gap} gap(s).\n`
  );
}

const isMainModule = (): boolean =>
  Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename;

if (isMainModule()) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`update-path-coverage: failed — ${(err as Error).message}\n`);
    process.exit(1);
  }
}
