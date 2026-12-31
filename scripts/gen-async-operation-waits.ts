import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// oxlint-disable-next-line import/no-named-as-default -- typescript-v6's default export IS the API namespace
import ts from 'typescript-v6';

import {
  ASYNC_OPERATION_CLASSIFICATION,
  type AsyncOperationVerdict,
} from '../src/provisioning/async-operation-waits.ts';
import { escapeCell } from './markdown-table.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
export const repoRoot = resolve(__dirname, '..');
export const PROVIDERS_DIR = resolve(repoRoot, 'src/provisioning/providers');
export const OUT_JSON = resolve(repoRoot, 'docs/_generated/async-operation-waits.json');
export const OUT_MD = resolve(repoRoot, 'docs/_generated/async-operation-waits.md');

export type AsyncSignal = 'start-operation' | 'transitional-enum' | 'state-string';

export const READ_PREFIXES = [
  'Describe',
  'Get',
  'List',
  'Search',
  'Query',
  'Scan',
  'Head',
  'Lookup',
  'BatchGet',
] as const;

/**
 * `RUNNING` is a requested steady state and `REPLICATING` a protection setting, not transitions;
 * the rest are modes, classes, a severity and an error code.
 */
const NON_TRANSITIONAL_ING = new Set([
  'WARNING',
  'THROTTLING',
  'INTELLIGENTTIERING',
  'BURSTING',
  'INTERNETFACING',
  'RUNNING',
  'REPLICATING',
]);

export function isTransitionalValue(value: string): boolean {
  const v = value.toUpperCase().replace(/[^A-Z]/g, '');
  if (v.includes('INPROGRESS') || v.startsWith('PENDING') || v.endsWith('PENDING')) return true;
  if (v === 'PROCESSING') return true;
  return v.endsWith('ING') && !v.endsWith('STRING') && !NON_TRANSITIONAL_ING.has(v);
}

const STATE_MEMBER = /^(?:.*State|.*Status|state|status)$/;

export interface AsyncEvidence {
  readonly signal: AsyncSignal;
  readonly detail: string;
}

export interface SendSite {
  readonly client: string;
  readonly operation: string;
  readonly file: string;
  readonly unit: string;
}

export interface PopulationRow {
  readonly key: string;
  readonly client: string;
  readonly operation: string;
  readonly evidence: readonly AsyncEvidence[];
  readonly files: readonly string[];
  readonly units: readonly string[];
}

const rel = (p: string): string => relative(repoRoot, p).split(sep).join('/');

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkTs(path, out);
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(path);
    }
  }
  return out.sort();
}

export function unitOf(file: string): string {
  const r = relative(PROVIDERS_DIR, file).split(sep);
  if (r.length > 1) {
    const root = join(PROVIDERS_DIR, `${r[0]}-provider.ts`);
    if (existsSync(root)) return root;
  }
  return file;
}

export function unitFiles(unit: string): string[] {
  const m = /^(.+)-provider\.ts$/.exec(basename(unit));
  const files = [unit];
  if (m) {
    const dir = join(dirname(unit), m[1]!);
    if (existsSync(dir)) files.push(...walkTs(dir));
  }
  return files;
}

const parse = (file: string): ts.SourceFile =>
  ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);

export function collectSendSites(file: string): SendSite[] {
  return sendNodes(parse(file)).map(({ client, operation }) => ({
    client,
    operation,
    file: rel(file),
    unit: rel(unitOf(file)),
  }));
}

function sendNodes(sf: ts.SourceFile): { client: string; operation: string; node: ts.Node }[] {
  const imported = new Map<string, { client: string; name: string }>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const m = /^@aws-sdk\/client-([a-z0-9-]+)$/.exec(stmt.moduleSpecifier.text);
    const named = stmt.importClause?.namedBindings;
    if (!m || !named || !ts.isNamedImports(named)) continue;
    for (const el of named.elements) {
      const name = (el.propertyName ?? el.name).text;
      if (name.endsWith('Command')) imported.set(el.name.text, { client: m[1]!, name });
    }
  }
  const sites: { client: string; operation: string; node: ts.Node }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
      const hit = imported.get(node.expression.text);
      if (hit) {
        sites.push({ client: hit.client, operation: hit.name.slice(0, -'Command'.length), node });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return sites;
}

export interface SdkModel {
  readonly enums: ReadonlyMap<string, readonly string[]>;
  readonly interfaces: ReadonlyMap<string, ReadonlyMap<string, ts.TypeNode | undefined>>;
}

const unwrapOptional = (node: ts.TypeNode | undefined): ts.TypeNode | undefined => {
  if (node && ts.isUnionTypeNode(node)) {
    const rest = node.types.filter(
      (t) =>
        t.kind !== ts.SyntaxKind.UndefinedKeyword &&
        !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword)
    );
    return rest.length === 1 ? rest[0] : node;
  }
  return node;
};

function collectInterfaces(
  sf: ts.SourceFile,
  into: Map<string, Map<string, ts.TypeNode | undefined>>
): void {
  for (const stmt of sf.statements) {
    if (!ts.isInterfaceDeclaration(stmt)) continue;
    const members = into.get(stmt.name.text) ?? new Map<string, ts.TypeNode | undefined>();
    for (const m of stmt.members) {
      if (ts.isPropertySignature(m) && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) {
        members.set(m.name.text, unwrapOptional(m.type));
      }
    }
    into.set(stmt.name.text, members);
  }
}

const modelCache = new Map<string, SdkModel>();

export function loadSdkModel(client: string): SdkModel {
  const cached = modelCache.get(client);
  if (cached) return cached;
  const modelsDir = join(repoRoot, 'node_modules', `@aws-sdk/client-${client}`, 'dist-types/models');
  if (!existsSync(modelsDir)) throw new Error(`@aws-sdk/client-${client}: no dist-types/models`);
  const enums = new Map<string, string[]>();
  const interfaces = new Map<string, Map<string, ts.TypeNode | undefined>>();
  for (const f of readdirSync(modelsDir).sort()) {
    if (!f.endsWith('.d.ts')) continue;
    const sf = parse(join(modelsDir, f));
    collectInterfaces(sf, interfaces);
    for (const stmt of sf.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const d of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || !d.type || !ts.isTypeLiteralNode(d.type)) continue;
          const values: string[] = [];
          for (const m of d.type.members) {
            const t = ts.isPropertySignature(m) ? m.type : undefined;
            if (t && ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) values.push(t.literal.text);
          }
          if (values.length > 0) enums.set(d.name.text, values);
        }
      }
      if (ts.isTypeAliasDeclaration(stmt) && ts.isUnionTypeNode(stmt.type)) {
        const values = stmt.type.types.flatMap((t) =>
          ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal) ? [t.literal.text] : []
        );
        if (values.length > 0 && !enums.has(stmt.name.text)) enums.set(stmt.name.text, values);
      }
    }
  }
  const model = { enums, interfaces };
  modelCache.set(client, model);
  return model;
}

export function outputMembers(
  client: string,
  operation: string,
  model: SdkModel
): Map<string, ts.TypeNode | undefined> {
  const file = join(
    repoRoot,
    'node_modules',
    `@aws-sdk/client-${client}`,
    'dist-types/commands',
    `${operation}Command.d.ts`
  );
  if (!existsSync(file)) throw new Error(`@aws-sdk/client-${client}: no ${operation}Command.d.ts`);
  const sf = parse(file);
  const out = new Map<string, ts.TypeNode | undefined>();
  const own = new Map<string, Map<string, ts.TypeNode | undefined>>();
  collectInterfaces(sf, own);
  const name = `${operation}CommandOutput`;
  for (const stmt of sf.statements) {
    if (!ts.isInterfaceDeclaration(stmt) || stmt.name.text !== name) continue;
    for (const clause of stmt.heritageClauses ?? []) {
      for (const t of clause.types) {
        if (!ts.isIdentifier(t.expression)) continue;
        for (const [k, v] of model.interfaces.get(t.expression.text) ?? []) out.set(k, v);
      }
    }
  }
  for (const [k, v] of own.get(name) ?? []) out.set(k, v);
  return out;
}

const refName = (node: ts.TypeNode | undefined): string | undefined =>
  node && ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)
    ? node.typeName.text
    : undefined;

const structureName = (node: ts.TypeNode | undefined): string | undefined => {
  if (!node) return undefined;
  if (ts.isArrayTypeNode(node)) return refName(node.elementType);
  const r = refName(node);
  if (r === 'Array' && ts.isTypeReferenceNode(node)) return refName(node.typeArguments?.[0]);
  return r;
};

/**
 * Depth 2 reaches a state struct inside a list (ELBv2 `State.Code`, EC2 `State.Name`); depth 1
 * misses many operations.
 */
export const WALK_DEPTH = 2;

export function asyncEvidence(client: string, operation: string): AsyncEvidence[] {
  const evidence: AsyncEvidence[] = [];
  if (operation.startsWith('Start')) evidence.push({ signal: 'start-operation', detail: operation });
  const model = loadSdkModel(client);
  const inspect = (path: string, member: string, type: ts.TypeNode | undefined): void => {
    const r = refName(type);
    const values = r ? model.enums.get(r) : undefined;
    if (values) {
      const transitional = values.filter(isTransitionalValue);
      if (transitional.length > 0) {
        evidence.push({
          signal: 'transitional-enum',
          detail: `${path}${member}: ${r} (${transitional.join(', ')})`,
        });
      }
    } else if (type?.kind === ts.SyntaxKind.StringKeyword && STATE_MEMBER.test(member)) {
      evidence.push({ signal: 'state-string', detail: `${path}${member}: string` });
    }
  };
  const walk = (
    path: string,
    members: ReadonlyMap<string, ts.TypeNode | undefined>,
    depth: number
  ): void => {
    for (const [member, type] of members) {
      inspect(path, member, type);
      if (depth >= WALK_DEPTH) continue;
      const nested = structureName(type);
      const shape = nested ? model.interfaces.get(nested) : undefined;
      if (shape) walk(`${path}${member}.`, shape, depth + 1);
    }
  };
  walk('', outputMembers(client, operation, model), 0);
  return evidence;
}

export function collectAllSendSites(): SendSite[] {
  return walkTs(PROVIDERS_DIR).flatMap(collectSendSites);
}

export function collectOutOfScopeAsyncSends(): string[] {
  const root = resolve(repoRoot, 'src/provisioning');
  const files = walkTs(root).filter((f) => !f.startsWith(PROVIDERS_DIR + sep));
  const out = new Set<string>();
  for (const site of files.flatMap(collectSendSites)) {
    if (isRead(site.operation)) continue;
    if (asyncEvidence(site.client, site.operation).length === 0) continue;
    out.add(`${site.file} ${site.client}:${site.operation}`);
  }
  return [...out].sort();
}

const isRead = (operation: string): boolean =>
  READ_PREFIXES.some((p) => operation.startsWith(p) && /^[A-Z]/.test(operation.slice(p.length)));

export function buildPopulation(sites: readonly SendSite[] = collectAllSendSites()): PopulationRow[] {
  const byKey = new Map<string, SendSite[]>();
  for (const s of sites) {
    if (isRead(s.operation)) continue;
    const key = `${s.client}:${s.operation}`;
    byKey.set(key, [...(byKey.get(key) ?? []), s]);
  }
  const rows: PopulationRow[] = [];
  for (const [key, group] of byKey) {
    const { client, operation } = group[0]!;
    const evidence = asyncEvidence(client, operation);
    if (evidence.length === 0) continue;
    rows.push({
      key,
      client,
      operation,
      evidence,
      files: [...new Set(group.map((s) => s.file))].sort(),
      units: [...new Set(group.map((s) => s.unit))].sort(),
    });
  }
  return rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const enclosingName = (node: ts.Node): string | undefined => {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (
      (ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isPropertyDeclaration(n)) &&
      n.name &&
      (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name))
    ) {
      return n.name.text;
    }
  }
  return undefined;
};

const isFunctionLike = (n: ts.Node): boolean =>
  ts.isFunctionDeclaration(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isFunctionExpression(n) ||
  ts.isArrowFunction(n);

/** `reads.next(() => client.send(...))` (status-read-again.ts) polls in the function around it. */
const isWaitRead = (n: ts.Node): boolean =>
  ts.isArrowFunction(n) &&
  ts.isCallExpression(n.parent) &&
  ts.isPropertyAccessExpression(n.parent.expression) &&
  n.parent.expression.name.text === 'next';

const enclosingFunction = (node: ts.Node): ts.Node | undefined => {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (isFunctionLike(n) && !isWaitRead(n)) return n;
  }
  return undefined;
};

const constructs = (node: ts.Node, name: string): boolean =>
  ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name;

export function unitPollsInline(unit: string, operation: string, pollCommand: string): boolean {
  return unitFiles(resolve(repoRoot, unit)).some((file) => {
    const sends = new Set<ts.Node>();
    const polls = new Set<ts.Node>();
    const visit = (node: ts.Node): void => {
      const fn = enclosingFunction(node);
      if (fn && constructs(node, `${operation}Command`)) sends.add(fn);
      if (fn && constructs(node, pollCommand)) polls.add(fn);
      ts.forEachChild(node, visit);
    };
    visit(parse(file));
    return [...sends].some((fn) => polls.has(fn));
  });
}

/**
 * Declarations, imports, uncalled references and self-delegations don't count: each survives
 * deleting every real wait.
 */
export function unitCalls(unit: string, helper: string): boolean {
  return unitFiles(resolve(repoRoot, unit)).some((file) => unitCallsInFile(file, helper));
}

export function unitCallsInFile(file: string, helper: string): boolean {
  {
    let found = false;
    const visit = (node: ts.Node): void => {
      if (found) return;
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const direct =
          (ts.isIdentifier(callee) && callee.text === helper) ||
          (ts.isPropertyAccessExpression(callee) && callee.name.text === helper);
        const viaCall =
          ts.isPropertyAccessExpression(callee) &&
          (callee.name.text === 'call' || callee.name.text === 'apply') &&
          ((ts.isIdentifier(callee.expression) && callee.expression.text === helper) ||
            (ts.isPropertyAccessExpression(callee.expression) &&
              callee.expression.name.text === helper));
        if ((direct || viaCall) && enclosingName(node) !== helper) {
          found = true;
          return;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(resolve(repoRoot, file)));
    return found;
  }
}

const P = 'src/provisioning/providers/';
const FAILED_CREATE = 'the failed-create cleanup delete does not wait (the row note)';
const FLIP_SITE =
  'a DeletionProtection flip around a delete does not wait after the call (the row note)';

export const SEND_SITE_EXEMPTIONS: Readonly<Record<string, string>> = {
  [`bedrock-agentcore-control:DeleteAgentRuntime ${P}agentcore-runtime/wait.ts retireFailedRuntimeCreate`]:
    FAILED_CREATE,
  [`docdb:ModifyDBCluster ${P}docdb/cluster-delete.ts deleteDBCluster`]: FLIP_SITE,
  [`docdb:ModifyDBCluster ${P}docdb/cluster-delete.ts deleteDBClusterOnce`]: FLIP_SITE,
  [`dynamodb:DeleteTable ${P}dynamodb-globaltable/create-support.ts rollBackCreatedTable`]: FAILED_CREATE,
  [`dynamodb:DeleteTable ${P}dynamodb-table/create.ts rollBackCreatedTable`]: FAILED_CREATE,
  [`dynamodb:UpdateTable ${P}dynamodb-globaltable/replica-protection.ts writeReplicaDeletionProtection`]:
    'a replica protection write waits for the table to settle BEFORE the call (waitForGlobalTableSettled in its callers); after it, setReplicaDeletionProtection waits on waitForReplicaProtectionSettled and the flip or re-enable around a delete does not wait (the row note)',
  [`ec2:TerminateInstances ${P}ec2/instance-create.ts createInstance`]:
    'the failed-launch cleanup waits (waitForFailedLaunchTerminated) only when a volume attach was issued (#5630; the row note)',
  [`ecs:DeleteService ${P}ecs/service-create-ambiguous.ts settle`]: FAILED_CREATE,
  [`ecs:DeleteService ${P}ecs/service-create.ts createService`]: FAILED_CREATE,
  [`ecs:UpdateService ${P}ecs/service-delete.ts deleteService`]:
    'the scale-down before a delete does not wait; the delete waits for INACTIVE (the row note)',
  [`ecs:UpdateService ${P}ecs/service-referent-detach.ts detachOne`]:
    "a kept removal's detach before its target group or Cloud Map service delete does not wait for the rollout: ELB deletes the target group regardless, and the Cloud Map delete waits for the tasks to deregister (go-to-k/cdkd#7538)",
  [`fsx:DeleteFileSystem ${P}fsx-filesystem/create.ts create`]: FAILED_CREATE,
  [`neptune:ModifyDBCluster ${P}neptune/cluster-delete.ts deleteDBCluster`]: FLIP_SITE,
  [`neptune:ModifyDBCluster ${P}neptune/cluster-delete.ts deleteDBClusterOnce`]: FLIP_SITE,
  [`neptune:ModifyDBInstance ${P}neptune/instance.ts deleteDBInstance`]: FLIP_SITE,
  [`neptune:ModifyDBInstance ${P}neptune/instance.ts deleteDBInstanceOnce`]: FLIP_SITE,
  [`rds:DeleteDBCluster ${P}rds/cluster-create.ts createDBCluster`]: FAILED_CREATE,
  [`rds:DeleteDBInstance ${P}rds/cluster-create.ts createDBCluster`]:
    "the failed-create cleanup of the express-configuration writer does not wait (the row note)",
  [`rds:DeleteDBInstance ${P}rds/express-writer.ts deleteExpressWriter`]:
    'an express-configuration writer delete does not wait (the row note)',
  [`rds:ModifyDBCluster ${P}rds/cluster-delete.ts deleteDBCluster`]: FLIP_SITE,
  [`rds:ModifyDBCluster ${P}rds/cluster-delete.ts deleteDBClusterOnce`]: FLIP_SITE,
  [`rds:ModifyDBInstance ${P}rds/instance-delete.ts deleteDBInstance`]: FLIP_SITE,
  [`rds:ModifyDBInstance ${P}rds/instance-delete.ts deleteDBInstanceOnce`]: FLIP_SITE,
};

const isFunctionValue = (e: ts.Expression | undefined): boolean =>
  e !== undefined && (ts.isArrowFunction(e) || ts.isFunctionExpression(e));

const functionName = (n: ts.Node): string | undefined => {
  if ((ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n)) && n.name && ts.isIdentifier(n.name)) {
    return n.name.text;
  }
  if (
    (ts.isPropertyDeclaration(n) || ts.isVariableDeclaration(n)) &&
    ts.isIdentifier(n.name) &&
    isFunctionValue(n.initializer)
  ) {
    return n.name.text;
  }
  return undefined;
};

interface UnitFunction {
  readonly name: string;
  readonly node: ts.Node;
  readonly file: string;
  readonly outer: boolean;
  readonly calls: ReadonlySet<string>;
  readonly refs: ReadonlySet<string>;
  /** Offsets are the call's END: in `wait(send())` the wait ends after the send. */
  readonly sites: readonly { readonly name: string; readonly end: number; readonly ref: boolean }[];
}

function unitFunctions(sf: ts.SourceFile, file: string): UnitFunction[] {
  const out: UnitFunction[] = [];
  type Bodies = Pick<UnitFunction, 'calls' | 'refs' | 'sites'>;
  const bodyCalls = (body: ts.Node): Bodies => {
    const calls = new Set<string>();
    const refs = new Set<string>();
    const sites: { name: string; end: number; ref: boolean }[] = [];
    const add = (name: string, n: ts.Node, ref: boolean): void => {
      calls.add(name);
      if (ref) refs.add(name);
      sites.push({ name, end: n.getEnd(), ref });
    };
    const visit = (n: ts.Node): void => {
      if (ts.isNewExpression(n) && ts.isIdentifier(n.expression)) add(`new:${n.expression.text}`, n, false);
      if (ts.isCallExpression(n)) {
        let e = n.expression;
        if (ts.isPropertyAccessExpression(e) && (e.name.text === 'call' || e.name.text === 'apply')) {
          e = e.expression;
        }
        if (ts.isIdentifier(e)) add(e.text, n, true);
        else if (ts.isPropertyAccessExpression(e)) {
          add(e.name.text, n, e.expression.kind === ts.SyntaxKind.ThisKeyword);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(body);
    return { calls, refs, sites };
  };
  const walk = (n: ts.Node, nested: boolean): void => {
    const name = functionName(n);
    if (name !== undefined) out.push({ name, node: n, file, outer: !nested, ...bodyCalls(n) });
    ts.forEachChild(n, (c) => walk(c, nested || name !== undefined));
  };
  walk(sf, false);
  return out;
}

export interface SendSiteFindings {
  readonly checked: number;
  readonly uncovered: readonly string[];
  readonly staleExemptions: readonly string[];
}

/**
 * Stop at one intermediate unit function: deeper reach counts failed-create cleanup deletes that
 * don't wait as covered.
 */
export function checkSendSites(
  population: readonly PopulationRow[],
  classification: Readonly<Record<string, AsyncOperationVerdict>> = ASYNC_OPERATION_CLASSIFICATION,
  exemptions: Readonly<Record<string, string>> = SEND_SITE_EXEMPTIONS
): SendSiteFindings {
  const unitCache = new Map<string, { sfs: Map<string, ts.SourceFile>; fns: UnitFunction[] }>();
  const unitOfRow = (unit: string): { sfs: Map<string, ts.SourceFile>; fns: UnitFunction[] } => {
    let u = unitCache.get(unit);
    if (!u) {
      const sfs = new Map(unitFiles(resolve(repoRoot, unit)).map((f) => [rel(f), parse(f)] as const));
      u = { sfs, fns: [...sfs].flatMap(([file, sf]) => unitFunctions(sf, file)) };
      unitCache.set(unit, u);
    }
    return u;
  };
  let checked = 0;
  const unexempted: string[] = [];
  const hits = new Map<string, number>();
  for (const row of population) {
    const verdict = classification[row.key];
    if (verdict?.verdict !== 'waits') continue;
    const isHelper = (c: string): boolean =>
      verdict.helpers.some((h) => (h.endsWith('Command') ? c === `new:${h}` : c === h));
    for (const unit of row.units) {
      const { sfs, fns } = unitOfRow(unit);
      const outerByName = new Map<string, UnitFunction[]>();
      for (const f of fns) {
        if (f.outer) outerByName.set(f.name, [...(outerByName.get(f.name) ?? []), f]);
      }
      const resolveFrom = (name: string, file: string): UnitFunction[] => {
        const all = outerByName.get(name) ?? [];
        const local = all.filter((g) => g.file === file);
        return local.length > 0 ? local : all;
      };
      const waitsVia = (r: string, f: UnitFunction, skip: ReadonlySet<UnitFunction>): boolean =>
        resolveFrom(r, f.file).some((g) => !skip.has(g) && [...g.calls].some(isHelper));
      const reaches = (f: UnitFunction, skip: ReadonlySet<UnitFunction>): boolean =>
        [...f.calls].some(isHelper) || [...f.refs].some((r) => waitsVia(r, f, skip));
      const reachesAfterCall = (c: UnitFunction, outer: UnitFunction, skip: ReadonlySet<UnitFunction>): boolean => {
        if (!resolveFrom(outer.name, c.file).includes(outer)) return false;
        const call = Math.min(...c.sites.filter((x) => x.ref && x.name === outer.name).map((x) => x.end));
        return c.sites.some(
          (x) => x.end > call && (isHelper(x.name) || (x.ref && waitsVia(x.name, c, skip)))
        );
      };
      for (const [file, sf] of sfs) {
        if (!row.files.includes(file)) continue;
        for (const site of sendNodes(sf)) {
          if (`${site.client}:${site.operation}` !== row.key) continue;
          checked++;
          const chain = fns.filter((f) => {
            for (let p = site.node.parent; p; p = p.parent) if (p === f.node) return true;
            return false;
          });
          const outer = chain.find((f) => f.outer);
          const skip = new Set(chain);
          const covered =
            chain.some((f) => isHelper(f.name) || reaches(f, skip)) ||
            (outer !== undefined &&
              fns.some(
                (c) =>
                  !skip.has(c) &&
                  c.refs.has(outer.name) &&
                  (isHelper(c.name) ? resolveFrom(outer.name, c.file).includes(outer) : reachesAfterCall(c, outer, skip))
              ));
          if (covered) continue;
          const label = `${row.key} ${file} ${outer?.name ?? '<module>'}`;
          if (label in exemptions) hits.set(label, (hits.get(label) ?? 0) + 1);
          else {
            const line = sf.getLineAndCharacterOfPosition(site.node.getStart()).line + 1;
            unexempted.push(`${row.key}: ${file}:${line} (${outer?.name ?? '<module>'}) reaches none of ${verdict.helpers.join(', ')}`);
          }
        }
      }
    }
  }
  const staleExemptions = Object.keys(exemptions)
    .filter((k) => hits.get(k) !== 1)
    .map((k) => `${k}: exempts ${hits.get(k) ?? 0} uncovered sites, not 1`)
    .sort();
  return { checked, uncovered: unexempted.sort(), staleExemptions };
}

export interface Findings {
  readonly unclassified: readonly string[];
  readonly stale: readonly string[];
  readonly missingHelper: readonly string[];
  readonly uncoveredSites: readonly string[];
}

export function checkClassification(
  population: readonly PopulationRow[],
  classification: Readonly<Record<string, AsyncOperationVerdict>> = ASYNC_OPERATION_CLASSIFICATION,
  exemptions: Readonly<Record<string, string>> = SEND_SITE_EXEMPTIONS
): Findings {
  const keys = new Set(population.map((r) => r.key));
  const unclassified = population.filter((r) => !(r.key in classification)).map((r) => r.key);
  const stale = Object.keys(classification)
    .filter((k) => !keys.has(k))
    .sort();
  const missingHelper: string[] = [];
  for (const row of population) {
    const verdict = classification[row.key];
    if (verdict?.verdict !== 'waits') continue;
    const named = new Set<string>();
    for (const unit of row.units) {
      const hits = verdict.helpers.filter((h) =>
        h.endsWith('Command') ? unitPollsInline(unit, row.operation, h) : unitCalls(unit, h)
      );
      for (const h of hits) named.add(h);
      if (hits.length === 0) {
        missingHelper.push(`${row.key}: ${unit} calls none of ${verdict.helpers.join(', ')}`);
      }
    }
    for (const h of verdict.helpers) {
      if (!named.has(h)) missingHelper.push(`${row.key}: no sending provider calls ${h}`);
    }
  }
  const sites = checkSendSites(population, classification, exemptions);
  return { unclassified, stale, missingHelper, uncoveredSites: [...sites.uncovered, ...sites.staleExemptions] };
}

export function renderJson(
  population: readonly PopulationRow[],
  classification: Readonly<Record<string, AsyncOperationVerdict>> = ASYNC_OPERATION_CLASSIFICATION
): string {
  const rows = population.map((r) => ({ ...r, classification: classification[r.key] ?? null }));
  const counts: Record<string, number> = {};
  for (const r of rows) {
    const v = r.classification?.verdict ?? 'unclassified';
    counts[v] = (counts[v] ?? 0) + 1;
  }
  return `${JSON.stringify({ issue: 7132, total: rows.length, counts, rows }, null, 2)}\n`;
}

export function renderMarkdown(
  population: readonly PopulationRow[],
  classification: Readonly<Record<string, AsyncOperationVerdict>> = ASYNC_OPERATION_CLASSIFICATION
): string {
  const lines = [
    '---',
    'title: "Asynchronous provider operations"',
    'unlisted: true',
    '---',
    '',
    '# Asynchronous provider operations',
    '',
    '<!-- AUTO-GENERATED by scripts/gen-async-operation-waits.ts — DO NOT EDIT BY HAND. -->',
    '<!-- Regenerate: `vp run gen:async-operation-waits`. -->',
    '',
    'Every SDK command a provider sends whose operation the SDK model marks as asynchronous',
    '(issue [#7132](https://github.com/go-to-k/cdkd/issues/7132)), with its hand classification',
    'from `src/provisioning/async-operation-waits.ts`.',
    '',
  ];
  const counts = new Map<string, number>();
  for (const r of population) {
    const v = classification[r.key]?.verdict ?? 'unclassified';
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  lines.push(
    `Total: ${population.length} (${[...counts]
      .sort()
      .map(([k, n]) => `${k} ${n}`)
      .join(', ')}).`,
    '',
    '| Operation | Signal | Verdict | Detail | Providers |',
    '| --- | --- | --- | --- | --- |'
  );
  for (const r of population) {
    const c = classification[r.key];
    const detail =
      c === undefined
        ? ''
        : c.verdict === 'waits'
          ? `${c.helpers.map((h) => `\`${h}\``).join(' / ')}; fails on ${c.failureStatuses.join(', ') || '(none: times out only)'}${
              c.note ? `; ${c.note}` : ''
            }`
          : c.reason;
    lines.push(
      `| ${escapeCell(r.key)} | ${escapeCell(r.evidence.map((e) => e.detail).join('; '))} | ${
        c?.verdict ?? 'unclassified'
      } | ${escapeCell(detail)} | ${escapeCell(r.units.map((u) => basename(u)).join(', '))} |`
    );
  }
  return `${lines.join('\n')}\n`;
}

function atomicWrite(path: string, content: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}

function main(): void {
  const check = process.argv.includes('--check');
  const population = buildPopulation();
  const json = renderJson(population);
  const md = renderMarkdown(population);
  if (!check) {
    mkdirSync(dirname(OUT_JSON), { recursive: true });
    atomicWrite(OUT_JSON, json);
    atomicWrite(OUT_MD, md);
  }
  const findings = checkClassification(population);
  const problems: string[] = [];
  const section = (head: string, items: readonly string[]): void => {
    if (items.length > 0) problems.push(head, ...items.map((i) => `  ${i}`));
  };
  section(
    'Asynchronous operations with no row — classify each in src/provisioning/async-operation-waits.ts:',
    findings.unclassified
  );
  section('Rows for an operation no provider sends (or no rule flags) any more — delete them:', findings.stale);
  section('`waits` rows whose helper a sending provider no longer calls:', findings.missingHelper);
  section(
    'Send sites of a `waits` operation that reach none of its helpers — wait there, or exempt the site in SEND_SITE_EXEMPTIONS with its reason:',
    findings.uncoveredSites
  );
  if (check) {
    const stale =
      !existsSync(OUT_JSON) ||
      readFileSync(OUT_JSON, 'utf8') !== json ||
      !existsSync(OUT_MD) ||
      readFileSync(OUT_MD, 'utf8') !== md;
    if (stale) {
      problems.push(
        'docs/_generated/async-operation-waits.{json,md} are stale — run `vp run gen:async-operation-waits` and commit.'
      );
    }
  }
  if (problems.length > 0) {
    process.stderr.write(`async-operation-waits: ${check ? 'FAIL' : 'WARN'}\n${problems.join('\n')}\n`);
    if (check) process.exit(1);
    return;
  }
  process.stderr.write(`async-operation-waits: OK — ${population.length} asynchronous operations classified.\n`);
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`async-operation-waits: failed — ${(err as Error).message}\n`);
    process.exit(1);
  }
}
