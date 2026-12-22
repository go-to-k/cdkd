import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// `typescript-v6` is an npm alias of typescript@6; TS7 no longer ships the stable JS compiler API.
import ts from 'typescript-v6';
// Keep the `.ts` extension: Node's native type stripping resolves imports literally.
import { parseProviderSource } from './gen-property-coverage.ts';
import { companionFiles } from './provider-companion-files.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');
const FIXTURE_DIR = resolve(repoRoot, 'tests/fixtures/cfn-schemas');
const PROVIDERS_DIR = resolve(repoRoot, 'src/provisioning/providers');
const RESOLVER_DIR = resolve(repoRoot, 'src/deployment/intrinsic-resolver');
export function constructAttributeFiles(dir = RESOLVER_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => f === 'getatt.ts' || /^getatt-construct-[a-z-]+\.ts$/.test(f))
    .sort()
    .map((f) => resolve(dir, f));
}
const OUT_JSON = resolve(repoRoot, 'docs/_generated/sdk-attr-coverage.json');
const OUT_MD = resolve(repoRoot, 'docs/_generated/sdk-attr-coverage.md');

export interface AllowListEntry {
  readonly attributes: readonly string[];
  readonly rationale: string;
  /** A tracked real gap: still classified `covered` so CI passes, but counted separately as debt. */
  readonly knownGap?: boolean;
}

export const SDK_ATTR_ALLOW_LIST: ReadonlyMap<string, AllowListEntry> = new Map<
  string,
  AllowListEntry
>([
]);

interface SchemaFixture {
  resourceType: string;
  readOnlyProperties: string[];
  primaryIdentifier?: string[];
}

const sanitizeFixtureName = (type: string): string => type.replace(/::/g, '-');

export function loadAllFixtures(fixtureDir: string = FIXTURE_DIR): SchemaFixture[] {
  if (!existsSync(fixtureDir)) return [];
  const out: SchemaFixture[] = [];
  for (const file of readdirSync(fixtureDir)) {
    if (!file.endsWith('.json') || file.startsWith('_')) continue;
    const parsed = JSON.parse(readFileSync(join(fixtureDir, file), 'utf8')) as Partial<SchemaFixture>;
    if (typeof parsed.resourceType !== 'string') continue;
    out.push({
      resourceType: parsed.resourceType,
      readOnlyProperties: Array.isArray(parsed.readOnlyProperties) ? parsed.readOnlyProperties : [],
      primaryIdentifier: Array.isArray(parsed.primaryIdentifier) ? parsed.primaryIdentifier : [],
    });
  }
  return out.sort((a, b) => a.resourceType.localeCompare(b.resourceType));
}

/**
 * `case` labels are deliberately not collected: an ARN handled only in `getAttribute` must still
 * be flagged.
 */
export function collectStoredAttributeKeys(source: string, fileName = 'provider.ts'): Set<string> {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const keys = new Set<string>();

  const visit = (node: ts.Node): void => {
    addStoredKeyAt(node, keys);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return keys;
}

function addStoredKeyAt(node: ts.Node, keys: Set<string>): void {
  const stringKey = (n: ts.Node | undefined): string | null =>
    n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null;
  if (ts.isPropertyAssignment(node)) {
    if (ts.isIdentifier(node.name)) keys.add(node.name.text);
    else {
      const s = stringKey(node.name);
      if (s !== null) keys.add(s);
    }
  } else if (ts.isShorthandPropertyAssignment(node)) {
    keys.add(node.name.text);
  } else if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isElementAccessExpression(node.left)
  ) {
    const s = stringKey(node.left.argumentExpression);
    if (s !== null) keys.add(s);
  }
}

export interface ProviderBundleFile {
  readonly path: string;
  readonly source: string;
  readonly entry: boolean;
}

export function providerBundle(providerPath: string): ProviderBundleFile[] {
  const provisioningRoot = resolve(PROVIDERS_DIR, '..');
  const out: ProviderBundleFile[] = [];
  const seen = new Set<string>();
  const queue: Array<{ path: string; entry: boolean }> = [
    { path: providerPath, entry: true },
    ...companionFiles(providerPath).map((path) => ({ path, entry: true })),
  ];
  while (queue.length > 0) {
    const { path, entry } = queue.shift()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const source = readFileSync(path, 'utf8');
    out.push({ path, source, entry });
    for (const m of source.matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)) {
      const target = resolve(dirname(path), m[1]!.replace(/\.js$/, '.ts'));
      if (target.startsWith(provisioningRoot + '/') && existsSync(target) && !seen.has(target)) {
        queue.push({ path: target, entry: false });
      }
    }
  }
  return out;
}

/**
 * `import()` is deliberately excluded: a key only it writes is missing from every ordinarily
 * created resource.
 */
const WRITE_PATH_ENTRIES = new Set(['create', 'update']);

/**
 * Errs toward covered where code cannot be modeled: approximations may only add keys, never hide
 * one.
 */
export function collectStoredAttributeKeysByType(
  files: readonly ProviderBundleFile[],
  handledTypes: readonly string[]
): Map<string, Set<string>> {
  const bodies = new Map<string, ts.Node[]>();
  const add = (name: string, body: ts.Node | undefined): void => {
    if (body === undefined) return;
    const list = bodies.get(name) ?? [];
    list.push(body);
    bodies.set(name, list);
  };
  const entries: ts.Node[] = [];
  for (const file of files) {
    const sf = ts.createSourceFile(file.path, file.source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    const collect = (node: ts.Node): void => {
      if (
        (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) &&
        node.name !== undefined &&
        (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
      ) {
        add(node.name.text, node.body);
        if (file.entry && WRITE_PATH_ENTRIES.has(node.name.text) && node.body !== undefined) {
          entries.push(node.body);
        }
      } else if (
        (ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node)) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        add(node.name.text, node.initializer.body);
      }
      ts.forEachChild(node, collect);
    };
    collect(sf);
  }

  const typeLiterals = (node: ts.Node): string[] => {
    const out: string[] = [];
    const visit = (n: ts.Node): void => {
      const text = literalText(n);
      if (text !== null && RESOURCE_TYPE_LITERAL.test(text)) out.push(text);
      ts.forEachChild(n, visit);
    };
    visit(node);
    return out;
  };

  const result = new Map<string, Set<string>>();
  for (const type of handledTypes) {
    const keys = new Set<string>();
    const seen = new Set<ts.Node>();
    const queue: ts.Node[] = [...entries];
    const walk = (node: ts.Node): void => {
      if (ts.isSwitchStatement(node)) {
        const labelled = node.caseBlock.clauses.filter(
          (c): c is ts.CaseClause => ts.isCaseClause(c) && typeLiterals(c.expression).length > 0
        );
        if (labelled.length > 0 && isOwnTypeOperand(node.expression)) {
          walk(node.expression);
          const clauses = node.caseBlock.clauses;
          const mine = clauses.findIndex(
            (c) => ts.isCaseClause(c) && typeLiterals(c.expression).includes(type)
          );
          const start = mine >= 0 ? mine : clauses.findIndex((c) => ts.isDefaultClause(c));
          if (start >= 0) {
            for (const c of clauses.slice(start)) {
              c.statements.forEach(walk);
              const last = c.statements[c.statements.length - 1];
              if (
                last !== undefined &&
                (ts.isReturnStatement(last) || ts.isThrowStatement(last) || ts.isBreakStatement(last))
              ) {
                break;
              }
            }
          }
          return;
        }
      }
      if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
        const cond = ts.isIfStatement(node) ? node.expression : node.condition;
        const eq = comparedTypeLiterals(cond, ts.SyntaxKind.EqualsEqualsEqualsToken);
        const ne = comparedTypeLiterals(cond, ts.SyntaxKind.ExclamationEqualsEqualsToken);
        const thenNode = ts.isIfStatement(node) ? node.thenStatement : node.whenTrue;
        const elseNode = ts.isIfStatement(node) ? node.elseStatement : node.whenFalse;
        const pure = isPureTypeTest(cond);
        if (pure && (eq.length > 0) !== (ne.length > 0)) {
          const takesThen = eq.length > 0 ? eq.includes(type) : !ne.includes(type);
          walk(cond);
          if (takesThen) walk(thenNode);
          else if (elseNode !== undefined) walk(elseNode);
          return;
        }
      }
      addStoredKeyAt(node, keys);
      const ref = ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword
        ? node.name.text
        : ts.isIdentifier(node)
          ? node.text
          : undefined;
      if (ref !== undefined) {
        for (const body of bodies.get(ref) ?? []) if (!seen.has(body)) queue.push(body);
      }
      ts.forEachChild(node, walk);
    };
    while (queue.length > 0) {
      const body = queue.pop()!;
      if (seen.has(body)) continue;
      seen.add(body);
      walk(body);
    }
    result.set(type, keys);
  }
  return result;
}

/**
 * Only the resource's OWN type may narrow; `record.resourceType` is another resource's type, a
 * referent guard.
 */
function isOwnTypeOperand(expr: ts.Expression): boolean {
  const e = ts.isParenthesizedExpression(expr) ? expr.expression : expr;
  return (
    ts.isIdentifier(e) ||
    (ts.isPropertyAccessExpression(e) && e.expression.kind === ts.SyntaxKind.ThisKeyword)
  );
}

function comparedTypeLiterals(
  expr: ts.Node,
  operator: ts.SyntaxKind.EqualsEqualsEqualsToken | ts.SyntaxKind.ExclamationEqualsEqualsToken
): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === operator) {
      for (const [side, other] of [
        [node.left, node.right],
        [node.right, node.left],
      ] as const) {
        const text = literalText(side);
        if (text !== null && RESOURCE_TYPE_LITERAL.test(text) && isOwnTypeOperand(other)) out.push(text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(expr);
  return out;
}

function isPureTypeTest(cond: ts.Expression): boolean {
  const e = ts.isParenthesizedExpression(cond) ? cond.expression : cond;
  if (ts.isBinaryExpression(e)) {
    const op = e.operatorToken.kind;
    if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
      const [lit, other] =
        literalText(e.left) !== null ? [literalText(e.left), e.right] : [literalText(e.right), e.left];
      return lit !== null && RESOURCE_TYPE_LITERAL.test(lit) && isOwnTypeOperand(other);
    }
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return isPureTypeTest(e.left) && isPureTypeTest(e.right);
    }
  }
  return false;
}

function constructAttributeBodies(sf: ts.SourceFile): ts.Node[] {
  const bodies: ts.Node[] = [];
  const findMethod = (node: ts.Node): void => {
    if (
      (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name) &&
      (node.name.text === 'constructAttribute' || /^constructAttributeFor[A-Z]\w*$/.test(node.name.text)) &&
      node.body !== undefined
    ) {
      bodies.push(node.body);
      return;
    }
    ts.forEachChild(node, findMethod);
  };
  findMethod(sf);
  return bodies;
}

const RESOURCE_TYPE_LITERAL = /^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/;

const literalText = (node: ts.Node): string | null =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : null;

function comparedLiterals(
  expr: ts.Node,
  name: string,
  operator: ts.SyntaxKind.EqualsEqualsEqualsToken | ts.SyntaxKind.ExclamationEqualsEqualsToken
): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === operator) {
      const [id, lit] = ts.isIdentifier(node.left)
        ? [node.left, node.right]
        : ts.isIdentifier(node.right)
          ? [node.right, node.left]
          : [undefined, undefined];
      const text = lit === undefined ? null : literalText(lit);
      if (id !== undefined && id.text === name && text !== null) out.push(text);
    }
    ts.forEachChild(node, visit);
  };
  visit(expr);
  return out;
}

const isNonProducingCall = (e: ts.Expression): boolean =>
  ts.isCallExpression(e) &&
  ts.isIdentifier(e.expression) &&
  (e.expression.text === 'guardedPhysicalIdFallback' ||
    e.expression.text === 'healBeforeConstructing' ||
    /^refuse[A-Z]\w*$/.test(e.expression.text));

const unwrapAwait = (e: ts.Expression): ts.Expression =>
  ts.isAwaitExpression(e) ? unwrapAwait(e.expression) : ts.isParenthesizedExpression(e) ? unwrapAwait(e.expression) : e;

function isProducing(stmt: ts.Statement): boolean {
  if (ts.isBlock(stmt)) return stmt.statements.some(isProducing);
  if (ts.isBreakStatement(stmt) || ts.isThrowStatement(stmt) || ts.isEmptyStatement(stmt)) return false;
  if (ts.isReturnStatement(stmt)) {
    return stmt.expression !== undefined && !isNonProducingCall(unwrapAwait(stmt.expression));
  }
  if (ts.isExpressionStatement(stmt) || ts.isVariableStatement(stmt)) return false;
  if (ts.isIfStatement(stmt)) {
    return isProducing(stmt.thenStatement) || (stmt.elseStatement !== undefined && isProducing(stmt.elseStatement));
  }
  if (ts.isTryStatement(stmt)) {
    return (
      isProducing(stmt.tryBlock) ||
      (stmt.catchClause !== undefined && isProducing(stmt.catchClause.block)) ||
      (stmt.finallyBlock !== undefined && isProducing(stmt.finallyBlock))
    );
  }
  return true;
}

/**
 * A `default:` falling to `guardedPhysicalIdFallback` is not an arm: it hard-fails ARN-shaped
 * names on a name physical id.
 */
export function collectConstructAttributes(
  source: string,
  fileName = 'resolver.ts'
): Map<string, Set<string>> {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const out = new Map<string, Set<string>>();
  const record = (types: readonly string[], attrs: readonly string[]): void => {
    if (attrs.length === 0) return;
    for (const t of types) {
      const set = out.get(t) ?? new Set<string>();
      for (const a of attrs) set.add(a);
      out.set(t, set);
    }
  };
  const typesIn = (expr: ts.Node, op: Parameters<typeof comparedLiterals>[2]): string[] =>
    comparedLiterals(expr, 'resourceType', op).filter((t) => RESOURCE_TYPE_LITERAL.test(t));

  const EQ = ts.SyntaxKind.EqualsEqualsEqualsToken;
  const NE = ts.SyntaxKind.ExclamationEqualsEqualsToken;

  const creditedTypes = (statements: readonly ts.Statement[], ctx: readonly string[]): Set<string> => {
    let live = [...ctx];
    const credited = new Set<string>();
    const walk = (stmts: readonly ts.Statement[]): void => {
      for (const stmt of stmts) {
        if (ts.isBlock(stmt)) {
          walk(stmt.statements);
          continue;
        }
        if (ts.isIfStatement(stmt)) {
          const neg = typesIn(stmt.expression, NE);
          const pos = typesIn(stmt.expression, EQ);
          const thenProduces = isProducing(stmt.thenStatement);
          const elseProduces = stmt.elseStatement !== undefined && isProducing(stmt.elseStatement);
          const credit = (types: readonly string[]): void => {
            for (const t of types) credited.add(t);
          };
          if (neg.length > 0) {
            if (thenProduces) {
              credit(live);
            } else {
              live = live.filter((t) => neg.includes(t));
            }
            if (elseProduces) credit(live);
          } else if (pos.length > 0) {
            if (thenProduces) {
              credit(live.filter((t) => pos.includes(t)));
            } else {
              live = live.filter((t) => !pos.includes(t));
            }
            if (elseProduces) credit(live.filter((t) => !pos.includes(t)));
          } else if (thenProduces || elseProduces) {
            credit(live);
          }
          continue;
        }
        if (isProducing(stmt)) for (const t of live) credited.add(t);
      }
    };
    walk(statements);
    return credited;
  };

  const visit = (node: ts.Node, ctx: readonly string[]): void => {
    if (ts.isIfStatement(node)) {
      const condTypes = typesIn(node.expression, EQ);
      const inner = condTypes.length > 0 ? condTypes : ctx;
      if (isProducing(node.thenStatement)) record(inner, comparedLiterals(node.expression, 'attributeName', EQ));
      visit(node.thenStatement, inner);
      if (node.elseStatement !== undefined) visit(node.elseStatement, ctx);
      return;
    }
    if (
      ts.isSwitchStatement(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'attributeName'
    ) {
      let labels: string[] = [];
      let hasDefault = false;
      for (const clause of node.caseBlock.clauses) {
        if (ts.isDefaultClause(clause)) hasDefault = true;
        else {
          const text = literalText(clause.expression);
          if (text !== null) labels.push(text);
        }
        if (clause.statements.length === 0) continue;
        if (!hasDefault) record([...creditedTypes(clause.statements, ctx)], labels);
        for (const s of clause.statements) visit(s, ctx);
        labels = [];
        hasDefault = false;
      }
      return;
    }
    if (ctx.length > 0 && ts.isBinaryExpression(node)) {
      record(ctx, comparedLiterals(node, 'attributeName', EQ));
    }
    ts.forEachChild(node, (child) => visit(child, ctx));
  };
  for (const body of constructAttributeBodies(sf)) visit(body, []);
  return out;
}

/**
 * Keep in sync with diagnose-schema-refresh.mjs `CHECK_GUIDANCE`. The allow-list stays last: it
 * only silences the check.
 */
export const GAP_REMEDY =
  'Cache the attribute under its exact CFn name in the provider create/update\n' +
  '(via the returned `attributes` map), or add a `constructAttribute` arm (a `case`) for it.\n' +
  'An `SDK_ATTR_ALLOW_LIST` entry (in scripts/gen-sdk-attr-coverage.ts) is the\n' +
  'third option and deliberately the least cheap: it needs a rationale naming\n' +
  'the `create()` line that already mints the value and, for a REAL gap, a\n' +
  'tracking issue.';

const isArnOrUrlAttr = (name: string): boolean => /(?:Arn|ARN|Url|URL)$/.test(name);

export type Bucket = 'no-arn-attr' | 'covered' | 'gap';

export interface AttributeClassification {
  readonly name: string;
  readonly status: 'cached' | 'construct-attribute' | 'allow-listed' | 'gap';
  readonly rationale?: string;
}

export interface TypeClassification {
  readonly resourceType: string;
  readonly bucket: Bucket;
  readonly arnAttributes: readonly AttributeClassification[];
  readonly gaps: readonly string[];
}

export function classifyType(
  resourceType: string,
  readOnlyProperties: readonly string[],
  cachedKeys: ReadonlySet<string>,
  constructAttributes: ReadonlyMap<string, ReadonlySet<string>>,
  allowList: ReadonlyMap<string, AllowListEntry> = SDK_ATTR_ALLOW_LIST
): TypeClassification {
  const allow = allowList.get(resourceType);
  const allowedAttrs = new Set(allow?.attributes ?? []);
  const constructed = constructAttributes.get(resourceType) ?? new Set<string>();

  const arnProps = [...readOnlyProperties]
    .filter(isArnOrUrlAttr)
    .sort((a, b) => a.localeCompare(b));

  const arnAttributes: AttributeClassification[] = [];
  const gaps: string[] = [];
  for (const prop of arnProps) {
    if (cachedKeys.has(prop)) {
      arnAttributes.push({ name: prop, status: 'cached' });
    } else if (constructed.has(prop)) {
      arnAttributes.push({ name: prop, status: 'construct-attribute' });
    } else if (allowedAttrs.has(prop)) {
      arnAttributes.push({ name: prop, status: 'allow-listed', rationale: allow?.rationale });
    } else {
      arnAttributes.push({ name: prop, status: 'gap' });
      gaps.push(prop);
    }
  }

  const bucket: Bucket =
    arnProps.length === 0 ? 'no-arn-attr' : gaps.length > 0 ? 'gap' : 'covered';

  return { resourceType, bucket, arnAttributes, gaps };
}

export interface RefusedAttributes {
  readonly resourceType: string;
  readonly attributes: readonly string[];
}

export interface ServedIdentifierAttribute {
  readonly resourceType: string;
  readonly attribute: string;
  readonly primaryIdentifier: readonly string[];
}

export interface SdkAttrCoverageReport {
  readonly schemaVersion: 1;
  readonly refusedAttributes: readonly RefusedAttributes[];
  readonly servedIdentifierAttributes: readonly ServedIdentifierAttribute[];
  readonly summary: {
    readonly classifiedCount: number;
    readonly covered: number;
    readonly noArnAttr: number;
    readonly gap: number;
    readonly knownGap: number;
    readonly refused: number;
    readonly servedIdentifiers: number;
  };
  readonly types: readonly TypeClassification[];
}

export function buildReport(
  fixtures: readonly SchemaFixture[],
  sdkBackedTypes: ReadonlySet<string>,
  cachedKeysByType: ReadonlyMap<string, ReadonlySet<string>>,
  constructAttributes: ReadonlyMap<string, ReadonlySet<string>>,
  allowList: ReadonlyMap<string, AllowListEntry> = SDK_ATTR_ALLOW_LIST,
  refusedAttributes: readonly RefusedAttributes[] = [],
  servedIdentifierAttributes: readonly ServedIdentifierAttribute[] = []
): SdkAttrCoverageReport {
  const types = fixtures
    .filter((f) => sdkBackedTypes.has(f.resourceType))
    .map((f) =>
      classifyType(
        f.resourceType,
        f.readOnlyProperties,
        cachedKeysByType.get(f.resourceType) ?? new Set<string>(),
        constructAttributes,
        allowList
      )
    );

  return {
    schemaVersion: 1,
    refusedAttributes,
    servedIdentifierAttributes,
    summary: {
      classifiedCount: types.length,
      covered: types.filter((t) => t.bucket === 'covered').length,
      noArnAttr: types.filter((t) => t.bucket === 'no-arn-attr').length,
      gap: types.filter((t) => t.bucket === 'gap').length,
      knownGap: types.reduce(
        (n, t) =>
          n +
          t.arnAttributes.filter(
            (a) =>
              a.status === 'allow-listed' && allowList.get(t.resourceType)?.knownGap === true
          ).length,
        0
      ),
      refused: refusedAttributes.reduce((n, r) => n + r.attributes.length, 0),
      servedIdentifiers: servedIdentifierAttributes.length,
    },
    types,
  };
}

/**
 * Parsed from source because Node's type stripping cannot map `src/`'s `.js` specifiers. Throws if
 * the set is not found.
 */
export function parseResolverAttributeSet(
  source: string,
  setName = 'PHYSICAL_ID_ATTRIBUTES'
): Set<string> {
  const block = new RegExp(`\\bconst ${setName}[^=]*=\\s*new Set\\(\\[([\\s\\S]*?)\\]\\)`).exec(source);
  if (!block) throw new Error(`${setName} not found in getatt-refusals.ts`);
  return new Set([...block[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!));
}

export function parseFlatObjectAttributes(source: string): Map<string, Set<string>> {
  const sf = ts.createSourceFile('flat.ts', source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  let table: ts.ObjectLiteralExpression | undefined;
  const find = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'FLAT_OBJECT_MEMBERS' &&
      node.initializer !== undefined &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      table = node.initializer;
      return;
    }
    ts.forEachChild(node, find);
  };
  find(sf);
  if (table === undefined) throw new Error('FLAT_OBJECT_MEMBERS not found in flat-object-attributes.ts');
  const out = new Map<string, Set<string>>();
  const nameOf = (n: ts.PropertyName): string | null =>
    ts.isIdentifier(n) || ts.isStringLiteral(n) ? n.text : null;
  for (const prop of table.properties) {
    if (!ts.isPropertyAssignment(prop) || !ts.isObjectLiteralExpression(prop.initializer)) continue;
    const type = nameOf(prop.name);
    if (type === null) continue;
    const attrs = new Set<string>();
    for (const inner of prop.initializer.properties) {
      const name = ts.isPropertyAssignment(inner) ? nameOf(inner.name) : null;
      if (name !== null) attrs.add(name);
    }
    out.set(type, attrs);
  }
  return out;
}

export function collectRefusedAttributes(
  fixtures: readonly SchemaFixture[],
  sdkBackedTypes: ReadonlySet<string>,
  cachedKeysByType: ReadonlyMap<string, ReadonlySet<string>>,
  constructAttributes: ReadonlyMap<string, ReadonlySet<string>>,
  excludedAttributes: ReadonlySet<string>,
  flatObjectAttributes: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
  identifierNotPhysicalIdTypes: ReadonlySet<string> = new Set()
): RefusedAttributes[] {
  const out: RefusedAttributes[] = [];
  for (const f of fixtures) {
    if (!sdkBackedTypes.has(f.resourceType)) continue;
    const attributes = unansweredReadOnly(
      f,
      cachedKeysByType,
      constructAttributes,
      excludedAttributes,
      flatObjectAttributes
    )
      .filter(
        (p) =>
          identifierNotPhysicalIdTypes.has(f.resourceType) ||
          !(f.primaryIdentifier ?? []).includes(p)
      )
      .filter((p) => {
        const typeName = (f.resourceType.split('::').pop() ?? '').toLowerCase();
        const lower = p.toLowerCase();
        return lower !== 'arn' && lower !== `${typeName}arn`;
      })
      .sort((a, b) => a.localeCompare(b));
    if (attributes.length > 0) out.push({ resourceType: f.resourceType, attributes });
  }
  return out.sort((a, b) => a.resourceType.localeCompare(b.resourceType));
}

function unansweredReadOnly(
  f: SchemaFixture,
  cachedKeysByType: ReadonlyMap<string, ReadonlySet<string>>,
  constructAttributes: ReadonlyMap<string, ReadonlySet<string>>,
  excludedAttributes: ReadonlySet<string>,
  flatObjectAttributes: ReadonlyMap<string, ReadonlySet<string>>
): string[] {
  const cached = cachedKeysByType.get(f.resourceType) ?? new Set<string>();
  const constructed = constructAttributes.get(f.resourceType) ?? new Set<string>();
  return f.readOnlyProperties
    .filter((p) => !p.includes('/') && !p.includes('.'))
    .filter((p) => !cached.has(p))
    .filter((p) => !constructed.has(p))
    .filter(
      (p) =>
        !(
          flatObjectAttributes.get(f.resourceType)?.has(p) === true &&
          [...cached].some((k) => k.startsWith(`${p}.`))
        )
    )
    .filter((p) => !excludedAttributes.has(`${f.resourceType}.${p}`));
}

export function collectServedIdentifierAttributes(
  fixtures: readonly SchemaFixture[],
  sdkBackedTypes: ReadonlySet<string>,
  cachedKeysByType: ReadonlyMap<string, ReadonlySet<string>>,
  constructAttributes: ReadonlyMap<string, ReadonlySet<string>>,
  excludedAttributes: ReadonlySet<string>,
  flatObjectAttributes: ReadonlyMap<string, ReadonlySet<string>>,
  identifierNotPhysicalIdTypes: ReadonlySet<string>
): ServedIdentifierAttribute[] {
  const out: ServedIdentifierAttribute[] = [];
  for (const f of fixtures) {
    if (!sdkBackedTypes.has(f.resourceType)) continue;
    if (identifierNotPhysicalIdTypes.has(f.resourceType)) continue;
    const primaryIdentifier = f.primaryIdentifier ?? [];
    for (const attribute of unansweredReadOnly(
      f,
      cachedKeysByType,
      constructAttributes,
      excludedAttributes,
      flatObjectAttributes
    )) {
      if (primaryIdentifier.includes(attribute)) {
        out.push({ resourceType: f.resourceType, attribute, primaryIdentifier });
      }
    }
  }
  return out.sort(
    (a, b) => a.resourceType.localeCompare(b.resourceType) || a.attribute.localeCompare(b.attribute)
  );
}

export function findGaps(report: SdkAttrCoverageReport): readonly TypeClassification[] {
  return report.types.filter((t) => t.bucket === 'gap');
}

/** Shrink-only list of served identifiers no one has measured. */
export const SERVED_IDENTIFIER_BASELINE = 'scripts/getatt-served-identifier-unmeasured-baseline.txt';

export function parseServedIdentifierBaseline(text: string): Set<string> {
  return new Set(
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'))
  );
}

export function findServedIdentifierGaps(
  report: SdkAttrCoverageReport,
  baseline: ReadonlySet<string>
): readonly string[] {
  return report.servedIdentifierAttributes
    .filter(
      (s) => s.primaryIdentifier.length > 1 || !baseline.has(`${s.resourceType}.${s.attribute}`)
    )
    .map((s) => `${s.resourceType}.${s.attribute} (identifier: ${s.primaryIdentifier.join(', ')})`);
}

export function renderMarkdown(report: SdkAttrCoverageReport): string {
  const lines: string[] = [];
  lines.push('---');
  lines.push('title: "SDK attribute coverage matrix"');
  lines.push('unlisted: true');
  lines.push('---');
  lines.push('');
  lines.push('# SDK-provider ARN/URL attribute-coverage matrix');
  lines.push('');
  lines.push('<!-- AUTO-GENERATED by scripts/gen-sdk-attr-coverage.ts — DO NOT EDIT BY HAND. -->');
  lines.push('<!-- Regenerate: `vp run gen:sdk-attr-coverage`. -->');
  lines.push('');
  lines.push(
    'For every SDK-backed resource type (whose CFn schema is cached under ' +
      '`tests/fixtures/cfn-schemas/`), classifies each `Arn` / `Url` `readOnly` ' +
      "attribute by whether `Fn::GetAtt` can resolve it: `cached` (the SDK provider's " +
      'create/update records it under the CFn name), `construct-attribute` (the ' +
      "resolver's `constructAttribute` has an arm (a `case`) for the attribute), or a `gap` (neither — the " +
      "resolver's shape guard HARD-FAILS the deploy, the #1179 class)."
  );
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- SDK-backed types classified: **${report.summary.classifiedCount}**`);
  lines.push(`- Covered (every Arn/ARN/Url/URL readOnly resolvable): **${report.summary.covered}**`);
  lines.push(`- No Arn/ARN/Url/URL readOnly attribute: **${report.summary.noArnAttr}**`);
  lines.push(`- **Latent gaps (blocks CI): ${report.summary.gap}**`);
  lines.push(
    `- Allow-listed KNOWN GAPs (real debt, tracked, does not block CI): ` +
      `**${report.summary.knownGap}**`
  );
  lines.push('');

  lines.push('## Read-only attributes cdkd refuses (CloudFormation parity gaps)');
  lines.push('');
  lines.push(
    `**${report.summary.refused}** read-only attribute(s) of SDK-backed types that no provider records ` +
      'and no resolver arm builds: `Fn::GetAtt` of one fails the deploy with a clear error, where ' +
      'CloudFormation would answer a value (go-to-k/cdkd#6242). Closing a row means recording the ' +
      'value AWS returns, or adding a resolver arm that builds or reads it. Names are top-level: a ' +
      'recorded dotted member of an object-valued one (`Endpoint.Address`) is still served. The list ' +
      'can still omit some: a key counts when any function the type\'s create / update reaches (by unscoped ' +
      'name) stores it, and a resolver `if` / comparison arm counts for the whole type block it sits in.'
  );
  lines.push('');
  if (report.refusedAttributes.length > 0) {
    lines.push('| Resource type | Refused attributes |');
    lines.push('| --- | --- |');
    for (const r of report.refusedAttributes) {
      lines.push(`| \`${r.resourceType}\` | ${r.attributes.map((a) => `\`${a}\``).join(', ')} |`);
    }
    lines.push('');
  }
  lines.push('## Identifier attributes served as the physical id');
  lines.push('');
  lines.push(
    `**${report.summary.servedIdentifiers}** read-only member(s) of an SDK-backed type's ` +
      '`primaryIdentifier` that no provider records and no resolver arm builds: `Fn::GetAtt` of one ' +
      'answers the physical id with a warning (go-to-k/cdkd#8241). Right only where the physical id IS ' +
      'that member; a type whose physical id is not belongs in `IDENTIFIER_NOT_PHYSICAL_ID_TYPES`, and a ' +
      'measured match in `PHYSICAL_ID_ATTRIBUTES` (`getatt-refusals.ts`).'
  );
  lines.push('');
  if (report.servedIdentifierAttributes.length > 0) {
    lines.push('| Resource type | Attribute | Primary identifier |');
    lines.push('| --- | --- | --- |');
    for (const r of report.servedIdentifierAttributes) {
      lines.push(
        `| \`${r.resourceType}\` | \`${r.attribute}\` | ${r.primaryIdentifier.map((m) => `\`${m}\``).join(', ')} |`
      );
    }
    lines.push('');
  }
  const gapTypes = report.types.filter((t) => t.bucket === 'gap');
  if (gapTypes.length > 0) {
    lines.push('## Latent gaps (UNRESOLVABLE Arn/ARN/Url/URL readOnly) — BLOCKS CI');
    lines.push('');
    lines.push(GAP_REMEDY.replace(/\n/g, ' '));
    lines.push('');
    lines.push('| Resource type | Unresolvable Arn/ARN/Url/URL attributes |');
    lines.push('| --- | --- |');
    for (const t of gapTypes) {
      lines.push(`| \`${t.resourceType}\` | ${t.gaps.map((g) => `\`${g}\``).join(', ')} |`);
    }
    lines.push('');
  } else {
    lines.push('## Latent gaps');
    lines.push('');
    lines.push('None. Every `Arn`/`ARN`/`Url`/`URL` read-only attribute on a cached SDK-backed type is cached or constructAttribute-resolvable.');
    lines.push('');
  }

  lines.push('## Full classification (types with an Arn/ARN/Url/URL readOnly)');
  lines.push('');
  lines.push('| Resource type | Bucket | Arn/ARN/Url/URL attributes (status) |');
  lines.push('| --- | --- | --- |');
  for (const t of report.types) {
    if (t.arnAttributes.length === 0) continue;
    const attrs = t.arnAttributes
      .map((a) => {
        const mark =
          a.status === 'cached'
            ? 'cached'
            : a.status === 'construct-attribute'
              ? 'ctor'
              : a.status === 'allow-listed'
                ? 'allow'
                : 'GAP';
        return `\`${a.name}\` (${mark})`;
      })
      .join(', ');
    lines.push(`| \`${t.resourceType}\` | ${t.bucket} | ${attrs} |`);
  }
  lines.push('');
  return lines.join('\n');
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

const isMainModule = (): boolean =>
  Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename;

function loadReport(): SdkAttrCoverageReport {
  const fixtures = loadAllFixtures();
  const sdkBackedTypes = new Set<string>();
  const cachedKeysByType = new Map<string, Set<string>>();

  for (const file of readdirSync(PROVIDERS_DIR)) {
    if (!file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
    const src = readFileSync(join(PROVIDERS_DIR, file), 'utf8');
    const parsed = parseProviderSource(src, file);
    if (parsed.handled.size === 0) continue;
    const byType = collectStoredAttributeKeysByType(
      providerBundle(join(PROVIDERS_DIR, file)),
      [...parsed.handled.keys()]
    );
    for (const [type, keys] of byType) {
      sdkBackedTypes.add(type);
      const target = cachedKeysByType.get(type) ?? new Set<string>();
      for (const k of keys) target.add(k);
      cachedKeysByType.set(type, target);
    }
  }

  const constructAttributes = new Map<string, Set<string>>();
  for (const file of constructAttributeFiles()) {
    const source = readFileSync(file, 'utf8');
    for (const [t, attrs] of collectConstructAttributes(source)) {
      const set = constructAttributes.get(t) ?? new Set<string>();
      for (const a of attrs) set.add(a);
      constructAttributes.set(t, set);
    }
  }
  // CloudFormation-rejected attributes are excluded: refusing them is parity, not a gap.
  const refusalsSource = readFileSync(join(RESOLVER_DIR, 'getatt-refusals.ts'), 'utf8');
  const excludedAttributes = new Set([
    ...parseResolverAttributeSet(refusalsSource),
    ...parseResolverAttributeSet(refusalsSource, 'CFN_REJECTED_GETATT_ATTRIBUTES'),
  ]);
  const flatObjectAttributes = parseFlatObjectAttributes(
    readFileSync(join(RESOLVER_DIR, 'getatt/flat-object-attributes.ts'), 'utf8')
  );
  const identifierNotPhysicalIdTypes = parseResolverAttributeSet(
    refusalsSource,
    'IDENTIFIER_NOT_PHYSICAL_ID_TYPES'
  );
  const refused = collectRefusedAttributes(
    fixtures,
    sdkBackedTypes,
    cachedKeysByType,
    constructAttributes,
    excludedAttributes,
    flatObjectAttributes,
    identifierNotPhysicalIdTypes
  );
  const servedIdentifiers = collectServedIdentifierAttributes(
    fixtures,
    sdkBackedTypes,
    cachedKeysByType,
    constructAttributes,
    excludedAttributes,
    flatObjectAttributes,
    identifierNotPhysicalIdTypes
  );
  return buildReport(
    fixtures,
    sdkBackedTypes,
    cachedKeysByType,
    constructAttributes,
    SDK_ATTR_ALLOW_LIST,
    refused,
    servedIdentifiers
  );
}

function main(): void {
  const checkMode = process.argv.includes('--check');
  const report = loadReport();

  if (checkMode) {
    const gaps = findGaps(report);
    if (gaps.length > 0) {
      process.stderr.write(
        'sdk-attr-coverage: FAIL — SDK provider read-only Arn/ARN/Url/URL attribute gap(s) detected.\n' +
          'Each attribute below is neither cached by the provider create/update (under its\n' +
          'exact CFn readOnlyProperties name) nor handled by constructAttribute, so\n' +
          'Fn::GetAtt would HARD-FAIL at deploy (`Arn` / `Url`, the #1179 class) or fall\n' +
          `back to a wrong value with a warning (\`ARN\` / \`URL\`, #6238).\n${GAP_REMEDY}\n\n`
      );
      for (const t of gaps) process.stderr.write(`  ${t.resourceType}: ${t.gaps.join(', ')}\n`);
      process.exit(1);
    }
    const servedGaps = findServedIdentifierGaps(
      report,
      parseServedIdentifierBaseline(readFileSync(resolve(repoRoot, SERVED_IDENTIFIER_BASELINE), 'utf8'))
    );
    if (servedGaps.length > 0) {
      process.stderr.write(
        'sdk-attr-coverage: FAIL — Fn::GetAtt serves the physical id for these primaryIdentifier\n' +
          'attributes, which no provider records and no resolver arm builds (go-to-k/cdkd#8241).\n' +
          "A multi-member identifier's physical id is never one member's value; a new single-member\n" +
          'one is unmeasured. Record the value in the provider, add a resolver arm, or measure it\n' +
          'against CloudFormation and add it to PHYSICAL_ID_ATTRIBUTES / CFN_REJECTED_GETATT_ATTRIBUTES\n' +
          '/ IDENTIFIER_NOT_PHYSICAL_ID_TYPES in src/deployment/intrinsic-resolver/getatt-refusals.ts.\n' +
          `Never add a line to ${SERVED_IDENTIFIER_BASELINE}.\n\n`
      );
      for (const g of servedGaps) process.stderr.write(`  ${g}\n`);
      process.exit(1);
    }
    process.stderr.write(
      `sdk-attr-coverage: OK — ${report.summary.classifiedCount} SDK-backed types classified, ` +
        `0 gaps (${report.summary.covered} covered, ${report.summary.noArnAttr} no-arn-attr, ` +
        `${report.summary.knownGap} allow-listed known-gap).\n`
    );
    return;
  }

  mkdirSync(dirname(OUT_JSON), { recursive: true });
  atomicWrite(OUT_JSON, JSON.stringify(report, null, 2) + '\n');
  atomicWrite(OUT_MD, renderMarkdown(report) + '\n');
  process.stderr.write(
    `sdk-attr-coverage: wrote sdk-attr-coverage.{json,md} — ${report.summary.classifiedCount} ` +
      `classified, ${report.summary.covered} covered, ${report.summary.noArnAttr} no-arn-attr, ` +
      `${report.summary.gap} gap(s).\n`
  );
}

if (isMainModule()) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`sdk-attr-coverage: failed — ${(err as Error).message}\n`);
    process.exit(1);
  }
}
